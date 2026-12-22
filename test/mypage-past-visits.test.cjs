'use strict';
// マイページ「これまでのご来店」: POST /api/line/my-reservations also returns pastVisits
// - newest first, at most karte.customerPastVisits; confirmed visits whose start has passed only (no cancelled / pending)
// - only date / time / menu names (no price, notes, visit records, customer data)
// - the karte's bookings count too (store-entered on that karte) + legacyVisits from an importer
// - another LINE user sees nothing of it; unlinked or customerPastVisits 0 → []
// - mypage.html draws the section with textContent, hidden when empty

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../examples/line-booking/server.cjs');
const { normalizeConfig: loadConfig } = require('../src/config.cjs');
const sample = require('../examples/sample-salon/config.json');

const ADMIN_TOKEN = 'admin-token-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const USER_A = 'U' + 'a'.repeat(32);
const USER_B = 'U' + 'b'.repeat(32);
const TOKENS = { 'token-a': USER_A, 'token-b': USER_B };
let seq = 0;
const rid = () => 'past-visit-req-' + String(++seq).padStart(6, '0');

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-past-visits-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

async function startServer({ karte = true, pastVisits = 3 } = {}) {
  let currentNow = new Date('2026-12-01T00:00:00.000Z');
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/oauth2/v2.1/verify')) {
      const tok = new URLSearchParams(opts.body).get('id_token');
      if (tok && TOKENS[tok]) return { ok: true, status: 200, json: async () => ({ sub: TOKENS[tok], name: 'LINE' }) };
      return { ok: false, status: 400, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const config = { ...sample, features: { ...sample.features, karte }, karte: { customerPastVisits: pastVisits } };
  const app = createApp({
    env: {
      CANCEL_SECRET: 'p'.repeat(40), ADMIN_TOKEN, PUBLIC_URL: 'https://booking.example',
      LINE_LOGIN_CHANNEL_ID: '1000000000', LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access',
      SALON_CONFIG: tmpConfig(config)
    },
    fetchImpl,
    now: () => new Date(currentNow.getTime()),
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { ...app, call, setNow: iso => { currentNow = new Date(iso); }, close: () => new Promise(r => app.server.close(r)) };
}

async function lineBook(s, token, date, time, menuIds = ['cut'], customer = { name: '来店 花子', phone: '09012345678' }) {
  const out = await s.call('/api/reservations', { method: 'POST', body: { requestId: rid(), menuIds, date, time, customer, lineIdToken: token } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  return out.body.reservation;
}
const mine = (s, token) => s.call('/api/line/my-reservations', { method: 'POST', body: { lineIdToken: token } });

test('shows the newest 3 past confirmed visits (date, time, menus only); cancelled and upcoming are left out; other user sees none', async t => {
  const s = await startServer();
  t.after(s.close);
  await lineBook(s, 'token-a', '2026-12-02', '11:00');
  await lineBook(s, 'token-a', '2026-12-03', '11:00', ['kids_cut']);
  const r3 = await lineBook(s, 'token-a', '2026-12-04', '11:00', ['cut'], {});
  const toCancel = await lineBook(s, 'token-a', '2026-12-05', '11:00', ['cut'], {});
  // 4th+ booking of the day is held as pending by the daily limit: never confirmed → not a visit
  const held = await lineBook(s, 'token-a', '2026-12-08', '11:00', ['cut'], {});
  assert.equal(held.status, 'pending');
  await lineBook(s, 'token-a', '2026-12-22', '11:00', ['cut'], {});
  void r3;
  const cid = (await s.store.get('reservations/' + toCancel.id)).data.customerId;
  const can = await s.call(`/api/admin/reservations/${toCancel.id}/cancel`, { method: 'POST', headers: ADMIN_HDR, body: { requestId: rid(), expectedRevision: toCancel.revision, reason: 'store' } });
  assert.equal(can.status, 200, JSON.stringify(can.body));
  // A booking the store entered on the same karte counts as the customer's visit.
  const st = await s.call('/api/admin/reservations', { method: 'POST', headers: ADMIN_HDR, body: { requestId: rid(), customerId: cid, menuIds: ['shave'], date: '2026-12-09', time: '15:00', customer: { name: '来店 花子', phone: '09012345678' } } });
  assert.equal(st.status, 200, JSON.stringify(st.body));
  // Another LINE user's past visit
  await lineBook(s, 'token-b', '2026-12-08', '13:00', ['cut'], { name: '別人 次郎', phone: '09087654321' });

  // Before any visit: nothing yet
  const before = await mine(s, 'token-a');
  assert.deepEqual(before.body.pastVisits, []);

  s.setNow('2026-12-10T00:00:00.000Z');
  const out = await mine(s, 'token-a');
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.pastVisits.map(v => v.date), ['2026-12-09', '2026-12-04', '2026-12-03']);
  assert.deepEqual(out.body.pastVisits[0], { date: '2026-12-09', time: '15:00', menus: [out.body.pastVisits[0].menus[0]] });
  for (const v of out.body.pastVisits) assert.deepEqual(Object.keys(v).sort(), ['date', 'menus', 'time']);
  assert.ok(!JSON.stringify(out.body.pastVisits).includes('09012345678'));
  // Upcoming booking still listed as a reservation, not as a visit
  assert.deepEqual(out.body.reservations.map(r => r.start.date), ['2026-12-22']);

  const other = await mine(s, 'token-b');
  assert.deepEqual(other.body.pastVisits.map(v => v.date), ['2026-12-08']);
  assert.equal(other.body.pastVisits[0].time, '13:00');
});

test('legacyVisits from an importer are merged in (no duplicates); bad entries and future dates are skipped', async t => {
  const s = await startServer();
  t.after(s.close);
  const r = await lineBook(s, 'token-a', '2026-12-02', '11:00');
  const cid = (await s.store.get('reservations/' + r.id)).data.customerId;
  await s.store.runTransaction(async tx => {
    const c = await tx.get('customers/' + cid);
    tx.set('customers/' + cid, { ...c.data, legacyVisits: [
      { date: '2026-10-01', time: '10:00', menus: ['カット', 'カラー'] },
      { date: '2026-12-02', time: '11:00', menus: ['重複'] },
      { date: '2026-11-15', menus: ['パーマ'] },
      { date: '2026-12-31', menus: ['未来'] },
      { date: 'bad', menus: ['x'] },
      null
    ] });
  });
  s.setNow('2026-12-10T00:00:00.000Z');
  const out = await mine(s, 'token-a');
  assert.deepEqual(out.body.pastVisits, [
    { date: '2026-12-02', time: '11:00', menus: out.body.pastVisits[0].menus },
    { date: '2026-11-15', time: '', menus: ['パーマ'] },
    { date: '2026-10-01', time: '10:00', menus: ['カット', 'カラー'] }
  ]);
  assert.notDeepEqual(out.body.pastVisits[0].menus, ['重複']);
});

test('nothing is shown after unlinking, with customerPastVisits 0, or for a fake token; works without the karte too', async t => {
  const s = await startServer();
  t.after(s.close);
  await lineBook(s, 'token-a', '2026-12-02', '11:00');
  s.setNow('2026-12-10T00:00:00.000Z');
  assert.equal((await mine(s, 'token-a')).body.pastVisits.length, 1);
  assert.equal((await mine(s, 'fake-token')).status, 403);
  await s.call('/api/line/unlink', { method: 'POST', body: { lineIdToken: 'token-a' } });
  assert.deepEqual((await mine(s, 'token-a')).body.pastVisits, []);

  const off = await startServer({ pastVisits: 0 });
  t.after(off.close);
  await lineBook(off, 'token-a', '2026-12-02', '11:00');
  off.setNow('2026-12-10T00:00:00.000Z');
  assert.deepEqual((await mine(off, 'token-a')).body.pastVisits, []);

  const noKarte = await startServer({ karte: false });
  t.after(noKarte.close);
  await lineBook(noKarte, 'token-a', '2026-12-02', '11:00');
  await lineBook(noKarte, 'token-b', '2026-12-03', '11:00', ['cut'], { name: '別人 次郎', phone: '09087654321' });
  noKarte.setNow('2026-12-10T00:00:00.000Z');
  assert.deepEqual((await mine(noKarte, 'token-a')).body.pastVisits.map(v => v.date), ['2026-12-02']);
});

test('config: karte.customerPastVisits defaults to 0 and must be 0-10', () => {
  assert.equal(loadConfig({ ...sample }).karte.customerPastVisits, 0);
  assert.equal(loadConfig({ ...sample, karte: { customerPastVisits: 3 } }).karte.customerPastVisits, 3);
  assert.throws(() => loadConfig({ ...sample, karte: { customerPastVisits: 11 } }), /customerPastVisits/);
  assert.throws(() => loadConfig({ ...sample, karte: { customerPastVisits: '3' } }), /customerPastVisits/);
});

test('mypage.html has the これまでのご来店 section, hidden until there are visits, drawn with textContent', () => {
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/mypage.html'), 'utf8');
  assert.match(html, /<section class="panel" id="pastPanel" hidden>/);
  assert.match(html, /これまでのご来店/);
  assert.match(html, /renderPast\(resList\.data\.pastVisits\)/);
  const fn = html.slice(html.indexOf('function renderPast'), html.indexOf('function renderLink'));
  assert.ok(!/innerHTML/.test(fn));
});
