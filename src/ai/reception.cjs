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
// - Customers can see, change and cancel only their own bookings (matched by LINE user id).
// - A change or a cancel also needs a proposal from an earlier turn, like a booking.
// - Every reply carries LINE quick-reply buttons (予約する・予約の確認・予約の変更・予約のキャンセル).
//   予約の確認 and picking the booking to change or cancel are answered without the AI: no AI cost,
//   no daily limit, and the answer always comes from the booking data.
// - Conversations are append-only (never edited); after a long pause or many turns a new
//   conversation starts instead.

const crypto = require('node:crypto');
const T = require('../time.cjs');
const { BookingError } = require('../errors.cjs');
const { conversationPathOf } = require('../booking.cjs');

// Models the owner can pick (config "ai": {"model": ...}). Sonnet is the recommended balance of
// accuracy and cost; Opus is the most accurate; Haiku is the cheapest.
const MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
const DEFAULT_MODEL = 'claude-sonnet-5-5';
// Server-side fallback (another model answers when the chosen one is overloaded) is not offered for Haiku.
const supportsFallback = model => /^claude-/.test(model) && !/haiku/.test(model);
const MAX_TOOL_ROUNDS = 8;
const IDLE_RESET_MINUTES = 6 * 60;
const MAX_STORED_MESSAGES = 60;
// The reply asks the customer to confirm (「この内容で予約してよろしいですか？」 etc.).
const ASKS_CONFIRM = /よろしい(です|でしょう)か|お間違い(ない|ありません|ございません)(です|でしょう)?か|(予約|確定|変更|キャンセル)して(も)?(よろしい|大丈夫|いい)/;
const NUDGE = '［システム］お客様に確認を聞く前に、propose_booking（変更は propose_change、キャンセルは propose_cancel）を呼んで、その確認文を見せてください。この文はお客様には見えていません。';

const FAQ_TRAILING_WORDS = ['教えてください', 'ありますか', 'できますか', 'について', '教えて', 'ですか', 'ますか', 'って', 'は'];
function normalizeFaqShortcutQuery(text) {
  let s = String(text || '').normalize('NFKC').replace(/[\s？?！!。、]+/g, '').toLowerCase();
  for (let changed = true; changed;) {
    changed = false;
    for (const w of FAQ_TRAILING_WORDS) {
      if (s.endsWith(w)) { s = s.slice(0, -w.length); changed = true; break; }
    }
  }
  return s;
}

const SYSTEM_PROMPT = (salon, faq = []) => {
  const faqBlock = faq.length
    ? `\nよくある質問（FAQ）一覧（id と質問のみ）：\n${faq.map(f => `- id="${f.id}"：${f.question}`).join('\n')}\n`
    : '\nよくある質問（FAQ）一覧：登録なし。\n';
  return `あなたは「${salon}」のLINE予約受付です。お客様と日本語で、短く丁寧にやりとりします。

できること：メニューと料金の案内、空き時間の確認、予約、前回のメニューでの予約、予約の確認、予約の変更（日時）、予約のキャンセル、よくある質問（FAQ一覧にあるもののみ）の案内。
お客様の画面には「予約する」「予約の確認」「予約の変更」「予約のキャンセル」${faq.length ? '「よくある質問」' : ''}のボタンが出ています。
${faqBlock}
必ず守ること：
- お客様の質問が上のFAQ一覧に当てはまるときは、必ず answer_faq(faqId) を呼ぶ。FAQの回答文はシステムがそのまま先頭に出すため、あなたの返答にはFAQの内容を一切書かない（言い換えや要約も禁止）。予約の相談など他に伝えることがあるときだけ続きの文を書き、FAQだけで終わるときは空の返答にする。
- 上のFAQ一覧にない質問（髪の悩みの相談、薬剤のこと、値引き交渉、一覧にない設備・ルールなど）は推測で答えず、必ず「お店に直接お問い合わせください」と案内する。
- メニュー・クーポン・料金・所要時間・空き時間は、必ず道具（tool）で調べた結果だけを伝える。推測や自前の値引き計算をしない。
- 「前回と同じで」「いつもの」などと言われたら、必ず get_last_visit を呼んで前回のメニューを確認し、そのメニューで check_availability → propose_booking の順に進める。料金・所要時間は必ず今回の計算結果を使う（前回の料金は使わない）。現在予約できないメニュー・クーポンが含まれる場合は除いて「○○は現在ご予約いただけません」と伝える。前回の予約がなければ「前回のご予約が見つかりませんでした」と伝えてご希望のメニューを聞く。
- 予約する前に、メニュー・日時・料金・お名前・電話番号を propose_booking で確定内容としてまとめ、その内容をお客様に見せて「この内容で予約してよろしいですか？」と聞く。確認を聞くときは、必ず同じ返事の中で先に propose_booking（変更は propose_change、キャンセルは propose_cancel）を呼ぶ。自分で書いた要約だけで確認しない。
- 予約・変更・キャンセルが済んだら、その返事が確定のお知らせになる（別のメッセージは届かない）。「ご予約が確定しました」などは1回だけ書く。
- お客様が「はい」「お願いします」などと答えたら、そのとき初めて create_booking を呼ぶ。答えを待たずに予約しない。
- お名前と電話番号は、お客様が書いたとおりに使う。分からなければ聞く。
- 予約の変更（日時を変える）は、list_my_bookings で対象を確かめ、新しい日時を propose_change でまとめて確認文を見せ、お客様が同意したら change_booking を呼ぶ。メッセージに［変更したい予約］があれば、その予約の変更として扱う。メニューを変えたい場合は「一度キャンセルして予約し直す」よう案内する。
- キャンセルは、propose_cancel で対象の予約（日時とメニュー）を見せて確認し、お客様が同意したら cancel_booking を呼ぶ。
- LINEなので、1回の返事は短く（目安200文字以内）。空き時間は多くても5つ程度に絞って提案する。
- 日付は「12月6日（土）」のように曜日つきで書く。お客様の「来週の土曜」などは、メッセージ先頭の［現在］から計算する。`;
};

const TOOLS = [
  {
    name: 'list_menus',
    description: '予約できるメニュー・クーポン・料金・所要時間の一覧を返す。長さなどで料金が変わるメニューは variants に選択肢がある。クーポンを使うときは couponId を check_availability / propose_booking に渡す。',
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false }
  },
  {
    name: 'check_availability',
    description: '指定したメニュー（および任意で couponId）で、startDate から days 日分の空き開始時刻・合計料金・所要時間を返す。variants が必要なメニューで未指定だと missingInformation に出る。',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        menuIds: { type: 'array', items: { type: 'string' }, description: 'list_menus の menus[].id' },
        variants: { type: ['array', 'null'], items: { type: 'object', properties: { menuId: { type: 'string' }, variant: { type: 'string' } }, required: ['menuId', 'variant'], additionalProperties: false }, description: '長さなどの選択。不要なら null' },
        couponId: { type: ['string', 'null'], description: '使うクーポンの id（list_menus の coupons[].id）。使わないなら null' },
        startDate: { type: 'string', description: 'YYYY-MM-DD' },
        days: { type: 'integer', description: '1〜7' }
      },
      required: ['menuIds', 'variants', 'couponId', 'startDate', 'days'],
      additionalProperties: false
    }
  },
  {
    name: 'propose_booking',
    description: '予約内容を確定前の案としてまとめる。空き・料金（クーポン値引き含む）をその場で確認し、proposalId と、お客様に見せる確認文を返す。この時点ではまだ予約されない。',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        menuIds: { type: 'array', items: { type: 'string' } },
        variants: { type: ['array', 'null'], items: { type: 'object', properties: { menuId: { type: 'string' }, variant: { type: 'string' } }, required: ['menuId', 'variant'], additionalProperties: false } },
        couponId: { type: ['string', 'null'], description: '使うクーポンの id（list_menus の coupons[].id）。使わないなら null' },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        time: { type: 'string', description: 'HH:MM' },
        name: { type: 'string', description: 'お客様のお名前' },
        phone: { type: 'string', description: 'お客様の電話番号' },
        note: { type: ['string', 'null'], description: 'ご要望。なければ null' }
      },
      required: ['menuIds', 'variants', 'couponId', 'date', 'time', 'name', 'phone', 'note'],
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
    name: 'propose_change',
    description: 'このお客様の予約（reservationId）を新しい日時に変える案を作る。メニューは同じ。空きをその場で確認し、proposalId とお客様に見せる確認文を返す。この時点ではまだ変更されない。',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { reservationId: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD' }, time: { type: 'string', description: 'HH:MM' } },
      required: ['reservationId', 'date', 'time'],
      additionalProperties: false
    }
  },
  {
    name: 'change_booking',
    description: 'お客様が前のメッセージで変更内容に同意したあとにだけ呼ぶ。propose_change の proposalId で予約の日時を変更する。',
    strict: true,
    input_schema: { type: 'object', properties: { proposalId: { type: 'string' } }, required: ['proposalId'], additionalProperties: false }
  },
  {
    name: 'propose_cancel',
    description: 'このお客様の予約（reservationId）をキャンセルする案を作り、proposalId とお客様に見せる確認文を返す。この時点ではまだキャンセルされない。',
    strict: true,
    input_schema: { type: 'object', properties: { reservationId: { type: 'string' } }, required: ['reservationId'], additionalProperties: false }
  },
  {
    name: 'cancel_booking',
    description: 'お客様が前のメッセージでキャンセルに同意したあとにだけ呼ぶ。propose_cancel の proposalId で予約をキャンセルする。',
    strict: true,
    input_schema: { type: 'object', properties: { proposalId: { type: 'string' } }, required: ['proposalId'], additionalProperties: false }
  },
  {
    name: 'answer_faq',
    description: 'よくある質問（FAQ一覧）にある質問に答える。一覧にある faqId だけを指定する。登録済みの回答文はシステムがそのまま返答の先頭に出すため、AIの続きの文にはFAQの内容を書かない。',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { faqId: { type: 'string', description: 'FAQ一覧の id' } },
      required: ['faqId'],
      additionalProperties: false
    }
  },
  {
    name: 'get_last_visit',
    description: 'このお客様（LINEアカウント）の、開始時刻を過ぎた最後の確定済み予約のメニュー（menuIds・variants・couponId）と日付を返す。「前回と同じで」「いつもの」と言われたときに呼ぶ。料金は返さないため、必ず check_availability で現在の料金を確認する。',
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false }
  }
];

// Quick-reply buttons (LINE shows them under the reply; tapping one sends its text).
const BUTTONS = { book: '予約する', list: '予約の確認', change: '予約の変更', cancel: '予約のキャンセル', faq: 'よくある質問' };
const MAIN_BUTTONS = [BUTTONS.book, BUTTONS.list, BUTTONS.change, BUTTONS.cancel];
const FAQ_OTHER = 'その他はメッセージでどうぞ';
const mainButtonsFor = faq => (Array.isArray(faq) && faq.length ? [...MAIN_BUTTONS, BUTTONS.faq] : MAIN_BUTTONS);
const YES = 'はい、お願いします';
const STOP = 'やめる';
const CANCEL_YES = '取り消す';
const WITHDRAW_YES = 'リクエストを取り下げる';

const RECEPTION_ACTOR = { kind: 'store', staffId: 'ai-reception' };
// Bookings made in the chat run with customer rules; `via` tells the server the AI already answered the customer.
const RECEPTION_VIA = 'ai-reception';
const AI_CUSTOMER = { kind: 'customer', via: RECEPTION_VIA };

const LIMIT_REPLY = '本日のAI受付のご利用回数の上限に達しました。ご予約はメニューの「予約する」からお願いします。';
const BOOKING_LIMIT_REPLY = '本日のご予約の受付上限に達しました。お手数ですがお店に直接ご連絡ください。';

// dailyLimitPerUser / dailyLimitTotal: messages per day (0 = no limit). Meant for public demos,
// so a stranger cannot run up the owner's AI bill. Counted in the salon's time zone.
function createReception({ service, store, client, model = DEFAULT_MODEL, effort = 'low', now = () => new Date(), log = console,
  dailyLimitPerUser = 0, dailyLimitTotal = 0, limitReply = LIMIT_REPLY }) {
  if (!service || !store || !client) throw new Error('service, store and client are required');
  const config = service.config;
  const tz = config.salon.timeZone;
  const system = SYSTEM_PROMPT(config.salon.name, config.faq || []);
  const effectiveConfig = async () => (typeof service.getEffectiveConfig === 'function' ? await service.getEffectiveConfig() : service.config);
  const toVariants = list => Object.fromEntries((list || []).map(v => [v.menuId, v.variant]));
  const convPath = conversationPathOf;
  const wdOf = date => '日月火水木金土'[T.WEEKDAYS.indexOf(T.weekday(date))];
  const menusOf = r => (r.pricing?.items || []).map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name).join('、');
  const short = r => `${Number(r.start.date.slice(5, 7))}/${Number(r.start.date.slice(8))}（${wdOf(r.start.date)}）${r.start.time}`;
  const label = r => `${short(r)}〜 ${menusOf(r)}${r.status === 'pending' ? '（お店の確認待ち）' : ''}`;
  // Same rule as the cancel link: customers can change or cancel until customerCancelMinutesBefore.
  const tooLate = (r, cfg = config) => { const c = T.clockIn(tz, now()); return T.absolute(r.start.date, r.start.time) - T.absolute(c.date, c.time) < (cfg.booking.customerCancelMinutesBefore ?? 0); };
  const yen = t => t.minYen === t.maxYen ? `${t.minYen.toLocaleString('ja-JP')}円` : `${t.minYen.toLocaleString('ja-JP')}〜${t.maxYen.toLocaleString('ja-JP')}円`;
  const menuPriceStr = m => (m.priceFrom && (m.priceMaxYen === undefined || m.priceMaxYen === m.priceYen))
    ? `${m.priceYen.toLocaleString('ja-JP')}円〜`
    : yen({ minYen: m.priceYen, maxYen: m.priceMaxYen ?? m.priceYen });
  const effectiveMenus = (cfg = config) => {
    const src = cfg && cfg.menus instanceof Map ? [...cfg.menus.values()] : service.listMenus();
    return src
      .filter(m => !m.hidden && m.online !== false)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.id < b.id ? -1 : 1));
  };
  const effectiveCoupons = (cfg = config) => {
    const src = cfg && cfg.coupons instanceof Map ? [...cfg.coupons.values()] : (service.listCoupons ? service.listCoupons() : []);
    return src
      .filter(c => c.online !== false && !(cfg?.menus instanceof Map && c.menuIds.some(mid => cfg.menus.get(mid)?.hidden)))
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.id < b.id ? -1 : 1));
  };

  async function upcomingOf(userId) {
    const c = T.clockIn(tz, now());
    const list = await service.listReservations({ from: c.date, to: T.addDays(c.date, 366) }, RECEPTION_ACTOR);
    return list.filter(r => r.kind === 'reservation' && r.customer?.lineUserId === userId)
      .sort((a, b) => (a.start.date + a.start.time < b.start.date + b.start.time ? -1 : 1));
  }
  // An earlier proposal that the customer may now accept (made in a previous turn, of the right kind).
  function proposalFor(ctx, id, kind) {
    const p = ctx.state.proposals[id];
    if (!p || (p.kind || 'booking') !== kind) return { error: { ok: false, reason: 'unknown_proposal' } };
    if (p.turn >= ctx.state.turn) return { error: { ok: false, reason: 'customer_has_not_confirmed_yet', instruction: '確認内容をお客様に見せて、返事を待ってください。' } };
    return { p };
  }
  async function ownBooking(ctx, reservationId, { allowPendingPastDeadline = false } = {}) {
    const r = (await upcomingOf(ctx.userId)).find(x => x.id === reservationId);
    if (!r) return { error: { ok: false, reason: 'not_found' } };
    if (!(allowPendingPastDeadline && r.status === 'pending') && tooLate(r, ctx.effConfig || config)) {
      return { error: { ok: false, reason: 'deadline_passed', instruction: 'お店に直接ご連絡くださいと案内する' } };
    }
    return { r };
  }
  async function slotOk(r, date, time) {
    const e = (await service.availability({ menuIds: r.menuIds, variants: r.variants, couponId: r.couponId || null, startDate: date, days: 1, excludeReservationId: r.id }, { kind: 'customer' }))[date];
    return e && e.scheduling && e.scheduling.availableStartTimes.includes(time) ? e : { availableStartTimes: e?.scheduling?.availableStartTimes || [] };
  }

  // Runs one tool call. `ctx` holds the conversation state (proposals, turn) and the customer.
  async function runTool(name, input, ctx) {
    switch (name) {
      case 'list_menus': {
        const cfg = ctx.effConfig || await effectiveConfig();
        const menus = effectiveMenus(cfg).map(m => ({ id: m.id, name: m.name, category: m.category, description: m.description || undefined,
          ...(m.variants ? { variants: Object.fromEntries(Object.entries(m.variants).map(([k, v]) => [k, `${v.label} ${yen({ minYen: v.priceYen, maxYen: v.priceMaxYen })} ${v.durationMinutes}分`])) }
            : { price: menuPriceStr(m), durationMinutes: m.durationMinutes }) }));
        const coupons = effectiveCoupons(cfg).map(c => ({
          id: c.id, name: c.name, description: c.description || undefined, menuIds: c.menuIds,
          ...(c.priceYen !== null ? { price: `${c.priceYen.toLocaleString('ja-JP')}円` } : { discount: `${c.discountYen.toLocaleString('ja-JP')}円引き` }),
          ...(c.durationMinutes ? { durationMinutes: c.durationMinutes } : {}),
          ...(c.validFrom ? { validFrom: c.validFrom } : {}),
          ...(c.validUntil ? { validUntil: c.validUntil } : {}),
          ...(c.weekdays ? { weekdays: c.weekdays } : {})
        }));
        return { menus, coupons };
      }
      case 'check_availability': {
        const days = Math.min(Math.max(Number(input.days) || 1, 1), 7);
        const couponId = input.couponId || null;
        const out = await service.availability({ menuIds: input.menuIds, variants: toVariants(input.variants), couponId, startDate: input.startDate, days }, { kind: 'customer' });
        return Object.entries(out).map(([date, e]) => ({
          date, weekday: '日月火水木金土'[T.WEEKDAYS.indexOf(T.weekday(date))], state: e.state, reasons: e.reasons.map(r => r.code),
          missingInformation: e.missingInformation, menus: e.pricing ? e.pricing.items.map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name) : null,
          total: e.pricing ? yen(e.pricing.total) : null,
          coupon: e.pricing?.coupon ? `${e.pricing.coupon.name}（−${e.pricing.coupon.amountYen.toLocaleString('ja-JP')}円）` : null,
          discount: e.pricing?.discount.amountYen ? `${e.pricing.discount.label || 'セット割'} -${e.pricing.discount.amountYen}円` : null,
          durationMinutes: e.durationMinutes, availableStartTimes: e.scheduling?.availableStartTimes || []
        }));
      }
      case 'propose_booking': {
        const variants = toVariants(input.variants);
        const couponId = input.couponId || null;
        const e = (await service.availability({ menuIds: input.menuIds, variants, couponId, startDate: input.date, days: 1 }, { kind: 'customer' }))[input.date];
        if (!e || e.missingInformation.length) return { ok: false, reason: 'missing_information', missingInformation: e ? e.missingInformation : [] };
        if (!e.scheduling || !e.scheduling.availableStartTimes.includes(input.time)) {
          return { ok: false, reason: e?.reasons?.[0]?.code || 'not_available', availableStartTimes: e?.scheduling?.availableStartTimes || [] };
        }
        try { require('../booking.cjs').defaultValidateCustomer({ name: input.name, phone: input.phone }); }
        catch (err) { return { ok: false, reason: err.code }; }
        const id = 'p' + crypto.randomBytes(6).toString('hex');
        const end = T.toTime(T.toMinutes(input.time) + e.durationMinutes);
        const menus = e.pricing.items.map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name).join('、');
        const couponLine = e.pricing.coupon ? `\nクーポン：${e.pricing.coupon.name}（−${e.pricing.coupon.amountYen.toLocaleString('ja-JP')}円）` : '';
        const confirmation = `${input.date}（${wdOf(input.date)}）${input.time}〜${end}\n${menus}${couponLine}\n${yen(e.pricing.total)}\n${input.name} 様／${input.phone}${input.note ? '\nご要望：' + input.note : ''}`;
        ctx.proposed = true;
        ctx.state.proposals[id] = { kind: 'booking', turn: ctx.state.turn, menuIds: input.menuIds, variants, couponId, date: input.date, time: input.time,
          name: input.name, phone: input.phone, note: input.note || null, summary: confirmation };
        return { ok: true, proposalId: id, confirmation };
      }
      case 'create_booking': {
        // The customer must have answered after seeing the proposal.
        const { p, error } = proposalFor(ctx, input.proposalId, 'booking');
        if (error) return error;
        const out = await service.create({ requestId: 'ai-' + input.proposalId, menuIds: p.menuIds, variants: p.variants, couponId: p.couponId || null, date: p.date, time: p.time,
          customer: { name: p.name, phone: p.phone, lineUserId: ctx.userId }, note: p.note }, AI_CUSTOMER);
        if (!out.ok) {
          if (out.code === 'daily_limit_reached') {
            delete ctx.state.proposals[input.proposalId];
            ctx.fixedReply = BOOKING_LIMIT_REPLY;
            return { ok: false, reason: 'daily_limit_reached' };
          }
          return { ok: false, reason: out.code === 'not_bookable' ? 'slot_taken_or_not_bookable' : out.code };
        }
        delete ctx.state.proposals[input.proposalId];
        // No separate LINE message is sent for this booking: this reply is the customer's confirmation.
        return { ok: true, reservationId: out.reservation.id, status: out.reservation.status, booked: p.summary || null,
          instruction: out.reservation.status === 'pending'
            ? '「ご予約リクエストを受け付けました。お店の確認後に確定します」と booked の内容を1回だけ伝える。別の通知は届かない'
            : '「ご予約が確定しました」と booked の内容を1回だけ伝える。別の確定メッセージは届かない' };
      }
      case 'list_my_bookings':
        return (await upcomingOf(ctx.userId)).map(r => ({ reservationId: r.id, date: r.start.date, time: r.start.time, status: r.status,
          menus: (r.pricing?.items || []).map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name) }));
      case 'propose_change': {
        const { r, error } = await ownBooking(ctx, input.reservationId);
        if (error) return error;
        if (!T.isDate(input.date)) return { ok: false, reason: 'invalid_date' };
        const e = await slotOk(r, input.date, input.time);
        if (!e.scheduling) return { ok: false, reason: 'not_available', availableStartTimes: e.availableStartTimes };
        const id = 'p' + crypto.randomBytes(6).toString('hex');
        ctx.proposed = true;
        ctx.state.proposals[id] = { kind: 'change', turn: ctx.state.turn, reservationId: r.id, revision: r.revision, date: input.date, time: input.time };
        const end = T.toTime(T.toMinutes(input.time) + e.durationMinutes);
        const couponLine = e.pricing?.coupon ? `\nクーポン：${e.pricing.coupon.name}（−${e.pricing.coupon.amountYen.toLocaleString('ja-JP')}円）` : '';
        return { ok: true, proposalId: id, confirmation: `変更前：${short(r)}〜\n変更後：${input.date}（${wdOf(input.date)}）${input.time}〜${end}\n${menusOf(r)}${couponLine}\n${yen(e.pricing.total)}` };
      }
      case 'change_booking': {
        const { p, error } = proposalFor(ctx, input.proposalId, 'change');
        if (error) return error;
        const own = await ownBooking(ctx, p.reservationId);
        if (own.error) return own.error;
        if (own.r.revision !== p.revision) return { ok: false, reason: 'booking_changed_meanwhile' };
        // Checked again with the customer rules (the change itself runs with the store's authority).
        if (!(await slotOk(own.r, p.date, p.time)).scheduling) return { ok: false, reason: 'slot_taken_or_not_bookable' };
        const out = await service.reschedule({ requestId: 'ai-change-' + input.proposalId, reservationId: p.reservationId, expectedRevision: p.revision, date: p.date, time: p.time }, RECEPTION_ACTOR);
        if (!out.ok) return { ok: false, reason: out.code };
        delete ctx.state.proposals[input.proposalId];
        ctx.state.changeTarget = null;
        return { ok: true, instruction: '「ご予約の日時を変更しました」と新しい日時を1回だけ伝える。別のお知らせは届かない' };
      }
      case 'propose_cancel': {
        const { r, error } = await ownBooking(ctx, input.reservationId, { allowPendingPastDeadline: true });
        if (error) return error;
        const id = 'p' + crypto.randomBytes(6).toString('hex');
        ctx.proposed = true;
        ctx.state.proposals[id] = { kind: 'cancel', turn: ctx.state.turn, reservationId: r.id, revision: r.revision, expectedStatus: r.status };
        const prefix = r.status === 'pending' ? '取り下げるリクエスト（お店の確認待ち）' : 'キャンセルするご予約';
        return { ok: true, proposalId: id, confirmation: `${prefix}：${label(r)}` };
      }
      case 'cancel_booking': {
        const { p, error } = proposalFor(ctx, input.proposalId, 'cancel');
        if (error) return error;
        const out = await cancelOwn(ctx.userId, p.reservationId, p.revision, ctx.effConfig || config, { expectedStatus: p.expectedStatus || null });
        if (out.ok) delete ctx.state.proposals[input.proposalId];
        return out.ok
          ? { ...out, instruction: out.withdrawn ? '「ご予約リクエストを取り下げました」と1回だけ伝える。別のお知らせは届かない' : '「ご予約をキャンセルしました」と1回だけ伝える。別のお知らせは届かない' }
          : out;
      }
      case 'answer_faq': {
        const cfg = ctx.effConfig || await effectiveConfig();
        const faqId = typeof input.faqId === 'string' ? input.faqId.trim() : '';
        const hit = (cfg.faq || []).find(f => f.id === faqId);
        if (!hit) throw new BookingError('unknown_faq_id');
        // System prepends the exact owner-authored answer verbatim; AI may add continuation (e.g. booking) after \n\n.
        if (!Array.isArray(ctx.faqAnswers)) ctx.faqAnswers = [];
        if (!ctx.faqAnswers.includes(hit.answer)) ctx.faqAnswers.push(hit.answer);
        return {
          ok: true,
          faqId: hit.id,
          deliveredVerbatim: true,
          instruction: 'このFAQの回答文はシステムがそのまま先頭に出します。あなたの返答にはFAQの内容を一切書かないでください。予約など他に伝えることがなければ空文字だけを返し、続きがあるときだけその文を書いてください。'
        };
      }
      case 'get_last_visit': {
        const cfg = ctx.effConfig || await effectiveConfig();
        const c = T.clockIn(tz, now());
        const nowKey = c.date + ' ' + c.time;
        // Look up directly from reservations by LINE userId so this works even when features.karte is false.
        const pastVisits = (await store.list('reservations/'))
          .map(x => x.data)
          .filter(r => r && r.kind === 'reservation' && r.status === 'confirmed' && r.customer?.lineUserId === ctx.userId && (r.start.date + ' ' + r.start.time) < nowKey)
          .sort((a, b) => (a.start.date + ' ' + a.start.time < b.start.date + ' ' + b.start.time ? 1 : -1));
        if (!pastVisits.length) {
          return { found: false, message: '前回のご予約が見つかりませんでした' };
        }
        const last = pastVisits[0];
        const oldNameById = new Map((last.pricing?.items || []).map(i => [i.menuId, i.name]));
        const rawIds = Array.isArray(last.menuIds) && last.menuIds.length ? last.menuIds : (last.effectiveMenuIds || []);
        const availableMenuIds = [];
        const availableVariants = {};
        const unavailableMenus = [];
        for (const id of rawIds) {
          const m = cfg.menus.get(id);
          if (!m || m.hidden || !m.online) {
            unavailableMenus.push({ id, name: m ? m.name : (oldNameById.get(id) || id), reason: !m ? 'removed' : m.hidden ? 'hidden' : 'offline' });
            continue;
          }
          availableMenuIds.push(id);
          if (m.variants && last.variants && last.variants[id] && m.variants[last.variants[id]]) {
            availableVariants[id] = last.variants[id];
          }
        }
        let availableCouponId = null;
        let unavailableCoupon = null;
        if (last.couponId) {
          const cp = cfg.coupons ? cfg.coupons.get(last.couponId) : null;
          const expired = !!(cp && cp.validUntil && cp.validUntil < c.date);
          const missingMenu = !!(cp && cp.menuIds.some(mid => !cfg.menus.get(mid) || cfg.menus.get(mid).hidden || !cfg.menus.get(mid).online));
          if (!cp || !cp.online || expired || missingMenu) {
            unavailableCoupon = {
              id: last.couponId,
              name: cp ? cp.name : (last.pricing?.coupon?.name || last.couponId),
              reason: !cp ? 'removed' : !cp.online ? 'offline' : expired ? 'expired' : 'menu_unavailable'
            };
          } else {
            availableCouponId = cp.id;
          }
        }
        const unavailableNames = [...unavailableMenus.map(x => x.name), ...(unavailableCoupon ? [unavailableCoupon.name] : [])];
        const menuLabels = availableMenuIds.map(id => {
          const m = cfg.menus.get(id);
          const v = m.variants && availableVariants[id] ? m.variants[availableVariants[id]] : null;
          return v ? `${m.name}（${v.label}）` : m.name;
        });
        return {
          found: true,
          date: last.start.date,
          menuIds: availableMenuIds,
          menus: menuLabels,
          variants: Object.keys(availableVariants).length
            ? Object.entries(availableVariants).map(([menuId, variant]) => ({ menuId, variant }))
            : null,
          couponId: availableCouponId,
          ...(unavailableNames.length ? {
            unavailable: unavailableNames,
            unavailableMessage: `${unavailableNames.join('・')}は現在ご予約いただけません`
          } : {}),
          instruction: unavailableNames.length
            ? `「${unavailableNames.join('・')}は現在ご予約いただけません」と伝え、残りのメニューがあれば check_availability で現在の料金・空き時間を確認する。料金は必ず今回の計算結果を使う。`
            : 'この menuIds・variants・couponId で check_availability を呼び、現在の料金と空き時間を確認する。前回の料金は使わない。'
        };
      }
      default:
        return { ok: false, reason: 'unknown_tool' };
    }
  }

  async function cancelOwn(userId, reservationId, revision, cfg = config, { expectedStatus = null } = {}) {
    const r = (await upcomingOf(userId)).find(x => x.id === reservationId);
    if (!r) return { ok: false, reason: 'not_found' };
    if (expectedStatus === 'pending' && r.status === 'confirmed') {
      return { ok: false, reason: 'already_confirmed', status: 'confirmed', instruction: 'すでに確定しているため、通常のキャンセルになることを案内する' };
    }
    if (r.status !== 'pending' && tooLate(r, cfg)) {
      return { ok: false, reason: 'cancel_deadline_passed', instruction: 'お店に直接ご連絡くださいと案内する' };
    }
    if (r.revision !== revision) return { ok: false, reason: 'booking_changed_meanwhile' };
    const out = await service.cancel({
      requestId: 'ai-cancel-' + r.id + '-' + r.revision,
      reservationId: r.id,
      lineUserId: userId,
      ...(expectedStatus ? { expectedStatus } : {})
    }, AI_CUSTOMER);
    return out.ok ? { ok: true, withdrawn: !!out.withdrawn } : { ok: false, reason: out.code, status: out.status };
  }

  // Buttons and unambiguous single-keyword FAQs answered without the AI. Returns { text, quickReply } or null (= let the AI answer).
  async function quick(userId, text, state, effConfig) {
    const t = text.normalize('NFKC').trim();
    const faq = effConfig.faq || [];
    const mainBtns = mainButtonsFor(faq);
    const pick = state.pick; state.pick = null;
    const pendingCancel = state.pendingCancel; state.pendingCancel = null;
    if (t === STOP) {
      startOver(state);
      return { text: '中止しました。ほかにご用件があれば、下のボタンを押すか、メッセージを送ってください。', quickReply: mainBtns };
    }
    // A main button always starts that button's job. Whatever was going on (a change waiting for its new date,
    // a proposal waiting for an answer, the AI's earlier talk about it) is dropped, so it cannot leak into the new job.
    if (mainBtns.includes(t) || t === BUTTONS.faq) startOver(state);
    if (t === BUTTONS.faq) {
      if (!faq.length) {
        return { text: '現在、よくある質問は登録されていません。ご質問があればメッセージでお送りください。', quickReply: mainBtns };
      }
      if (faq.length <= 13) {
        return {
          text: `よくある質問です。気になる項目を選んでください。\n${faq.map(f => '・' + f.question).join('\n')}`,
          quickReply: faq.map(f => f.question)
        };
      }
      const head = faq.slice(0, 12);
      return {
        text: `よくある質問です。気になる項目を選ぶか、メッセージでお尋ねください。\n${head.map(f => '・' + f.question).join('\n')}\n・${FAQ_OTHER}`,
        quickReply: [...head.map(f => f.question), FAQ_OTHER]
      };
    }
    if (t === FAQ_OTHER) {
      return { text: 'ご質問の内容をそのままメッセージで送ってください。', quickReply: [STOP] };
    }
    if (t === BUTTONS.book) {
      const names = effectiveMenus(effConfig).map(m => m.name);
      const menus = names.length && names.length <= 12 ? `\nメニュー：${names.join('、')}` : '';
      return { text: `ご予約ですね。ご希望のメニューと日時を送ってください（例：カット 来週の土曜の午後）。${menus}`, quickReply: [STOP] };
    }
    if (t === BUTTONS.list) {
      const list = await upcomingOf(userId);
      return { text: list.length ? `今後のご予約は${list.length}件です。\n${list.map(r => '・' + label(r)).join('\n')}` : '今後のご予約はありません。', quickReply: mainBtns };
    }
    if (t === BUTTONS.change || t === BUTTONS.cancel) {
      const mode = t === BUTTONS.change ? 'change' : 'cancel', word = mode === 'change' ? '変更' : 'キャンセル';
      const list = await upcomingOf(userId);
      if (!list.length) return { text: `${word}できるご予約はありません。`, quickReply: mainBtns };
      if (list.length === 1) return target(state, mode, list[0], effConfig, mainBtns);
      state.pick = { mode, ids: Object.fromEntries(list.slice(0, 12).map(r => [short(r), r.id])) };
      return { text: `どのご予約を${word}しますか？\n${list.slice(0, 12).map(r => '・' + label(r)).join('\n')}`, quickReply: [...Object.keys(state.pick.ids), STOP] };
    }
    const picked = pick && Object.entries(pick.ids).find(([k]) => k.normalize('NFKC') === t);
    if (picked) {
      const r = (await upcomingOf(userId)).find(x => x.id === picked[1]);
      if (r) return target(state, pick.mode, r, effConfig, mainBtns);
    }
    if (pendingCancel && ((pendingCancel.expectedStatus === 'pending' && t === WITHDRAW_YES) || (pendingCancel.expectedStatus !== 'pending' && t === CANCEL_YES))) {
      const out = await cancelOwn(userId, pendingCancel.reservationId, pendingCancel.revision, effConfig, { expectedStatus: pendingCancel.expectedStatus || null });
      if (out.ok) startOver(state);
      if (out.ok) {
        return {
          text: out.withdrawn
            ? 'ご予約リクエストを取り下げました。またのご利用をお待ちしております。'
            : 'ご予約をキャンセルしました。またのご利用をお待ちしております。',
          quickReply: mainBtns
        };
      }
      if (out.reason === 'already_confirmed') {
        return { text: 'すでに確定しています。キャンセルの場合は通常のキャンセルになります。もう一度「予約のキャンセル」からお手続きください。', quickReply: mainBtns };
      }
      return {
        text: out.reason === 'cancel_deadline_passed'
          ? 'キャンセルの受付時間を過ぎているため、ここではキャンセルできません。お店に直接ご連絡ください。'
          : 'キャンセルできませんでした。もう一度「予約の確認」で状態をご確認ください。',
        quickReply: mainBtns
      };
    }
    // Exact FAQ question tap (e.g. from the 「よくある質問」 quick-reply list) -> answer directly without calling AI.
    if (faq.length) {
      const exact = faq.find(f => f.question.normalize('NFKC').trim() === t);
      if (exact) return { text: exact.answer, quickReply: mainBtns };
      // Keyword shortcut: only when the entire message (after stripping whitespace, punctuation, and common trailing
      // question words) exactly equals one keyword of a single FAQ, and no booking proposal/change is in progress.
      if (!Object.keys(state.proposals || {}).length && !state.changeTarget) {
        const core = normalizeFaqShortcutQuery(t);
        if (core) {
          const kwHits = faq.filter(f => (f.keywords || []).some(kw => {
            const nkw = kw.normalize('NFKC').trim().toLowerCase();
            return nkw && core === nkw;
          }));
          if (kwHits.length === 1) return { text: kwHits[0].answer, quickReply: mainBtns };
        }
      }
    }
    return null;
  }
  function startOver(state) { state.changeTarget = null; state.proposals = {}; state.messages = []; }
  function target(state, mode, r, effConfig = config, mainBtns = MAIN_BUTTONS) {
    if (mode === 'cancel' && r.status === 'pending') {
      state.pendingCancel = { reservationId: r.id, revision: r.revision, expectedStatus: 'pending' };
      return { text: `次のリクエスト（お店の確認待ち）を取り下げますか？\n${label(r)}`, quickReply: [WITHDRAW_YES, STOP] };
    }
    if (tooLate(r, effConfig)) return { text: `${label(r)}\nこのご予約は、変更・キャンセルの受付時間を過ぎています。お店に直接ご連絡ください。`, quickReply: mainBtns };
    if (mode === 'cancel') {
      state.pendingCancel = { reservationId: r.id, revision: r.revision, expectedStatus: 'confirmed' };
      return { text: `次のご予約をキャンセルしますか？\n${label(r)}`, quickReply: [CANCEL_YES, STOP] };
    }
    state.changeTarget = { reservationId: r.id, label: label(r) };
    return { text: `${label(r)} のご予約を変更します。新しいご希望の日時を送ってください（例：来週の土曜の午後）。メニューは同じ内容で探します。メニューを変えたい場合は、一度キャンセルしてから予約し直してください。`, quickReply: [STOP] };
  }

  async function loadState(userId) {
    const doc = await store.get(convPath(userId));
    const fresh = () => ({ messages: [], proposals: {}, turn: 0, updatedAt: null, seenEvents: [], model, daily: null, pick: null, pendingCancel: null, changeTarget: null });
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

  // One customer message in, one reply out: { text, quickReply: [button labels] }.
  async function respond({ userId, text, eventId = null }) {
    if (typeof userId !== 'string' || !userId) throw new BookingError('invalid_user');
    const state = await loadState(userId);
    if (eventId && state.seenEvents.includes(eventId)) return null; // LINE redelivery
    const markSeen = () => { if (eventId) state.seenEvents = [...state.seenEvents, eventId].slice(-20); };
    const effConfig = await effectiveConfig();
    const mainBtns = mainButtonsFor(effConfig.faq);
    const fixed = await quick(userId, String(text), state, effConfig);
    if (fixed) { markSeen(); await saveState(userId, state); return fixed; }
    // Past the limit the AI does not answer, but a button's reset (e.g. a change dropped) still sticks.
    const limited = async () => { await saveState(userId, state); return { text: limitReply, quickReply: mainBtns }; };
    const c = T.clockIn(tz, now());
    const daily = state.daily && state.daily.date === c.date ? state.daily : { date: c.date, count: 0 };
    if (dailyLimitPerUser > 0 && daily.count >= dailyLimitPerUser) return limited();
    if (dailyLimitTotal > 0) {
      const ok = await store.runTransaction(async tx => {
        const u = await tx.get('aiUsage/' + c.date);
        const n = u.exists ? u.data.count : 0;
        if (n >= dailyLimitTotal) return false;
        tx.set('aiUsage/' + c.date, { date: c.date, count: n + 1 });
        return true;
      });
      if (!ok) return limited();
    }
    state.daily = { date: c.date, count: daily.count + 1 };
    state.turn += 1;
    const wd = '日月火水木金土'[T.WEEKDAYS.indexOf(T.weekday(c.date))];
    // The clock goes in the user turn (not the system prompt) so the system prompt stays cacheable.
    const changing = state.changeTarget ? `［変更したい予約 reservationId=${state.changeTarget.reservationId}：${state.changeTarget.label}］\n` : '';
    state.messages.push({ role: 'user', content: `［現在 ${c.date}（${wd}）${c.time}］\n${changing}${String(text).slice(0, 1000)}` });
    const ctx = { userId, state, proposed: false, effConfig, faqAnswers: [] };
    const liveSystem = SYSTEM_PROMPT(effConfig.salon.name, effConfig.faq || []);
    let reply = null;
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const res = await client.beta.messages.create({
        model, max_tokens: 16000, system: [{ type: 'text', text: liveSystem, cache_control: { type: 'ephemeral' } }],
        tools: TOOLS, messages: state.messages, output_config: { effort },
        ...(supportsFallback(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {})
      });
      state.messages.push({ role: 'assistant', content: res.content });
      if (res.stop_reason === 'refusal') { reply = '申し訳ありません。その内容にはお答えできません。ご予約のことでしたら、もう一度お知らせください。'; break; }
      if (res.stop_reason === 'pause_turn') continue;
      const uses = res.content.filter(b => b.type === 'tool_use');
      if (res.stop_reason !== 'tool_use' || !uses.length) {
        reply = res.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim() || null;
        // Asked "よろしいですか？" from its own summary, with no proposal to accept: have it make one first,
        // so that the customer's 「はい、お願いします」 can book right away.
        if (reply && ASKS_CONFIRM.test(reply) && !ctx.proposed && !Object.keys(state.proposals).length && !ctx.nudged && round < MAX_TOOL_ROUNDS - 1) {
          ctx.nudged = true;
          state.messages.push({ role: 'user', content: NUDGE });
          reply = null;
          continue;
        }
        // Keep history non-empty for future turns when AI returned empty text after answer_faq.
        if (!reply && ctx.faqAnswers.length) {
          state.messages[state.messages.length - 1] = { role: 'assistant', content: [{ type: 'text', text: ctx.faqAnswers.join('\n\n') }] };
        }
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
      if (ctx.fixedReply) {
        reply = ctx.fixedReply;
        state.messages.push({ role: 'assistant', content: [{ type: 'text', text: reply }] });
        break;
      }
    }
    if (ctx.faqAnswers.length) {
      const faqText = ctx.faqAnswers.join('\n\n');
      const cont = (reply || '').trim();
      reply = (!cont || cont === faqText) ? faqText : `${faqText}\n\n${cont}`;
    }
    if (!reply) reply = '申し訳ありません、うまく受け付けられませんでした。もう一度お送りいただくか、お店に直接ご連絡ください。';
    markSeen();
    // Keep only proposals from the last few turns.
    state.proposals = Object.fromEntries(Object.entries(state.proposals).filter(([, p]) => state.turn - p.turn <= 5));
    await saveState(userId, state);
    // A proposal waiting for an answer gets 「はい、お願いします」「やめる」; otherwise the main buttons.
    // That includes asking again about a proposal from an earlier turn (e.g. after the customer fixed their name).
    const waiting = ctx.proposed || (ASKS_CONFIRM.test(reply) && Object.keys(state.proposals).length > 0);
    return { text: reply, quickReply: waiting ? [YES, STOP] : mainBtns };
  }
  // Text only (older callers and tests).
  async function handle(input) { const out = await respond(input); return out ? out.text : null; }

  return { handle, respond, runTool, TOOLS, SYSTEM_PROMPT: system };
}

module.exports = { createReception, DEFAULT_MODEL, MODELS, RECEPTION_ACTOR, RECEPTION_VIA, LIMIT_REPLY, BOOKING_LIMIT_REPLY, BUTTONS, MAIN_BUTTONS, FAQ_OTHER, YES, CANCEL_YES, WITHDRAW_YES };
