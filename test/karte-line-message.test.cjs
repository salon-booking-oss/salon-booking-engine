'use strict';
// カルテからLINEで個別メッセージ: POST /api/admin/customers/<id>/line-message
// - pushes the text to the linked LINE user and keeps a log on the karte (no revision change)
// - same requestId is not pushed twice; same requestId with other text is refused
// - refused without LINE link, for non-friends (no push), without access token, for bad text
// - admin.html shows the box only when features.lineMessage and the customer is LINE-linked

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const SECRET = 'k'.repeat(40);
const ADMIN_TOKEN = 'admin-token-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const USER_A = 'U' + 'a'.repeat(32);
const USER_B = 'U' + 'b'.repeat(32);
const TOKENS = { 'token-a': USER_A, 'token-b': USER_B };
let seq = 0;
const rid = () => 'line-msg-req-' + String(++seq).padStart(6, '0');

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-line-msg-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

async function startServer({ token = 'dummy-access', notFriend = [], pushFails = false } = {}) {
  const pushes = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/oauth2/v2.1/verify')) {
      const tok = new URLSearchParams(opts.body).get('id_token');
      if (tok && TOKENS[tok]) return { ok: true, status: 200, json: async () => ({ sub: TOKENS[tok], name: 'LINE' }) };
      return { ok: false, status: 400, json: async () => ({}) };
    }
    if (u.includes('/v2/bot/profile/')) {
      const id = decodeURIComponent(u.split('/').pop());
      return notFriend.includes(id) ? { ok: false, status: 404, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({}) };
    }
    if (u.includes('/v2/bot/message/push')) {
      pushes.push({ body: JSON.parse(opts.body), headers: opts.headers });
      if (pushFails) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const app = createApp({
    env: {
      CANCEL_SECRET: SECRET, ADMIN_TOKEN, PUBLIC_URL: 'https://booking.example',
      LINE_LOGIN_CHANNEL_ID: '1000000000', LINE_CHANNEL_ACCESS_TOKEN: token,
      SALON_CONFIG: tmpConfig({ ...sample, features: { ...sample.features, karte: true } })
    },
    fetchImpl,
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { ...app, call, pushes, close: () => new Promise(r => app.server.close(r)) };
}

async function lineBooking(s, token, name, phone) {
  const out = await s.call('/api/reservations', { method: 'POST', body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name, phone }, lineIdToken: token } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  return (await s.store.get('reservations/' + out.body.reservation.id)).data.customerId;
}
const send = (s, cid, body) => s.call(`/api/admin/customers/${cid}/line-message`, { method: 'POST', headers: ADMIN_HDR, body });

test('sends a free text to the linked LINE user, logs it on the karte, and does not resend the same request', async t => {
  const s = await startServer();
  t.after(s.close);
  const cid = await lineBooking(s, 'token-a', '連絡 太郎', '09012340001');
  const before = (await s.call(`/api/admin/customers/${cid}`, { headers: ADMIN_HDR })).body;
  assert.equal(before.line, true);
  assert.deepEqual(before.lineMessages, []);
  const features = (await s.call('/api/admin/features', { headers: ADMIN_HDR })).body;
  assert.equal(features.lineMessage, true);

  const pushesBefore = s.pushes.length;
  const reqId = rid();
  const out = await send(s, cid, { text: '  明日の時間を30分\r\n遅らせてもいいですか？  ', requestId: reqId });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.sent, true);
  assert.equal(s.pushes.length, pushesBefore + 1);
  const pushed = s.pushes.at(-1);
  assert.equal(pushed.body.to, USER_A);
  assert.equal(pushed.body.messages[0].text, '明日の時間を30分\n遅らせてもいいですか？');
  assert.match(pushed.headers['X-Line-Retry-Key'], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);

  const after = (await s.call(`/api/admin/customers/${cid}`, { headers: ADMIN_HDR })).body;
  assert.equal(after.revision, before.revision, 'log does not bump revision');
  assert.equal(after.lineMessages.length, 1);
  assert.equal(after.lineMessages[0].text, '明日の時間を30分\n遅らせてもいいですか？');
  assert.equal(after.lineMessages[0].ok, true);

  const again = await send(s, cid, { text: '明日の時間を30分\n遅らせてもいいですか？', requestId: reqId });
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(s.pushes.length, pushesBefore + 1, 'same requestId is not pushed twice');

  const reused = await send(s, cid, { text: '別の内容', requestId: reqId });
  assert.equal(reused.status, 409);
  assert.equal(reused.body.code, 'request_id_reused');

  for (const bad of ['', '   ', 'x'.repeat(1001), 'a\u0000b', 123]) {
    const r = await send(s, cid, { text: bad, requestId: rid() });
    assert.equal(r.status, 400, String(bad).slice(0, 10));
    assert.equal(r.body.code, 'invalid_line_message');
  }
  assert.equal(s.pushes.length, pushesBefore + 1);
});

test('refuses customers without LINE, non-friends (without pushing), unknown karte, and no access token', async t => {
  const s = await startServer({ notFriend: [USER_B] });
  t.after(s.close);
  const web = await s.call('/api/admin/reservations', { method: 'POST', headers: ADMIN_HDR, body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '13:00', customer: { name: 'ウェブ 花子', phone: '09012340002' } } });
  const webCid = web.body.reservation.customerId;
  const r1 = await send(s, webCid, { text: 'こんにちは', requestId: rid() });
  assert.equal(r1.status, 409);
  assert.equal(r1.body.code, 'line_not_linked');

  const cidB = await lineBooking(s, 'token-b', '友だち外 次郎', '09012340003');
  const n = s.pushes.length;
  const r2 = await send(s, cidB, { text: 'こんにちは', requestId: rid() });
  assert.equal(r2.status, 409);
  assert.equal(r2.body.code, 'line_not_friend');
  assert.equal(s.pushes.length, n, 'no push to a non-friend');

  const r3 = await send(s, 'c' + '0'.repeat(24), { text: 'こんにちは', requestId: rid() });
  assert.equal(r3.status, 404);

  const s2 = await startServer({ token: '' });
  t.after(s2.close);
  const cidA = await lineBooking(s2, 'token-a', '設定なし 三郎', '09012340004');
  const r4 = await send(s2, cidA, { text: 'こんにちは', requestId: rid() });
  assert.equal(r4.status, 409);
  assert.equal(r4.body.code, 'line_push_not_configured');
  assert.equal((await s2.call('/api/admin/features', { headers: ADMIN_HDR })).body.lineMessage, false);
});

test('a failed push is logged as failed and can be retried with the same requestId', async t => {
  const s = await startServer({ pushFails: true });
  t.after(s.close);
  const cid = await lineBooking(s, 'token-a', '失敗 四郎', '09012340005');
  const reqId = rid();
  const out = await send(s, cid, { text: '再送テスト', requestId: reqId });
  assert.equal(out.status, 409);
  assert.equal(out.body.code, 'line_send_failed');
  const k = (await s.call(`/api/admin/customers/${cid}`, { headers: ADMIN_HDR })).body;
  assert.equal(k.lineMessages.length, 1);
  assert.equal(k.lineMessages[0].ok, false);
  const n = s.pushes.length;
  const again = await send(s, cid, { text: '再送テスト', requestId: reqId });
  assert.equal(again.body.code, 'line_send_failed');
  assert.equal(s.pushes.length, n + 1, 'failed request is pushed again on retry');
  const k2 = (await s.call(`/api/admin/customers/${cid}`, { headers: ADMIN_HDR })).body;
  assert.equal(k2.lineMessages.length, 1, 'retry replaces the failed entry');
});

test('admin.html: LINE message box is shown only for LINE-linked customers when the feature is on', () => {
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/admin.html'), 'utf8');
  assert.match(html, /<div id="k-line-wrap" hidden>/);
  assert.match(html, /id="k-line-text" rows="4" maxlength="1000"/);
  assert.match(html, /state\.features\.lineMessage && currentCustomer && currentCustomer\.line/);
  assert.match(html, /\/line-message`, \{ text, requestId: reqId \}/);
  assert.match(html, /送ったあとは取り消せません/);
});
