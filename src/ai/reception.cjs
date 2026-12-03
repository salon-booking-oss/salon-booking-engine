'use strict';
// AI reception: customers book in plain Japanese (e.g. on LINE) and Claude answers using the
// booking engine as tools. Claude never decides availability or prices itself: every slot,
// price and booking comes from the engine.
//
// Safety rules enforced in code, not only in the prompt:
// - A booking is made only from a proposal that was shown to the customer in an EARLIER turn
//   (propose_booking in turn N, create_booking from turn N+1 on). So the model cannot book in
//   the same breath as it suggests something; the customer must have answered in between.
// - The LINE user id comes from the verified webhook, never from the model or the customer.
// - Customers can see and cancel only their own bookings (matched by LINE user id).
// - Conversations are append-only (never edited); after a long pause or many turns a new
//   conversation starts instead.

const crypto = require('node:crypto');
const T = require('../time.cjs');
const { BookingError } = require('../errors.cjs');

// Models the owner can pick (config "ai": {"model": ...}). Sonnet is the recommended balance of
// accuracy and cost; Opus is the most accurate; Haiku is the cheapest.
const MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
const DEFAULT_MODEL = 'claude-sonnet-5-5';
// Server-side fallback (another model answers when the chosen one is overloaded) is not offered for Haiku.
const supportsFallback = model => /^claude-/.test(model) && !/haiku/.test(model);
const MAX_TOOL_ROUNDS = 8;
const IDLE_RESET_MINUTES = 6 * 60;
const MAX_STORED_MESSAGES = 60;

const SYSTEM_PROMPT = salon => `あなたは「${salon}」のLINE予約受付です。お客様と日本語で、短く丁寧にやりとりします。

できること：メニューと料金の案内、空き時間の確認、予約、予約の確認、予約のキャンセル。
それ以外（髪の悩みの相談、薬剤のこと、値引き交渉など）は「お店に直接お問い合わせください」と案内します。

必ず守ること：
- メニュー・料金・所要時間・空き時間は、必ず道具（tool）で調べた結果だけを伝える。推測で答えない。
- 予約する前に、メニュー・日時・料金・お名前・電話番号を propose_booking で確定内容としてまとめ、その内容をお客様に見せて「この内容で予約してよろしいですか？」と聞く。
- お客様が「はい」「お願いします」などと答えたら、そのとき初めて create_booking を呼ぶ。答えを待たずに予約しない。
- お名前と電話番号は、お客様が書いたとおりに使う。分からなければ聞く。
- キャンセルは、cancel_booking の前に対象の予約（日時とメニュー）をお客様に確認する。
- LINEなので、1回の返事は短く（目安200文字以内）。空き時間は多くても5つ程度に絞って提案する。
- 日付は「12月6日（土）」のように曜日つきで書く。お客様の「来週の土曜」などは、メッセージ先頭の［現在］から計算する。`;

const TOOLS = [
  {
    name: 'list_menus',
    description: '予約できるメニュー・料金・所要時間の一覧を返す。長さなどで料金が変わるメニューは variants に選択肢がある。',
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false }
  },
  {
    name: 'check_availability',
    description: '指定したメニューで、startDate から days 日分の空き開始時刻・合計料金・所要時間を返す。variants が必要なメニューで未指定だと missingInformation に出る。',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        menuIds: { type: 'array', items: { type: 'string' }, description: 'list_menus の id' },
        variants: { type: ['array', 'null'], items: { type: 'object', properties: { menuId: { type: 'string' }, variant: { type: 'string' } }, required: ['menuId', 'variant'], additionalProperties: false }, description: '長さなどの選択。不要なら null' },
        startDate: { type: 'string', description: 'YYYY-MM-DD' },
        days: { type: 'integer', description: '1〜7' }
      },
      required: ['menuIds', 'variants', 'startDate', 'days'],
      additionalProperties: false
    }
  },
  {
    name: 'propose_booking',
    description: '予約内容を確定前の案としてまとめる。空き・料金をその場で確認し、proposalId と、お客様に見せる確認文を返す。この時点ではまだ予約されない。',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        menuIds: { type: 'array', items: { type: 'string' } },
        variants: { type: ['array', 'null'], items: { type: 'object', properties: { menuId: { type: 'string' }, variant: { type: 'string' } }, required: ['menuId', 'variant'], additionalProperties: false } },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        time: { type: 'string', description: 'HH:MM' },
        name: { type: 'string', description: 'お客様のお名前' },
        phone: { type: 'string', description: 'お客様の電話番号' },
        note: { type: ['string', 'null'], description: 'ご要望。なければ null' }
      },
      required: ['menuIds', 'variants', 'date', 'time', 'name', 'phone', 'note'],
      additionalProperties: false
    }
  },
  {
    name: 'create_booking',
    description: 'お客様が前のメッセージで確認内容に同意したあとにだけ呼ぶ。propose_booking の proposalId で予約を確定する。同じターンで作った案は使えない。',
    strict: true,
    input_schema: { type: 'object', properties: { proposalId: { type: 'string' } }, required: ['proposalId'], additionalProperties: false }
  },
  {
    name: 'list_my_bookings',
    description: 'このお客様（LINEアカウント）の今後の予約を返す。',
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false }
  },
  {
    name: 'cancel_booking',
    description: 'このお客様の予約をキャンセルする。お客様に対象の予約を確認してから呼ぶ。',
    strict: true,
    input_schema: { type: 'object', properties: { reservationId: { type: 'string' } }, required: ['reservationId'], additionalProperties: false }
  }
];

const RECEPTION_ACTOR = { kind: 'store', staffId: 'ai-reception' };

const LIMIT_REPLY = '本日のAI受付のご利用回数の上限に達しました。ご予約はメニューの「予約する」からお願いします。';

// dailyLimitPerUser / dailyLimitTotal: messages per day (0 = no limit). Meant for public demos,
// so a stranger cannot run up the owner's AI bill. Counted in the salon's time zone.
function createReception({ service, store, client, model = DEFAULT_MODEL, effort = 'low', now = () => new Date(), log = console,
  dailyLimitPerUser = 0, dailyLimitTotal = 0, limitReply = LIMIT_REPLY }) {
  if (!service || !store || !client) throw new Error('service, store and client are required');
  const config = service.config;
  const tz = config.salon.timeZone;
  const system = SYSTEM_PROMPT(config.salon.name);
  const toVariants = list => Object.fromEntries((list || []).map(v => [v.menuId, v.variant]));
  const convPath = userId => 'conversations/' + crypto.createHash('sha256').update('line:' + userId).digest('hex').slice(0, 40);
  const yen = t => t.minYen === t.maxYen ? `${t.minYen.toLocaleString('ja-JP')}円` : `${t.minYen.toLocaleString('ja-JP')}〜${t.maxYen.toLocaleString('ja-JP')}円`;

  async function upcomingOf(userId) {
    const c = T.clockIn(tz, now());
    const list = await service.listReservations({ from: c.date, to: T.addDays(c.date, 366) }, RECEPTION_ACTOR);
    return list.filter(r => r.kind === 'reservation' && r.customer?.lineUserId === userId);
  }

  // Runs one tool call. `ctx` holds the conversation state (proposals, turn) and the customer.
  async function runTool(name, input, ctx) {
    switch (name) {
      case 'list_menus':
        return service.listMenus().map(m => ({ id: m.id, name: m.name, category: m.category, description: m.description || undefined,
          ...(m.variants ? { variants: Object.fromEntries(Object.entries(m.variants).map(([k, v]) => [k, `${v.label} ${yen({ minYen: v.priceYen, maxYen: v.priceMaxYen })} ${v.durationMinutes}分`])) }
            : { price: yen({ minYen: m.priceYen, maxYen: m.priceMaxYen }), durationMinutes: m.durationMinutes }) }));
      case 'check_availability': {
        const days = Math.min(Math.max(Number(input.days) || 1, 1), 7);
        const out = await service.availability({ menuIds: input.menuIds, variants: toVariants(input.variants), startDate: input.startDate, days }, { kind: 'customer' });
        return Object.entries(out).map(([date, e]) => ({
          date, weekday: '日月火水木金土'[T.WEEKDAYS.indexOf(T.weekday(date))], state: e.state, reasons: e.reasons.map(r => r.code),
          missingInformation: e.missingInformation, menus: e.pricing ? e.pricing.items.map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name) : null,
          total: e.pricing ? yen(e.pricing.total) : null, discount: e.pricing?.discount.amountYen ? `${e.pricing.discount.label || 'セット割'} -${e.pricing.discount.amountYen}円` : null,
          durationMinutes: e.durationMinutes, availableStartTimes: e.scheduling?.availableStartTimes || []
        }));
      }
      case 'propose_booking': {
        const variants = toVariants(input.variants);
        const e = (await service.availability({ menuIds: input.menuIds, variants, startDate: input.date, days: 1 }, { kind: 'customer' }))[input.date];
        if (!e || e.missingInformation.length) return { ok: false, reason: 'missing_information', missingInformation: e ? e.missingInformation : [] };
        if (!e.scheduling || !e.scheduling.availableStartTimes.includes(input.time)) return { ok: false, reason: 'not_available', availableStartTimes: e?.scheduling?.availableStartTimes || [] };
        try { require('../booking.cjs').defaultValidateCustomer({ name: input.name, phone: input.phone }); }
        catch (err) { return { ok: false, reason: err.code }; }
        const id = 'p' + crypto.randomBytes(6).toString('hex');
        const end = T.toTime(T.toMinutes(input.time) + e.durationMinutes);
        const menus = e.pricing.items.map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name).join('、');
        ctx.state.proposals[id] = { turn: ctx.state.turn, menuIds: input.menuIds, variants, date: input.date, time: input.time,
          name: input.name, phone: input.phone, note: input.note || null };
        return { ok: true, proposalId: id, confirmation: `${input.date}（${'日月火水木金土'[T.WEEKDAYS.indexOf(T.weekday(input.date))]}）${input.time}〜${end}\n${menus}\n${yen(e.pricing.total)}\n${input.name} 様／${input.phone}${input.note ? '\nご要望：' + input.note : ''}` };
      }
      case 'create_booking': {
        const p = ctx.state.proposals[input.proposalId];
        if (!p) return { ok: false, reason: 'unknown_proposal' };
        // The customer must have answered after seeing the proposal.
        if (p.turn >= ctx.state.turn) return { ok: false, reason: 'customer_has_not_confirmed_yet', instruction: '確認内容をお客様に見せて、返事を待ってください。' };
        const out = await service.create({ requestId: 'ai-' + input.proposalId, menuIds: p.menuIds, variants: p.variants, date: p.date, time: p.time,
          customer: { name: p.name, phone: p.phone, lineUserId: ctx.userId }, note: p.note }, { kind: 'customer' });
        if (!out.ok) return { ok: false, reason: out.code === 'not_bookable' ? 'slot_taken_or_not_bookable' : out.code };
        delete ctx.state.proposals[input.proposalId];
        return { ok: true, reservationId: out.reservation.id, status: out.reservation.status, note: out.reservation.status === 'pending' ? 'お店の承認後に確定します' : '確定しました。確定メッセージもLINEで届きます' };
      }
      case 'list_my_bookings':
        return (await upcomingOf(ctx.userId)).map(r => ({ reservationId: r.id, date: r.start.date, time: r.start.time, status: r.status,
          menus: (r.pricing?.items || []).map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name) }));
      case 'cancel_booking': {
        const r = (await upcomingOf(ctx.userId)).find(x => x.id === input.reservationId);
        if (!r) return { ok: false, reason: 'not_found' };
        const limit = config.booking.customerCancelMinutesBefore, c = T.clockIn(tz, now());
        if (T.absolute(r.start.date, r.start.time) - T.absolute(c.date, c.time) < limit) return { ok: false, reason: 'cancel_deadline_passed', instruction: 'お店に直接ご連絡くださいと案内する' };
        const out = await service.cancel({ requestId: 'ai-cancel-' + r.id + '-' + r.revision, reservationId: r.id, expectedRevision: r.revision }, RECEPTION_ACTOR);
        return out.ok ? { ok: true } : { ok: false, reason: out.code };
      }
      default:
        return { ok: false, reason: 'unknown_tool' };
    }
  }

  async function loadState(userId) {
    const doc = await store.get(convPath(userId));
    const fresh = () => ({ messages: [], proposals: {}, turn: 0, updatedAt: null, seenEvents: [], model, daily: null });
    if (!doc.exists) return fresh();
    const s = doc.data;
    // A different model (or provider) cannot read the other one's history: start over.
    if (s.model !== model) return { ...fresh(), seenEvents: s.seenEvents || [], daily: s.daily || null };
    const idle = s.updatedAt ? (now().getTime() - Date.parse(s.updatedAt)) / 60000 : Infinity;
    // Start over instead of editing history: after a long pause, or when the conversation got long.
    if (idle > IDLE_RESET_MINUTES || s.messages.length > MAX_STORED_MESSAGES) return { ...fresh(), seenEvents: s.seenEvents || [], daily: s.daily || null };
    return s;
  }
  async function saveState(userId, state) {
    await store.runTransaction(async tx => { tx.set(convPath(userId), { ...state, updatedAt: now().toISOString() }); });
  }

  // One customer message in, one reply text out.
  async function handle({ userId, text, eventId = null }) {
    if (typeof userId !== 'string' || !userId) throw new BookingError('invalid_user');
    const state = await loadState(userId);
    if (eventId && state.seenEvents.includes(eventId)) return null; // LINE redelivery
    const c = T.clockIn(tz, now());
    const daily = state.daily && state.daily.date === c.date ? state.daily : { date: c.date, count: 0 };
    if (dailyLimitPerUser > 0 && daily.count >= dailyLimitPerUser) return limitReply;
    if (dailyLimitTotal > 0) {
      const ok = await store.runTransaction(async tx => {
        const u = await tx.get('aiUsage/' + c.date);
        const n = u.exists ? u.data.count : 0;
        if (n >= dailyLimitTotal) return false;
        tx.set('aiUsage/' + c.date, { date: c.date, count: n + 1 });
        return true;
      });
      if (!ok) return limitReply;
    }
    state.daily = { date: c.date, count: daily.count + 1 };
    state.turn += 1;
    const wd = '日月火水木金土'[T.WEEKDAYS.indexOf(T.weekday(c.date))];
    // The clock goes in the user turn (not the system prompt) so the system prompt stays cacheable.
    state.messages.push({ role: 'user', content: `［現在 ${c.date}（${wd}）${c.time}］\n${String(text).slice(0, 1000)}` });
    const ctx = { userId, state };
    let reply = null;
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const res = await client.beta.messages.create({
        model, max_tokens: 16000, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        tools: TOOLS, messages: state.messages, output_config: { effort },
        ...(supportsFallback(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {})
      });
      state.messages.push({ role: 'assistant', content: res.content });
      if (res.stop_reason === 'refusal') { reply = '申し訳ありません。その内容にはお答えできません。ご予約のことでしたら、もう一度お知らせください。'; break; }
      if (res.stop_reason === 'pause_turn') continue;
      const uses = res.content.filter(b => b.type === 'tool_use');
      if (res.stop_reason !== 'tool_use' || !uses.length) {
        reply = res.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim() || null;
        break;
      }
      const results = [];
      for (const u of uses) {
        let out, isError = false;
        try { out = await runTool(u.name, u.input || {}, ctx); }
        catch (err) { isError = true; out = { ok: false, reason: err.code || 'error' }; if (!err.code) log.error('reception tool failed', err); }
        results.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out), ...(isError ? { is_error: true } : {}) });
      }
      state.messages.push({ role: 'user', content: results });
    }
    if (!reply) reply = '申し訳ありません、うまく受け付けられませんでした。もう一度お送りいただくか、お店に直接ご連絡ください。';
    if (eventId) state.seenEvents = [...state.seenEvents, eventId].slice(-20);
    // Keep only proposals from the last few turns.
    state.proposals = Object.fromEntries(Object.entries(state.proposals).filter(([, p]) => state.turn - p.turn <= 5));
    await saveState(userId, state);
    return reply;
  }

  return { handle, runTool, TOOLS, SYSTEM_PROMPT: system };
}

module.exports = { createReception, DEFAULT_MODEL, MODELS, RECEPTION_ACTOR, LIMIT_REPLY };
