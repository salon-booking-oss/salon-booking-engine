'use strict';
// End-to-end test of examples/line-booking over HTTP, with LINE's API replaced by a fake fetch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../examples/line-booking/server.cjs');

const env = { CANCEL_SECRET: 'c'.repeat(40), ADMIN_TOKEN: 'admin-token-0123456789', PUBLIC_URL: 'https://booking.example',
  LINE_LOGIN_CHANNEL_ID: '1000000000', LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access-token', LIFF_ID: '1000000000-dummyLif' };

function fakeLine() {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith('/oauth2/v2.1/verify')) {
      const p = new URLSearchParams(opts.body);
      const ok = p.get('id_token') === 'good-id-token' && p.get('client_id') === env.LINE_LOGIN_CHANNEL_ID;
      return { ok, status: ok ? 200 : 400, json: async () => ok ? { sub: 'U' + 'a'.repeat(32), name: 'テスト' } : { error: 'invalid_request' } };
    }
    if (url.includes('/v2/bot/profile/')) return { ok: true, status: 200, json: async () => ({ userId: 'U' + 'a'.repeat(32), displayName: 'テスト' }) };
    if (url.endsWith('/v2/bot/message/push')) return { ok: true, status: 200, json: async () => ({}) };
    throw new Error('unexpected fetch ' + url);
  };
  return { calls, fetchImpl };
}

async function start(extraEnv = {}) {
  const line = fakeLine();
  const app = createApp({ env: { ...env, ...extraEnv }, fetchImpl: line.fetchImpl, now: () => new Date('2026-11-30T00:00:00Z'), log: { error() {} } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: res.status, body: res.headers.get('content-type').includes('json') ? await res.json() : await res.text() };
  };
  return { ...app, line, call, close: () => new Promise(r => app.server.close(r)) };
}

test('WEB booking, cancel link and admin list over HTTP', async t => {
  const s = await start(); t.after(s.close);
  const cfg = await s.call('/config.js');
  assert.match(cfg.body, /"liffId":"1000000000-dummyLif"/);
  assert.doesNotMatch(cfg.body, /dummy-access-token|cccc/);
  const menus = await s.call('/api/menus');
  assert.equal(menus.body.menus.some(m => m.id === 'consultation'), false, 'offline menu hidden');
  const av = await s.call('/api/availability?menuIds=cut,color&variants=color:short&startDate=2026-12-01&days=2');
  assert.deepEqual(Object.keys(av.body), ['2026-12-01', '2026-12-02']);
  assert.equal(av.body['2026-12-01'].pricing.discount.amountYen, 1000);
  assert.ok(av.body['2026-12-01'].availableStartTimes.includes('10:30'));
  const made = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'web-req-000001', menuIds: ['cut'], date: '2026-12-01', time: '10:30', customer: { name: '山田', phone: '09000000000', lineUserId: 'Uforged' } } });
  assert.equal(made.status, 200);
  assert.match(made.body.cancelUrl, /^https:\/\/booking\.example\/cancel\.html#id=/);
  assert.equal(s.line.calls.length, 0, 'no LINE user, no push (a browser-sent lineUserId is ignored)');
  const dup = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'web-req-000002', menuIds: ['cut'], date: '2026-12-01', time: '10:30', customer: { name: '佐藤', phone: '09000000000' } } });
  assert.equal(dup.status, 409);
  const token = decodeURIComponent(made.body.cancelUrl.split('token=')[1]);
  const id = made.body.reservation.id;
  assert.equal((await s.call('/api/reservations/' + id, { headers: { 'X-Cancel-Token': 'nope' } })).status, 403);
  assert.equal((await s.call('/api/reservations/' + id, { headers: { 'X-Cancel-Token': token } })).body.status, 'confirmed');
  assert.equal((await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31')).status, 401);
  const list = await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: { Authorization: 'Bearer ' + env.ADMIN_TOKEN } });
  assert.equal(list.body[0].customer.name, '山田');
  const c = await s.call(`/api/reservations/${id}/cancel`, { method: 'POST', body: { requestId: 'cancel-req-0001', cancelToken: token } });
  assert.equal(c.body.reservation.status, 'cancelled');
  assert.equal((await s.call('/../../package.json')).status, 404);
  assert.equal((await s.call('/index.html')).status, 200);
});

test('LINE booking: verified ID token links the user and sends a push', async t => {
  const s = await start(); t.after(s.close);
  const bad = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'line-req-00001', menuIds: ['cut'], date: '2026-12-01', time: '11:30', customer: { name: '山田', phone: '09000000000' }, lineIdToken: 'forged' } });
  assert.equal(bad.status, 403);
  const ok = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'line-req-00002', menuIds: ['cut'], date: '2026-12-01', time: '11:30', customer: { name: '山田', phone: '09000000000' }, lineIdToken: 'good-id-token' } });
  assert.equal(ok.status, 200);
  const push = s.line.calls.find(c => c.url.endsWith('/push'));
  const msg = JSON.parse(push.opts.body);
  assert.equal(msg.to, 'U' + 'a'.repeat(32));
  assert.match(msg.messages[0].text, /ご予約が確定しました/);
  assert.equal(push.opts.headers.Authorization, 'Bearer dummy-access-token');
});

test('server refuses to start without a cancel secret', () => {
  assert.throws(() => createApp({ env: { ...env, CANCEL_SECRET: '' } }), /CANCEL_SECRET/);
});

test('FIRESTORE_ROOT switches the server to the Firestore store', async () => {
  const calls = [];
  const fakeDb = {
    doc: p => { calls.push(p); return { get: async () => ({ exists: false }) }; },
    collection: () => ({ get: async () => ({ docs: [] }) }),
    runTransaction: async fn => fn({ getAll: async (...refs) => refs.map(() => ({ exists: false })), set() {}, delete() {} })
  };
  const app = createApp({ env: { ...env, FIRESTORE_ROOT: 'salons/test' }, firestoreDb: fakeDb, now: () => new Date('2026-11-30T00:00:00Z'), log: { error() {} } });
  const out = await app.svc.create({ requestId: 'fs-req-000001', menuIds: ['cut'], date: '2026-12-01', time: '11:00', customer: { name: '山田', phone: '09000000000' } }, { kind: 'customer' });
  assert.equal(out.ok, true);
  assert.ok(calls.some(p => p.startsWith('salons/test/days/')));
});

test('owner gets customer bookings on LINE (notify.owner "line"), not their own staff actions', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-'));
  const cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...require('../examples/sample-salon/config.json'), notify: { owner: 'line' } }));
  const s = await start({ OWNER_LINE_USER_ID: 'U' + 'b'.repeat(32), SALON_CONFIG: cfg }); t.after(s.close);
  const made = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'own-req-000001', menuIds: ['cut'], date: '2026-12-01', time: '12:30', customer: { name: '山田', phone: '09000000000' }, note: '短めで' } });
  assert.equal(made.status, 200);
  const toOwner = s.line.calls.filter(c => c.url.endsWith('/push') && JSON.parse(c.opts.body).to === 'U' + 'b'.repeat(32));
  assert.equal(toOwner.length, 1);
  assert.match(JSON.parse(toOwner[0].opts.body).messages[0].text, /新しい予約[\s\S]*山田 様 09000000000（WEB）[\s\S]*ご要望：短めで/);
  const admin = { Authorization: 'Bearer ' + env.ADMIN_TOKEN };
  const c = await s.call(`/api/admin/reservations/${made.body.reservation.id}/cancel`, { method: 'POST', headers: admin, body: { requestId: 'own-req-000002', expectedRevision: 1 } });
  assert.equal(c.body.reservation.status, 'cancelled');
  assert.equal(s.line.calls.filter(x => x.url.endsWith('/push')).length, 1, 'staff cancel of a WEB booking sends nothing');
});

test('WEB booking email reaches the store list only, never the customer view', async t => {
  const s = await start(); t.after(s.close);
  const admin = { Authorization: 'Bearer ' + env.ADMIN_TOKEN };
  const made = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'web-mail-00001', menuIds: ['cut'], date: '2026-12-01', time: '10:30', customer: { name: '合成', phone: '09000000102', email: 'synthetic-web@example.invalid' } } });
  assert.equal(made.status, 200);
  assert.equal(Object.hasOwn(made.body.reservation, 'customer'), false, 'the booking reply carries no customer data');
  const plain = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'web-mail-00002', menuIds: ['cut'], date: '2026-12-01', time: '13:00', customer: { name: '合成二', phone: '09000000103' } } });
  assert.equal(plain.status, 200);
  const list = (await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: admin })).body;
  assert.equal(list.find(r => r.id === made.body.reservation.id).customer.email, 'synthetic-web@example.invalid');
  assert.equal(list.find(r => r.id === plain.body.reservation.id).customer.email, null, 'no email: null, and the admin card shows no line');
  const token = decodeURIComponent(made.body.cancelUrl.split('token=')[1]);
  const own = await s.call('/api/reservations/' + made.body.reservation.id, { headers: { 'X-Cancel-Token': token } });
  assert.doesNotMatch(JSON.stringify(own.body), /synthetic-web@/, 'the cancel page never sees the email');
  const bad = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'web-mail-00003', menuIds: ['cut'], date: '2026-12-02', time: '10:30', customer: { name: '合成三', phone: '09000000104', email: 'not-an-email' } } });
  assert.equal(bad.status, 400);
});
