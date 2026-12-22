'use strict';
// Optional features: カルテ, AI受付 (with a fake Claude client) and the homepage.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createBookingService, createMemoryStore, normalizeConfig } = require('../src/index.cjs');
const { createReception, LIMIT_REPLY } = require('../src/ai/reception.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const SECRET = 'test-secret-test-secret-test-secret-0123';
const STAFF = { kind: 'store', staffId: 'staff-1' };
const CUSTOMER = { kind: 'customer' };
let seq = 0;
const rid = () => 'req-' + String(++seq).padStart(6, '0');
const withFeatures = (features, extra = {}) => ({ ...sample, features, ...extra });
const SITE = { catchcopy: 'ひとりで、ていねいに。', concept: '完全予約制のプライベートサロンです。\n\n<script>alert(1)</script>', address: '東京都どこか1-2-3', phone: '03-0000-0000', themeColor: '#aa5500' };

function setup(features, at = '2026-11-30T00:00:00Z') {
  let instant = new Date(at);
  const store = createMemoryStore();
  const svc = createBookingService({ config: withFeatures(features), store, now: () => instant, cancelSecret: SECRET });
  return { svc, store, setNow: iso => { instant = new Date(iso); } };
}

test('features: off by default, typos and missing homepage text are reported', () => {
  assert.deepEqual({ ...normalizeConfig(sample).features }, { homepage: false, aiReception: false, karte: false, retail: false });
  assert.throws(() => normalizeConfig(withFeatures({ karute: true })), /features\.karute/);
  assert.throws(() => normalizeConfig(withFeatures({ karte: 'yes' })), /true か false/);
  assert.throws(() => normalizeConfig(withFeatures({ homepage: true }, { site: undefined })), /site/);
  assert.throws(() => normalizeConfig(withFeatures({ homepage: true }, { site: { ...SITE, mapUrl: 'javascript:alert(1)' } })), /mapUrl/);
  assert.equal(normalizeConfig(withFeatures({ homepage: true }, { site: SITE })).site.themeColor, '#aa5500');
  assert.equal(normalizeConfig(sample).ai.model, 'claude-sonnet-5-5');
  assert.equal(normalizeConfig({ ...sample, ai: { model: 'claude-haiku-5-5' } }).ai.model, 'claude-haiku-5-5');
  assert.throws(() => normalizeConfig({ ...sample, ai: { model: 'gpt-5' } }), /ai\.model/);
});

test('カルテ: one record per customer, history, notes; nothing when turned off', async () => {
  const off = setup({});
  await off.svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '11:00', customer: { name: '山田 花子', phone: '090-0000-0000' } }, CUSTOMER);
  assert.equal((await off.store.list('customers/')).length, 0);
  await assert.rejects(off.svc.searchCustomers({}, STAFF), /karte_disabled/);

  const { svc } = setup({ karte: true });
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '11:00', customer: { name: '山田 花子', phone: '090-0000-0000' } }, CUSTOMER);
  assert.equal(a.reservation.customerId, undefined, 'customers never see the カルテ id');
  const b = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-08', time: '11:00', customer: { name: '山田花子', phone: '09000000000' } }, CUSTOMER);
  await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time: '11:00', customer: { name: '山田 太郎', phone: '090-0000-0000' } }, CUSTOMER);
  const found = await svc.searchCustomers({ query: '山田' }, STAFF);
  assert.equal(found.length, 2, 'same phone, different name: two people');
  assert.equal((await svc.searchCustomers({ query: '0900000' }, STAFF)).length, 2);
  const hanako = found.find(c => c.name.includes('花子'));
  assert.equal(hanako.visits, 2);
  await svc.cancel({ requestId: rid(), reservationId: b.reservation.id, cancelToken: b.cancelToken }, CUSTOMER);
  const note = { requestId: 'note-000001', customerId: hanako.id, text: 'カラー 7レベル。根元しみやすい' };
  assert.equal((await svc.addCustomerNote(note, STAFF)).replayed, false);
  assert.equal((await svc.addCustomerNote(note, STAFF)).replayed, true, 'resent note is not added twice');
  await assert.rejects(svc.addCustomerNote(note, CUSTOMER), /unauthorized/);
  const k = await svc.getCustomer(hanako.id, STAFF);
  assert.equal(k.notes.length, 1);
  assert.deepEqual(k.history.map(h => [h.date, h.status]), [['2026-12-08', 'cancelled'], ['2026-12-01', 'confirmed']]);
  assert.equal((await svc.setCustomerProfileNote({ customerId: hanako.id, profileNote: 'ジアミンNG', expectedRevision: k.revision }, STAFF)).ok, true);
  assert.equal((await svc.setCustomerProfileNote({ customerId: hanako.id, profileNote: '古い画面', expectedRevision: k.revision }, STAFF)).code, 'revision_conflict');
  assert.equal((await svc.getCustomer(hanako.id, STAFF)).profileNote, 'ジアミンNG');
});

// A stand-in for the Anthropic client: replays scripted turns and records every request.
function fakeClaude(script) {
  const requests = [];
  let n = 0;
  return { requests, beta: { messages: { create: async req => {
    requests.push(JSON.parse(JSON.stringify(req)));
    const step = script[n++];
    if (!step) throw new Error('no more scripted turns');
    return typeof step === 'function' ? step(req) : step;
  } } } };
}
const toolUse = (name, input, id = 'tu_' + name + '_' + (++seq)) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] });
const say = text => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const lastToolResult = req => JSON.parse(req.messages[req.messages.length - 1].content[0].content);

test('AI受付: books only after the customer answered, and only their own bookings', async () => {
  const { svc, store } = setup({ aiReception: true, karte: true });
  let proposalId = null;
  const client = fakeClaude([
    toolUse('check_availability', { menuIds: ['cut'], variants: null, startDate: '2026-12-01', days: 1 }),
    toolUse('propose_booking', { menuIds: ['cut'], variants: null, date: '2026-12-01', time: '11:00', name: '佐藤 一郎', phone: '080-1111-2222', note: null }),
    req => { proposalId = lastToolResult(req).proposalId; return toolUse('create_booking', { proposalId }); },
    req => { assert.equal(lastToolResult(req).reason, 'customer_has_not_confirmed_yet'); return say('12/1 11:00 カット 4,000円でよろしいですか？'); },
    () => toolUse('create_booking', { proposalId }),
    req => { assert.equal(lastToolResult(req).ok, true); return say('ご予約を承りました。'); },
    toolUse('propose_cancel', { reservationId: 'someone-else' }),
    req => { assert.equal(lastToolResult(req).reason, 'not_found'); return say('ご予約が見つかりませんでした。'); },
  ]);
  const ai = createReception({ service: svc, store, client, now: () => new Date('2026-11-30T00:00:00Z') });
  const U = 'U' + 'b'.repeat(32);
  assert.match(await ai.handle({ userId: U, text: '明日の11時にカットできますか？佐藤一郎 080-1111-2222', eventId: 'ev1' }), /よろしいですか/);
  const first = client.requests[0];
  assert.match(first.messages[0].content, /［現在 2026-11-30（月）09:00］/);
  assert.equal(first.model, 'claude-sonnet-5-5');
  assert.deepEqual(first.betas, ['server-side-fallback-2026-07-01']);
  assert.ok(first.tools.every(t => t.strict && t.input_schema.additionalProperties === false));
  assert.equal(first.thinking, undefined);
  assert.equal((await store.list('reservations/')).length, 0, 'nothing booked before the customer answered');
  assert.equal(await ai.handle({ userId: U, text: '同じ内容', eventId: 'ev1' }), null, 'LINE redelivery is ignored');
  assert.match(await ai.handle({ userId: U, text: 'はい、お願いします', eventId: 'ev2' }), /承りました/);
  const res = (await store.list('reservations/')).map(x => x.data);
  assert.equal(res.length, 1);
  assert.equal(res[0].customer.lineUserId, U, 'LINE id comes from the webhook, not the model');
  assert.equal(res[0].customer.name, '佐藤 一郎');
  assert.match(await ai.handle({ userId: 'U' + 'c'.repeat(32), text: `${res[0].id} をキャンセル`, eventId: 'ev3' }), /見つかりません/);
  // History is append-only: earlier assistant turns are sent back exactly as received.
  const later = client.requests[4].messages;
  assert.deepEqual(later.slice(0, client.requests[3].messages.length), client.requests[3].messages);
});

test('AI受付: buttons — 予約の確認・キャンセル without the AI, 予約の変更 with a confirmed proposal', async () => {
  const { svc, store } = setup({ aiReception: true });
  const U = 'U' + '1'.repeat(32), OTHER = 'U' + '2'.repeat(32);
  const book = (date, time, userId = U) => svc.create({ requestId: rid(), menuIds: ['cut'], date, time, customer: { name: '佐藤 一郎', phone: '080-1111-2222', lineUserId: userId } }, CUSTOMER);
  const a = await book('2026-12-02', '11:00'), b = await book('2026-12-03', '14:00');
  await book('2026-12-04', '11:00', OTHER);
  let proposalId = null;
  const client = fakeClaude([
    req => { assert.match(req.messages.at(-1).content, new RegExp(`［変更したい予約 reservationId=${b.reservation.id}`)); return toolUse('propose_change', { reservationId: b.reservation.id, date: '2026-12-03', time: '14:30' }); },
    req => { const r = lastToolResult(req); assert.equal(r.ok, true, 'moving within its own time is allowed'); proposalId = r.proposalId; return toolUse('change_booking', { proposalId }); },
    req => { assert.equal(lastToolResult(req).reason, 'customer_has_not_confirmed_yet'); return say('12/3 14:30 に変更してよろしいですか？'); },
    () => toolUse('change_booking', { proposalId }),
    req => { assert.equal(lastToolResult(req).ok, true); return say('変更しました。'); },
    toolUse('propose_cancel', { reservationId: b.reservation.id }),
    req => { proposalId = lastToolResult(req).proposalId; return toolUse('cancel_booking', { proposalId }); },
    req => { assert.equal(lastToolResult(req).reason, 'customer_has_not_confirmed_yet'); return say('キャンセルしてよろしいですか？'); },
  ]);
  const ai = createReception({ service: svc, store, client, now: () => new Date('2026-11-30T00:00:00Z'), dailyLimitPerUser: 3 });
  const MAIN = ['予約する', '予約の確認', '予約の変更', '予約のキャンセル'];

  const list = await ai.respond({ userId: U, text: '予約の確認' });
  assert.match(list.text, /2件/);
  assert.match(list.text, /12\/2（水）11:00〜 カット/);
  assert.doesNotMatch(list.text, /12\/4/, 'only this customer\'s bookings');
  assert.deepEqual(list.quickReply, MAIN);
  assert.equal(client.requests.length, 0, 'answered without the AI');

  const pick = await ai.respond({ userId: U, text: '予約のキャンセル' });
  assert.deepEqual(pick.quickReply, ['12/2（水）11:00', '12/3（木）14:00', 'やめる']);
  const ask = await ai.respond({ userId: U, text: '12/2（水）11:00' });
  assert.match(ask.text, /キャンセルしますか/);
  assert.deepEqual(ask.quickReply, ['取り消す', 'やめる']);
  assert.match((await ai.respond({ userId: U, text: 'やめる' })).text, /中止/);
  assert.equal((await store.get('reservations/' + a.reservation.id)).data.status, 'confirmed', 'nothing cancelled after やめる');

  await ai.respond({ userId: U, text: '予約のキャンセル' });
  await ai.respond({ userId: U, text: '12/2（水）11:00' });
  assert.match((await ai.respond({ userId: U, text: '取り消す' })).text, /キャンセルしました/);
  assert.equal((await store.get('reservations/' + a.reservation.id)).data.status, 'cancelled');
  assert.equal(client.requests.length, 0, 'cancel by buttons never calls the AI');

  const ch = await ai.respond({ userId: U, text: '予約の変更' });
  assert.match(ch.text, /12\/3（木）14:00〜 カット のご予約を変更します/, 'one booking left: picked directly');
  const proposal = await ai.respond({ userId: U, text: '同じ日の14時半で' });
  assert.deepEqual(proposal.quickReply, ['はい、お願いします', 'やめる']);
  assert.equal((await store.get('reservations/' + b.reservation.id)).data.start.time, '14:00', 'not changed before the answer');
  assert.match((await ai.respond({ userId: U, text: 'はい、お願いします' })).text, /変更しました/);
  assert.equal((await store.get('reservations/' + b.reservation.id)).data.start.time, '14:30');

  // A cancel through the AI also waits for the customer's answer; the daily limit still answers with buttons.
  const c2 = await ai.respond({ userId: U, text: '12/3のをキャンセルしたい' });
  assert.equal(c2.text, 'キャンセルしてよろしいですか？');
  assert.equal(c2.quickReply[0], 'はい、お願いします');
  assert.equal((await store.get('reservations/' + b.reservation.id)).data.status, 'confirmed');
  assert.deepEqual(await ai.respond({ userId: U, text: 'はい' }), { text: LIMIT_REPLY, quickReply: MAIN });
  assert.match((await ai.respond({ userId: U, text: '予約の確認' })).text, /1件/, 'buttons work past the AI limit');
});

test('AI受付: a main button drops a waiting change and the old talk; after a cancel, 予約する starts a clean new booking', async () => {
  const { svc, store } = setup({ aiReception: true });
  const U = 'U' + '4'.repeat(32);
  const r = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '14:00', customer: { name: '佐藤 一郎', phone: '080-1111-2222', lineUserId: U } }, CUSTOMER);
  const fresh = (req, what) => {
    assert.equal(req.messages.length, 1, `${what}: the AI starts from a clean conversation`);
    assert.doesNotMatch(req.messages[0].content, /変更したい予約/, `${what}: no longer the change`);
  };
  const client = fakeClaude([
    req => { fresh(req, '予約する'); assert.match(req.messages[0].content, /カット$/); return say('12/10（木）13:00から空いています。'); },
    req => { fresh(req, '予約の確認'); return say('はい。'); },
    req => { fresh(req, 'after the cancel'); return say('ご希望の日時をお知らせください。'); }
  ]);
  const ai = createReception({ service: svc, store, client, now: () => new Date('2026-11-30T00:00:00Z') });
  const MAIN = ['予約する', '予約の確認', '予約の変更', '予約のキャンセル'];

  // 変更 → 予約する: a new booking, answered without the AI.
  assert.match((await ai.respond({ userId: U, text: '予約の変更' })).text, /のご予約を変更します/);
  const book = await ai.respond({ userId: U, text: '予約する' });
  assert.match(book.text, /ご希望のメニューと日時を送ってください/);
  assert.match(book.text, /メニュー：.*カット/);
  assert.deepEqual(book.quickReply, ['やめる']);
  assert.equal(client.requests.length, 0, '予約する is answered without the AI');
  await ai.respond({ userId: U, text: 'カット' });

  // 変更 → 予約の確認.
  assert.match((await ai.respond({ userId: U, text: '予約の変更' })).text, /のご予約を変更します/);
  assert.match((await ai.respond({ userId: U, text: '予約の確認' })).text, /1件/);
  await ai.respond({ userId: U, text: '来週の土曜' });

  // 変更 → キャンセル → 取り消す → 予約する: nothing of the change is left.
  assert.match((await ai.respond({ userId: U, text: '予約の変更' })).text, /のご予約を変更します/);
  assert.match((await ai.respond({ userId: U, text: '予約のキャンセル' })).text, /キャンセルしますか/);
  assert.match((await ai.respond({ userId: U, text: '取り消す' })).text, /キャンセルしました/);
  assert.equal((await store.get('reservations/' + r.reservation.id)).data.status, 'cancelled');
  assert.match((await ai.respond({ userId: U, text: '予約する' })).text, /ご希望のメニューと日時/);
  await ai.respond({ userId: U, text: '13時で予約したい' });
  const conv = (await store.list('conversations/')).map(x => x.data);
  assert.equal(conv[0].changeTarget, null);
  assert.equal(client.requests.length, 3);
  assert.deepEqual((await ai.respond({ userId: U, text: '予約の変更' })), { text: '変更できるご予約はありません。', quickReply: MAIN });
});

test('AI受付: change and cancel stop at the cancel deadline', async () => {
  const { svc, store } = setup({ aiReception: true });
  const U = 'U' + '3'.repeat(32);
  const r = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '11:00', customer: { name: '佐藤', phone: '080-1111-2222', lineUserId: U } }, CUSTOMER);
  const client = fakeClaude([
    toolUse('propose_change', { reservationId: r.reservation.id, date: '2026-12-02', time: '11:00' }),
    req => { assert.equal(lastToolResult(req).reason, 'deadline_passed'); return say('お店に直接ご連絡ください。'); },
  ]);
  const ai = createReception({ service: svc, store, client, now: () => new Date('2026-11-30T05:00:00Z') });
  assert.match((await ai.respond({ userId: U, text: '予約の変更' })).text, /受付時間を過ぎています/);
  await ai.respond({ userId: U, text: '明日のを明後日に変えて' });
});

test('AI受付: refusal and tool errors end in a polite fixed reply', async () => {
  const { svc, store } = setup({ aiReception: true });
  const client = fakeClaude([{ stop_reason: 'refusal', content: [] }]);
  const ai = createReception({ service: svc, store, client, now: () => new Date('2026-11-30T00:00:00Z') });
  assert.match(await ai.handle({ userId: 'U' + 'd'.repeat(32), text: '???' }), /お答えできません/);
  const haiku = fakeClaude([say('はい')]);
  await createReception({ service: svc, store, client: haiku, model: 'claude-haiku-5-5' }).handle({ userId: 'U' + 'f'.repeat(32), text: 'こんにちは' });
  assert.equal(haiku.requests[0].fallbacks, undefined, 'Haiku has no server-side fallback');
});

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

test('server: homepage, LINE webhook signature, カルテ API', async t => {
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({}) }; };
  const env = { CANCEL_SECRET: 'c'.repeat(40), ADMIN_TOKEN: 'admin-token-0123456789', LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access-token',
    LINE_CHANNEL_SECRET: 'line-secret-for-tests', SALON_CONFIG: tmpConfig(withFeatures({ homepage: true, aiReception: true, karte: true }, { site: SITE })) };
  const client = fakeClaude([say('こんにちは！ご予約ですね。')]);
  const app = createApp({ env, fetchImpl, anthropicClient: client, now: () => new Date('2026-11-30T00:00:00Z'), log: { error() {} } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => app.server.close(r)));
  const base = 'http://127.0.0.1:' + app.server.address().port;

  const home = await (await fetch(base + '/')).text();
  assert.doesNotMatch(home, /ひとりで、ていねいに。/, 'no catch copy on the entry page');
  assert.match(home, /お電話でのご予約は、基本的に承っておりません/);
  assert.match(home, /href="\/booking\.html"/);
  assert.match(home, /<h2>LINEからのご予約<\/h2>.*<span class="btn line off" aria-disabled="true">LINE予約（準備中）<\/span>/, 'without LIFF id or lineUrl, LINE予約 shows as coming soon');
  assert.doesNotMatch(home, /<a class="btn line"/, 'the coming-soon button is not a link');
  assert.ok(home.indexOf('LINEからのご予約') < home.indexOf('WEBからのご予約'), 'LINE comes before WEB');
  assert.match(home, /下のWEBから/, 'the lead names only the ways that work now');
  assert.doesNotMatch(home, /<script>alert/, 'config text is escaped');
  assert.match(home, /--accent: #aa5500/);
  assert.match(await (await fetch(base + '/booking.html')).text(), /id="menus"/);

  const body = JSON.stringify({ events: [{ type: 'message', webhookEventId: 'w1', replyToken: 'rt1', source: { type: 'user', userId: 'U' + 'e'.repeat(32) }, message: { type: 'text', text: 'こんにちは' } }] });
  const sig = crypto.createHmac('sha256', env.LINE_CHANNEL_SECRET).update(body).digest('base64');
  assert.equal((await fetch(base + '/api/line/webhook', { method: 'POST', body, headers: { 'X-Line-Signature': 'bad' } })).status, 401);
  assert.equal(client.requests.length, 0);
  assert.equal((await fetch(base + '/api/line/webhook', { method: 'POST', body, headers: { 'X-Line-Signature': sig } })).status, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v2\/bot\/message\/reply$/);
  const btn = l => ({ type: 'action', action: { type: 'message', label: l, text: l } });
  assert.deepEqual(calls[0].body, { replyToken: 'rt1', messages: [{ type: 'text', text: 'こんにちは！ご予約ですね。',
    quickReply: { items: ['予約する', '予約の確認', '予約の変更', '予約のキャンセル'].map(btn) } }] });
  assert.doesNotMatch(await (await fetch(base + '/config.js')).text(), /line-secret|dummy-access/);

  const admin = { Authorization: 'Bearer ' + env.ADMIN_TOKEN, 'Content-Type': 'application/json' };
  await fetch(base + '/api/reservations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: 'web-req-100001', menuIds: ['cut'], date: '2026-12-01', time: '10:30', customer: { name: '鈴木', phone: '09012345678' } }) });
  assert.deepEqual(await (await fetch(base + '/api/admin/features', { headers: admin })).json(), { homepage: true, aiReception: true, karte: true, retail: false, aiReceptionRunning: true, lineMessage: true });
  const found = await (await fetch(base + '/api/admin/customers?q=' + encodeURIComponent('鈴木'), { headers: admin })).json();
  assert.equal(found.length, 1);
  assert.equal((await fetch(base + '/api/admin/customers', {})).status, 401);
  await fetch(base + `/api/admin/customers/${found[0].id}/notes`, { method: 'POST', headers: admin, body: JSON.stringify({ requestId: 'note-100001', text: 'ショート希望' }) });
  const k = await (await fetch(base + '/api/admin/customers/' + found[0].id, { headers: admin })).json();
  assert.equal(k.notes[0].text, 'ショート希望');
  assert.equal(k.history.length, 1);
});

test('server: AI受付 stays off when keys are missing, and the booking page stays at /', async t => {
  const errors = [];
  const env = { CANCEL_SECRET: 'c'.repeat(40), SALON_CONFIG: tmpConfig(withFeatures({ aiReception: true })) };
  const app = createApp({ env, log: { error: m => errors.push(m) } });
  assert.equal(app.reception, null);
  assert.match(errors[0], /ANTHROPIC_API_KEY/);
  await new Promise(r => app.server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => app.server.close(r)));
  assert.match(await (await fetch('http://127.0.0.1:' + app.server.address().port + '/')).text(), /id="menus"/);
});

test('entry page: LINE and WEB booking buttons, phone policy, hours, address; booking week answer has hours', async t => {
  const site = { ...SITE, lineUrl: 'https://lin.ee/abc' };
  assert.throws(() => normalizeConfig(withFeatures({ homepage: true }, { site: { ...SITE, lineUrl: 'line://x' } })), /lineUrl/);
  const env = { CANCEL_SECRET: 'c'.repeat(40), ADMIN_TOKEN: 'admin-token-0123456789',
    SALON_CONFIG: tmpConfig(withFeatures({ homepage: true }, { site, salon: { ...sample.salon, name: '店</script>' } })) };
  const app = createApp({ env, now: () => new Date('2026-11-30T00:00:00Z'), log: { error() {} } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => app.server.close(r)));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const home = await (await fetch(base + '/')).text();
  assert.match(home, /<a class="btn line" href="https:\/\/lin\.ee\/abc"/, 'without a LIFF id, LINE予約 goes to the official account');
  assert.doesNotMatch(home, /準備中/);
  assert.match(home, /<a class="btn web" href="\/booking\.html">WEB予約/);
  assert.match(home, /google\.com\/maps\/search/);
  assert.throws(() => normalizeConfig(withFeatures({ homepage: true }, { site: { ...SITE, phoneBooking: 'yes' } })), /phoneBooking/);
  assert.match(home, /本日：お休みです/, '2026-11-30 is a Monday, the sample salon is closed on Mondays');
  const cfg = await (await fetch(base + '/config.js')).text();
  assert.doesNotMatch(cfg, /<\/script>/, 'config.js cannot close a script tag');
  assert.match(cfg, /"timeZone":"Asia\/Tokyo"/);
  const week = await (await fetch(base + '/api/availability?menuIds=cut&startDate=2026-11-30&days=7')).json();
  assert.equal(week['2026-11-30'].closed, true);
  assert.equal(week['2026-11-30'].closedReason, 'regular_holiday');
  assert.equal(week['2026-12-01'].open, '10:30');
  assert.equal(week['2026-12-01'].close, '19:00');
  assert.equal(week['2026-12-01'].startIntervalMinutes, 30);
});

test('entry page: LIFF link for LINE予約, phone bookings shown when accepted', async t => {
  const env = { CANCEL_SECRET: 'c'.repeat(40), ADMIN_TOKEN: 'admin-token-0123456789', LIFF_ID: '1234567890-AbCdEfGh',
    SALON_CONFIG: tmpConfig(withFeatures({ homepage: true }, { site: { ...SITE, phoneBooking: true, lineUrl: 'https://lin.ee/abc' } })) };
  const app = createApp({ env, now: () => new Date('2026-11-30T00:00:00Z'), log: { error() {} } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => app.server.close(r)));
  const home = await (await fetch('http://127.0.0.1:' + app.server.address().port + '/')).text();
  assert.match(home, /href="https:\/\/liff\.line\.me\/1234567890-AbCdEfGh"/);
  assert.match(home, /<h2>お電話でのご予約<\/h2><p class="tel">03-0000-0000<\/p><a class="btn tel" href="tel:0300000000">電話する/);
  assert.match(home, /下のLINE・WEB・お電話から/);
  assert.ok(home.indexOf('LINEからのご予約') < home.indexOf('WEBからのご予約') && home.indexOf('WEBからのご予約') < home.indexOf('お電話でのご予約'), 'LINE → WEB → phone');
  assert.doesNotMatch(home, /承っておりません/);
  assert.match(home, /公式LINE ↗/);
});
