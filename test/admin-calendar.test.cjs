'use strict';
// Admin calendar API (business-days), config validation, store warnings / force save,
// personal blocks impacting customer availability, and admin.html XSS / syntax checks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig } = require('../src/index.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const BASE_ENV = {
  CANCEL_SECRET: 'c'.repeat(40),
  ADMIN_TOKEN: 'admin-token-0123456789',
  PUBLIC_URL: 'https://booking.example',
  OWNER_EMAIL: 'owner@example.invalid',
  GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop'
};
const ADMIN_HDR = { Authorization: 'Bearer ' + BASE_ENV.ADMIN_TOKEN };

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-cal-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeMail() {
  const sent = [];
  return { sent, sendMail: async m => { sent.push(m); return { messageId: 'm-' + sent.length }; } };
}

async function start({ config = {}, nowIso = '2026-12-08T00:00:00Z', mail = fakeMail() } = {}) {
  const app = createApp({
    env: { ...BASE_ENV, SALON_CONFIG: tmpConfig({ ...sample, ...config }) },
    mailTransport: mail,
    now: () => new Date(nowIso),
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, body: ct.includes('json') ? await res.json() : await res.text() };
  };
  return { ...app, mail, call, close: () => new Promise(r => app.server.close(r)) };
}

test('config: admin calendarStart/calendarEnd defaults and Japanese validation errors', () => {
  const def = normalizeConfig(sample);
  assert.deepEqual(def.admin, { calendarStart: '06:00', calendarEnd: '24:00' });

  const custom = normalizeConfig({ ...sample, admin: { calendarStart: '08:00', calendarEnd: '22:30' } });
  assert.deepEqual(custom.admin, { calendarStart: '08:00', calendarEnd: '22:30' });

  assert.throws(() => normalizeConfig({ ...sample, admin: { calendarStart: '25:00' } }), /admin\.calendarStart は/);
  assert.throws(() => normalizeConfig({ ...sample, admin: { calendarEnd: '25:00' } }), /admin\.calendarEnd は/);
  assert.throws(() => normalizeConfig({ ...sample, admin: { calendarStart: '18:00', calendarEnd: '18:00' } }), /admin\.calendarEnd は admin\.calendarStart より後/);
  assert.throws(() => normalizeConfig({ ...sample, admin: { calendarStart: '19:00', calendarEnd: '18:00' } }), /admin\.calendarEnd は admin\.calendarStart より後/);
  assert.throws(() => normalizeConfig({ ...sample, admin: { start: '06:00' } }), /admin\.start は使えません/);
  assert.throws(() => normalizeConfig({ ...sample, admin: '06:00' }), /admin は/);
});

test('GET /api/admin/business-days: weekly holiday, nth-week holiday, special closed/open, auth required', async t => {
  const s = await start({ config: { admin: { calendarStart: '07:00', calendarEnd: '23:00' } } });
  t.after(s.close);

  // Auth required
  assert.equal((await s.call('/api/admin/business-days?from=2026-12-06&to=2026-12-20')).status, 401);
  assert.equal((await s.call('/api/admin/business-days?from=2026-12-06&to=2026-12-20', { headers: { Authorization: 'Bearer wrong' } })).status, 401);

  // Invalid range
  assert.equal((await s.call('/api/admin/business-days?from=2026-12-20&to=2026-12-06', { headers: ADMIN_HDR })).status, 400);

  // Save dynamic special days: close Tuesday 2026-12-08, open Monday 2026-12-14
  await s.call('/api/admin/special-days', { method: 'POST', headers: ADMIN_HDR, body: { date: '2026-12-08', value: { closed: true } } });
  await s.call('/api/admin/special-days', { method: 'POST', headers: ADMIN_HDR, body: { date: '2026-12-14', value: { open: '11:00', close: '16:00' } } });

  const res = await s.call('/api/admin/business-days?from=2026-12-06&to=2026-12-20', { headers: ADMIN_HDR });
  assert.equal(res.status, 200);
  const { days, admin, slotMinutes, timeZone, menus } = res.body;

  assert.deepEqual(admin, { calendarStart: '07:00', calendarEnd: '23:00' });
  assert.equal(slotMinutes, 10);
  assert.equal(timeZone, 'Asia/Tokyo');
  assert.ok(menus.some(m => m.id === 'consultation'), 'offline menus are included for staff');

  // 1st Sunday (2026-12-06) -> closedRules regular_holiday
  assert.deepEqual(days['2026-12-06'], { closed: true, open: null, close: null, reason: 'regular_holiday' });
  // Weekly Monday holiday (2026-12-07) -> regular_holiday
  assert.deepEqual(days['2026-12-07'], { closed: true, open: null, close: null, reason: 'regular_holiday' });
  // Saved special closed Tuesday (2026-12-08) -> special_closed
  assert.deepEqual(days['2026-12-08'], { closed: true, open: null, close: null, reason: 'special_closed' });
  // Normal open Wednesday (2026-12-09)
  assert.deepEqual(days['2026-12-09'], { closed: false, open: '10:30', close: '19:00', lastStart: null, reason: null });
  // 2nd Sunday (2026-12-13) -> open
  assert.deepEqual(days['2026-12-13'], { closed: false, open: '10:00', close: '18:00', lastStart: null, reason: null });
  // Saved special open Monday (2026-12-14) -> special_open
  assert.deepEqual(days['2026-12-14'], { closed: false, open: '11:00', close: '16:00', lastStart: null, reason: 'special_open' });
  // 3rd Sunday (2026-12-20) -> closedRules regular_holiday
  assert.deepEqual(days['2026-12-20'], { closed: true, open: null, close: null, reason: 'regular_holiday' });

  // Config specialDays (2026-12-31) -> special_closed
  const ye = await s.call('/api/admin/business-days?from=2026-12-30&to=2026-12-31', { headers: ADMIN_HDR });
  assert.deepEqual(ye.body.days['2026-12-31'], { closed: true, open: null, close: null, reason: 'special_closed' });
});

test('store booking warnings (conflict / closed / outside_hours / past_start) and force:true save', async t => {
  const s = await start({ nowIso: '2026-12-08T01:00:00Z' }); // 2026-12-08 10:00 JST
  t.after(s.close);

  // 1. Create a normal booking on 2026-12-09 10:30-11:30
  const first = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-st-000001', menuIds: ['cut'], date: '2026-12-09', time: '10:30', customer: { name: '先客', phone: '09011110001' } }
  });
  assert.equal(first.status, 200);
  const firstId = first.body.reservation.id;

  // 2. Overlapping time -> needs_store_confirmation with conflict warning containing firstId
  const overlap = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-st-000002', menuIds: ['cut'], date: '2026-12-09', time: '11:00', customer: { name: '重なり客', phone: '09011110002' } }
  });
  assert.equal(overlap.status, 409);
  assert.equal(overlap.body.code, 'needs_store_confirmation');
  const conflictW = overlap.body.evaluation.warnings.find(w => w.code === 'conflict');
  assert.ok(conflictW, 'conflict warning present');
  assert.deepEqual(conflictW.reservationIds, [firstId]);

  // Force save with a new requestId succeeds
  const overlapOk = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-st-000003', menuIds: ['cut'], date: '2026-12-09', time: '11:00', customer: { name: '重なり客', phone: '09011110002' }, force: true }
  });
  assert.equal(overlapOk.status, 200);

  // 3. Closed day (Monday 2026-12-14)
  const closed = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-st-000004', menuIds: ['cut'], date: '2026-12-14', time: '11:00', customer: { name: '休日客', phone: '09011110003' } }
  });
  assert.equal(closed.status, 409);
  assert.equal(closed.body.code, 'needs_store_confirmation');
  assert.ok(closed.body.evaluation.warnings.some(w => w.code === 'closed'));
  const closedOk = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-st-000005', menuIds: ['cut'], date: '2026-12-14', time: '11:00', customer: { name: '休日客', phone: '09011110003' }, force: true }
  });
  assert.equal(closedOk.status, 200);

  // 4. Outside business hours (Wednesday 2026-12-09 08:00, open is 10:30)
  const outside = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-st-000006', menuIds: ['cut'], date: '2026-12-09', time: '08:00', customer: { name: '早朝客', phone: '09011110004' } }
  });
  assert.equal(outside.status, 409);
  assert.equal(outside.body.code, 'needs_store_confirmation');
  assert.ok(outside.body.evaluation.warnings.some(w => w.code === 'outside_hours'));
  const outsideOk = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-st-000007', menuIds: ['cut'], date: '2026-12-09', time: '08:00', customer: { name: '早朝客', phone: '09011110004' }, force: true }
  });
  assert.equal(outsideOk.status, 200);

  // 5. Past start (2026-12-02 11:00 when now is 2026-12-08 10:00 JST)
  const past = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-st-000008', menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name: '過去客', phone: '09011110005' } }
  });
  assert.equal(past.status, 409);
  assert.equal(past.body.code, 'needs_store_confirmation');
  assert.ok(past.body.evaluation.warnings.some(w => w.code === 'past_start'));
  const pastOk = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-st-000009', menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name: '過去客', phone: '09011110005' }, force: true }
  });
  assert.equal(pastOk.status, 200);

  // Store-created bookings must not send any customer or owner mail
  assert.equal(s.mail.sent.length, 0);
});

test('personal block create, move (create new then delete old), and delete change customer availability', async t => {
  const s = await start({ nowIso: '2026-12-08T00:00:00Z' });
  t.after(s.close);

  const avail = async () => (await s.call('/api/availability?menuIds=cut&startDate=2026-12-09&days=1')).body['2026-12-09'].availableStartTimes;

  assert.ok((await avail()).includes('13:00'), '13:00 starts available');
  assert.ok((await avail()).includes('15:00'), '15:00 starts available');

  // Create personal block 13:00-14:00
  const blk1 = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-blk-000001', kind: 'block', date: '2026-12-09', time: '13:00', endTime: '14:00', title: '買い出し' }
  });
  assert.equal(blk1.status, 200);
  assert.equal((await avail()).includes('13:00'), false, '13:00 blocked by personal block');
  assert.equal((await avail()).includes('12:30'), false, '60-min cut at 12:30 overlaps 13:00 block');

  // Move block: create new 15:00-16:00 first, then cancel old 13:00-14:00
  const blk2 = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-blk-000002', kind: 'block', date: '2026-12-09', time: '15:00', endTime: '16:00', title: '買い出し' }
  });
  assert.equal(blk2.status, 200);
  const del1 = await s.call(`/api/admin/reservations/${blk1.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-blk-000003', expectedRevision: blk1.body.reservation.revision }
  });
  assert.equal(del1.status, 200);

  assert.equal((await avail()).includes('13:00'), true, '13:00 freed after moving block');
  assert.equal((await avail()).includes('15:00'), false, '15:00 occupied by moved block');

  // Delete moved block
  const del2 = await s.call(`/api/admin/reservations/${blk2.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'cal-blk-000004', expectedRevision: blk2.body.reservation.revision }
  });
  assert.equal(del2.status, 200);
  assert.equal((await avail()).includes('15:00'), true, '15:00 freed after deleting block');
});

test('admin.html uses no innerHTML / confirm / alert / external CDN, and its script parses cleanly', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'examples', 'line-booking', 'public', 'admin.html'), 'utf8');
  assert.doesNotMatch(html, /\binnerHTML\b/, 'admin.html must never use innerHTML');
  assert.doesNotMatch(html, /\bouterHTML\b/, 'admin.html must never use outerHTML');
  assert.doesNotMatch(html, /\binsertAdjacentHTML\b/, 'admin.html must never use insertAdjacentHTML');
  assert.doesNotMatch(html, /\bdocument\.write\b/, 'admin.html must never use document.write');
  assert.doesNotMatch(html, /\b(window\.)?(confirm|alert)\s*\(/, 'admin.html must use in-page panels instead of confirm/alert');
  assert.doesNotMatch(html, /https?:\/\//, 'admin.html must not load external CDNs or hardcode URLs');

  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'inline script exists');
  assert.doesNotThrow(() => new vm.Script(m[1]), 'admin.html script must parse cleanly');
});
