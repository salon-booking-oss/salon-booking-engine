'use strict';
// Tests for AI reception FAQ (answer_faq, keyword shortcut, 「よくある質問」 button, config/settings validation),
// get_last_visit (LINE ID lookup with karte OFF, filtering future/cancelled/other users, current engine pricing,
// removing unavailable menus & expired coupons), and updated daily_limit_reached copy.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig, createBookingService, createMemoryStore } = require('../src/index.cjs');
const { createReception, BOOKING_LIMIT_REPLY, FAQ_OTHER } = require('../src/ai/reception.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const SECRET = 'f'.repeat(40);
const ADMIN_TOKEN = 'admin-token-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const LINE_SECRET = 'line-faq-secret-0123456789';
const STAFF = { kind: 'store', staffId: 'owner-1' };
const CUSTOMER = { kind: 'customer' };
const USER_A = 'U' + 'a'.repeat(32);
const USER_B = 'U' + 'b'.repeat(32);

let seq = 0;
const rid = () => 'faq-req-' + String(++seq).padStart(6, '0');

const SAMPLE_FAQ = [
  { id: 'parking', question: '駐車場はありますか', answer: '店舗前に1台分の駐車スペースがあります。', keywords: ['駐車場', '車', 'パーキング'] },
  { id: 'payment', question: '支払い方法は何が使えますか', answer: '現金・クレジットカード・各種電子マネーが使えます。', keywords: ['支払い', 'カード', 'キャッシュレス'] },
  { id: 'kids', question: '子ども連れでも大丈夫ですか', answer: 'はい、お子様連れも歓迎です。事前に一言お知らせください。', keywords: ['子連れ', '子ども', 'キッズ'] }
];

function fakeClaude(script) {
  const requests = [];
  let n = 0;
  return {
    requests,
    beta: {
      messages: {
        create: async req => {
          requests.push(JSON.parse(JSON.stringify(req)));
          const step = script[n++];
          if (!step) throw new Error('unexpected AI call #' + n);
          return typeof step === 'function' ? step(req) : step;
        }
      }
    }
  };
}
const toolUse = (name, input) => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: 'tu_' + name + '_' + (++seq), name, input }]
});
const say = text => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const lastToolResultBlock = req => req.messages[req.messages.length - 1].content[0];

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-faq-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

test('FAQ config validation rejects 31 items, >100 char question, >1000 char answer, and duplicate id with Japanese errors', () => {
  const ok = normalizeConfig({ ...sample, faq: SAMPLE_FAQ });
  assert.equal(ok.faq.length, 3);

  // 31 items -> error
  const thirtyOne = Array.from({ length: 31 }, (_, i) => ({
    id: `q${i + 1}`, question: `質問${i + 1}`, answer: `回答${i + 1}`
  }));
  assert.throws(() => normalizeConfig({ ...sample, faq: thirtyOne }), /最大30件/);

  // question > 100 chars -> error
  assert.throws(() => normalizeConfig({
    ...sample,
    faq: [{ id: 'longq', question: 'あ'.repeat(101), answer: '回答' }]
  }), /100文字以内/);

  // answer > 1000 chars -> error
  assert.throws(() => normalizeConfig({
    ...sample,
    faq: [{ id: 'longa', question: '質問', answer: 'あ'.repeat(1001) }]
  }), /1,000文字以内/);

  // duplicate id -> error
  assert.throws(() => normalizeConfig({
    ...sample,
    faq: [
      { id: 'dup', question: '質問1', answer: '回答1' },
      { id: 'dup', question: '質問2', answer: '回答2' }
    ]
  }), /重複/);
});

test('FAQ in AI受付: exact-match keyword shortcut skips AI; partial/booking/wheelchair messages call AI; answer_faq prepends exact answer verbatim with optional continuation; unknown id errors', async () => {
  const store = createMemoryStore();
  const svc = createBookingService({
    config: { ...sample, features: { ...sample.features, aiReception: true }, faq: SAMPLE_FAQ },
    store,
    now: () => new Date('2026-12-01T00:00:00Z'),
    cancelSecret: SECRET
  });

  // 1) Exact keyword match (with allowed punctuation/trailing words stripped) -> answers directly with ZERO AI calls!
  const zeroClient = fakeClaude([]);
  const aiZero = createReception({ service: svc, store, client: zeroClient, now: () => new Date('2026-12-01T00:00:00Z') });
  for (const msg of ['駐車場', '駐車場はありますか？', '駐車場について教えてください']) {
    const res = await aiZero.respond({ userId: USER_A, text: msg });
    assert.equal(res.text, SAMPLE_FAQ[0].answer, `expected shortcut for "${msg}"`);
    assert.ok(res.quickReply.includes('よくある質問'));
  }
  assert.equal(zeroClient.requests.length, 0, 'exact keyword queries must not call AI');

  // 2) Booking + FAQ in one message ("車で行きます。明日の10時にカットを予約したいです") -> MUST call AI, not shortcut!
  //    AI calls answer_faq + returns continuation -> reply starts with exact FAQ answer + \n\n + continuation.
  const comboClient = fakeClaude([
    req => {
      const sys = req.system[0].text;
      assert.match(sys, /id="parking"：駐車場はありますか/);
      assert.doesNotMatch(sys, /店舗前に1台分の駐車スペース/, 'system prompt contains only id and question, not answer');
      assert.match(sys, /あなたの返答にはFAQの内容を一切書かない/);
      assert.match(sys, /お店に直接お問い合わせください/);
      return toolUse('answer_faq', { faqId: 'parking' });
    },
    () => say('ご予約のご希望も承ります。明日の10:30〜カット（4,000円）で空きがございます。')
  ]);
  const aiCombo = createReception({ service: svc, store, client: comboClient, now: () => new Date('2026-12-01T00:00:00Z') });
  const rCombo = await aiCombo.respond({ userId: USER_A, text: '車で行きます。明日の10時にカットを予約したいです' });
  assert.ok(comboClient.requests.length >= 1, 'booking + keyword sentence must call AI');
  assert.equal(
    rCombo.text,
    `${SAMPLE_FAQ[0].answer}\n\nご予約のご希望も承ります。明日の10:30〜カット（4,000円）で空きがございます。`
  );
  assert.ok(rCombo.text.startsWith(SAMPLE_FAQ[0].answer));

  // 3) Partial keyword substring ("車いすでも入れますか" contains "車") -> MUST call AI, not shortcut!
  const wheelchairClient = fakeClaude([
    () => say('車いすでのご来店については、お店に直接お問い合わせください。')
  ]);
  const aiWheelchair = createReception({ service: svc, store, client: wheelchairClient, now: () => new Date('2026-12-01T00:00:00Z') });
  const rWheel = await aiWheelchair.respond({ userId: USER_B, text: '車いすでも入れますか' });
  assert.equal(wheelchairClient.requests.length, 1, 'partial substring "車" in "車いす" must call AI');
  assert.equal(rWheel.text, '車いすでのご来店については、お店に直接お問い合わせください。');

  // 4) answer_faq ONLY script (AI returns empty continuation) -> reply is exact FAQ answer verbatim (no extra text)
  const faqOnlyClient = fakeClaude([
    () => toolUse('answer_faq', { faqId: 'payment' }),
    () => say('')
  ]);
  const aiFaqOnly = createReception({ service: svc, store, client: faqOnlyClient, now: () => new Date('2026-12-01T00:00:00Z') });
  const rFaqOnly = await aiFaqOnly.respond({ userId: USER_A, text: '駐車場と支払い方法を教えて' });
  assert.equal(faqOnlyClient.requests.length, 2);
  assert.equal(rFaqOnly.text, SAMPLE_FAQ[1].answer, 'answer_faq only must return exact configured answer verbatim');

  // 5) Unknown faqId -> tool returns is_error: true & unknown_faq_id (never fabricates answer)
  const errClient = fakeClaude([
    () => toolUse('answer_faq', { faqId: 'no_such_faq' }),
    req => {
      const blk = lastToolResultBlock(req);
      assert.equal(blk.is_error, true);
      const parsed = JSON.parse(blk.content);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.reason, 'unknown_faq_id');
      return say('お店に直接お問い合わせください。');
    }
  ]);
  const aiErr = createReception({ service: svc, store, client: errClient, now: () => new Date('2026-12-01T00:00:00Z') });
  const rUnknown = await aiErr.respond({ userId: USER_A, text: 'Wi-Fiはありますか？' });
  assert.equal(errClient.requests.length, 2);
  assert.equal(rUnknown.text, 'お店に直接お問い合わせください。');
});

test('「よくある質問」 quickReply button lists up to 13 items (or first 12 + 「その他はメッセージでどうぞ」) without calling AI', async () => {
  // <= 13 items
  const store3 = createMemoryStore();
  const svc3 = createBookingService({
    config: { ...sample, faq: SAMPLE_FAQ },
    store: store3,
    now: () => new Date('2026-12-01T00:00:00Z'),
    cancelSecret: SECRET
  });
  const client = fakeClaude([]);
  const ai3 = createReception({ service: svc3, store: store3, client, now: () => new Date('2026-12-01T00:00:00Z') });
  const list3 = await ai3.respond({ userId: USER_A, text: 'よくある質問' });
  assert.equal(client.requests.length, 0);
  assert.deepEqual(list3.quickReply, SAMPLE_FAQ.map(f => f.question));

  // Tapping a question button answers directly without AI
  const tap = await ai3.respond({ userId: USER_A, text: SAMPLE_FAQ[2].question });
  assert.equal(client.requests.length, 0);
  assert.equal(tap.text, SAMPLE_FAQ[2].answer);

  // > 13 items (15 items) -> first 12 + 「その他はメッセージでどうぞ」 = 13 buttons
  const fifteen = Array.from({ length: 15 }, (_, i) => ({
    id: `faq-${i + 1}`, question: `質問${i + 1}について`, answer: `回答${i + 1}`
  }));
  const store15 = createMemoryStore();
  const svc15 = createBookingService({
    config: { ...sample, faq: fifteen },
    store: store15,
    now: () => new Date('2026-12-01T00:00:00Z'),
    cancelSecret: SECRET
  });
  const ai15 = createReception({ service: svc15, store: store15, client, now: () => new Date('2026-12-01T00:00:00Z') });
  const list15 = await ai15.respond({ userId: USER_A, text: 'よくある質問' });
  assert.equal(client.requests.length, 0);
  assert.equal(list15.quickReply.length, 13);
  assert.equal(list15.quickReply[0], '質問1について');
  assert.equal(list15.quickReply[11], '質問12について');
  assert.equal(list15.quickReply[12], FAQ_OTHER);
  assert.equal(FAQ_OTHER, 'その他はメッセージでどうぞ');
});

test('get_last_visit works with karte OFF, excludes other users/future/cancelled, uses current engine price, and filters unavailable menus & expired coupons', async () => {
  // Start on 2026-11-20 with karte OFF, cut=4000, temporary menu temp_spa=2000, coupon autumn-off validUntil 2026-11-30
  let currentNow = new Date('2026-11-20T00:00:00.000Z');
  const store = createMemoryStore();
  const baseMenus = [
    ...sample.menus,
    { id: 'temp_spa', name: '秋限定スパ', category: 'ケア', priceYen: 2000, durationMinutes: 30, online: true, sortOrder: 90 }
  ];
  const oldCoupons = [
    { id: 'autumn-off', name: '秋割500円引き', menuIds: ['cut'], discountYen: 500, validUntil: '2026-11-30', online: true }
  ];
  const svcOld = createBookingService({
    config: { ...sample, features: { ...sample.features, karte: false }, menus: baseMenus, coupons: oldCoupons },
    store,
    now: () => new Date(currentNow.getTime()),
    cancelSecret: SECRET
  });

  // 1) Past confirmed visit for USER_A on 2026-11-25 (cut + temp_spa + autumn-off coupon -> old total 5,500)
  const pastA = await svcOld.create({
    requestId: rid(), menuIds: ['cut', 'temp_spa'], couponId: 'autumn-off', date: '2026-11-25', time: '11:00',
    customer: { name: 'リピート 花子', phone: '09011112222', lineUserId: USER_A }
  }, CUSTOMER);
  assert.equal(pastA.ok, true);
  assert.equal(pastA.reservation.pricing.total.minYen, 5500);

  // 2) Past cancelled booking for USER_A on 2026-11-28 (must be ignored!)
  const cancelledA = await svcOld.create({
    requestId: rid(), menuIds: ['kids_cut'], date: '2026-11-28', time: '11:00',
    customer: { name: 'リピート 花子', phone: '09011112222', lineUserId: USER_A }
  }, CUSTOMER);
  await svcOld.cancel({ requestId: rid(), reservationId: cancelledA.reservation.id, cancelToken: cancelledA.cancelToken }, CUSTOMER);

  // 3) Future confirmed booking for USER_A on 2026-12-20 (must be ignored!)
  await svcOld.create({
    requestId: rid(), menuIds: ['kids_cut'], date: '2026-12-20', time: '11:00',
    customer: { name: 'リピート 花子', phone: '09011112222', lineUserId: USER_A }
  }, CUSTOMER);

  // 4) Past confirmed booking for OTHER user USER_B on 2026-11-29 (must never leak to USER_A!)
  await svcOld.create({
    requestId: rid(), menuIds: ['kids_cut'], date: '2026-11-29', time: '11:00',
    customer: { name: '他人 太郎', phone: '09099998888', lineUserId: USER_B }
  }, CUSTOMER);

  // Move to 2026-12-05: cut price raised 4,000 -> 4,500, temp_spa removed, autumn-off expired (validUntil 2026-11-30)
  currentNow = new Date('2026-12-05T00:00:00.000Z');
  const newMenus = sample.menus.map(m => (m.id === 'cut' ? { ...m, priceYen: 4500 } : m));
  const svcNew = createBookingService({
    config: { ...sample, features: { ...sample.features, karte: false }, menus: newMenus, coupons: oldCoupons },
    store,
    now: () => new Date(currentNow.getTime()),
    cancelSecret: SECRET
  });

  // Drive AI for USER_A: get_last_visit -> check_availability -> propose_booking -> create_booking
  let proposalId = null;
  let lastVisitToolOut = null;
  let proposalOut = null;
  const clientA = fakeClaude([
    () => toolUse('get_last_visit', {}),
    req => {
      lastVisitToolOut = JSON.parse(lastToolResultBlock(req).content);
      return toolUse('propose_booking', {
        menuIds: lastVisitToolOut.menuIds, variants: lastVisitToolOut.variants, couponId: lastVisitToolOut.couponId,
        date: '2026-12-09', time: '11:00', name: 'リピート 花子', phone: '090-1111-2222', note: null
      });
    },
    req => {
      proposalOut = JSON.parse(lastToolResultBlock(req).content);
      proposalId = proposalOut.proposalId;
      return say('秋限定スパ・秋割500円引きは現在ご予約いただけません。カットのみで4,500円、この内容でよろしいですか？');
    },
    () => toolUse('create_booking', { proposalId }),
    () => say('ご予約が確定しました。')
  ]);
  const aiA = createReception({ service: svcNew, store, client: clientA, now: () => new Date(currentNow.getTime()) });
  await aiA.respond({ userId: USER_A, text: '12/9 11時に前回と同じで' });

  // Verify get_last_visit output
  assert.equal(lastVisitToolOut.found, true);
  assert.equal(lastVisitToolOut.date, '2026-11-25');
  assert.deepEqual(lastVisitToolOut.menuIds, ['cut'], 'removed menu temp_spa is excluded');
  assert.equal(lastVisitToolOut.couponId, null, 'expired coupon is excluded');
  assert.match(lastVisitToolOut.unavailableMessage, /秋限定スパ.*現在ご予約いただけません/);
  assert.match(lastVisitToolOut.unavailableMessage, /秋割500円引き/);
  assert.equal(lastVisitToolOut.price, undefined, 'never returns outdated price');

  // Verify propose_booking used the NEW current price (4,500円, not old 4,000円 or 5,500円)
  assert.equal(proposalOut.ok, true);
  assert.match(proposalOut.confirmation, /4,500円/);

  await aiA.respond({ userId: USER_A, text: 'はい、お願いします' });

  // First-time user with no past visits -> found: false
  const USER_C = 'U' + 'c'.repeat(32);
  let noVisitOut = null;
  const clientC = fakeClaude([
    () => toolUse('get_last_visit', {}),
    req => {
      noVisitOut = JSON.parse(lastToolResultBlock(req).content);
      return say('前回のご予約が見つかりませんでした。ご希望のメニューをお知らせください。');
    }
  ]);
  const aiC = createReception({ service: svcNew, store, client: clientC, now: () => new Date(currentNow.getTime()) });
  await aiC.respond({ userId: USER_C, text: '前回と同じで' });
  assert.equal(noVisitOut.found, false);
  assert.equal(noVisitOut.message, '前回のご予約が見つかりませんでした');
});

test('FAQ added via settings API (settings/overrides) takes effect live in AI reception, and admin.html + daily limit wording are correct', async t => {
  const replies = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).endsWith('/message/reply')) replies.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const fakeAi = fakeClaude([]);
  const app = createApp({
    env: {
      CANCEL_SECRET: SECRET,
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      LINE_CHANNEL_SECRET: LINE_SECRET,
      LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access',
      SALON_CONFIG: tmpConfig({ ...sample, features: { ...sample.features, aiReception: true } })
    },
    fetchImpl,
    aiClient: fakeAi,
    now: () => new Date('2026-12-09T00:00:00.000Z'),
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => app.server.close(r)));
  const base = 'http://127.0.0.1:' + app.server.address().port;

  // Add FAQ via settings screen API without restarting server
  const upd = await fetch(base + '/api/admin/settings', {
    method: 'POST',
    headers: { ...ADMIN_HDR, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedRevision: 0,
      patch: {
        faq: [{ id: 'walkin', question: '予約なしでも行けますか', answer: '完全予約制のため、事前のご予約をお願いします。', keywords: ['予約なし', '飛び込み'] }]
      }
    })
  });
  assert.equal(upd.status, 200);
  const updBody = await upd.json();
  assert.ok(updBody.settings.changedKeys.includes('faq'));

  // Send LINE webhook matching the newly added FAQ keyword -> answered immediately without AI!
  const raw = JSON.stringify({
    events: [{ type: 'message', webhookEventId: 'ev-faq-1', replyToken: 'rt-faq-1', source: { type: 'user', userId: USER_A }, message: { type: 'text', text: '予約なしですか？' } }]
  });
  const sig = crypto.createHmac('sha256', LINE_SECRET).update(raw).digest('base64');
  const wh = await fetch(base + '/api/line/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-line-signature': sig },
    body: raw
  });
  assert.equal(wh.status, 200);
  assert.equal(fakeAi.requests.length, 0);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].messages[0].text, '完全予約制のため、事前のご予約をお願いします。');

  // Verify updated BOOKING_LIMIT_REPLY wording (no 「WEBでの」)
  assert.equal(BOOKING_LIMIT_REPLY, '本日のご予約の受付上限に達しました。お手数ですがお店に直接ご連絡ください。');
  assert.doesNotMatch(BOOKING_LIMIT_REPLY, /WEBでの/);

  // Verify admin.html FAQ UI & safety rules
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/admin.html'), 'utf8');
  assert.match(html, /よくある質問/);
  assert.match(html, /よくある質問を追加/);
  assert.doesNotMatch(html, /\binnerHTML\b/);
  assert.doesNotMatch(html, /\b(window\.)?(confirm|alert)\s*\(/);
  assert.doesNotMatch(html, /type\s*=\s*["']?number["']?/i);
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new vm.Script(m[1]));
});
