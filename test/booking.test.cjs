'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBookingService, createMemoryStore } = require('../src/index.cjs');
const sample = require('../examples/sample-salon/config.json');

const SECRET = 'test-secret-test-secret-test-secret-0123';
const STAFF = { kind: 'store', staffId: 'staff-1' };
const CUSTOMER = { kind: 'customer' };
const guest = { name: '山田 花子', phone: '090-1234-5678' };
let seq = 0;
const rid = () => 'req-' + String(++seq).padStart(6, '0');

function setup({ config = sample, at = '2026-11-30T00:00:00Z', storeHooks, hooks } = {}) {
  let instant = new Date(at);
  const store = createMemoryStore({ hooks: storeHooks });
  const events = [];
  const svc = createBookingService({ config, store, now: () => instant, cancelSecret: SECRET,
    hooks: hooks || { onCommitted: e => events.push(e.type) } });
  return { svc, store, events, setNow: iso => { instant = new Date(iso); } };
}

test('create, then the same slot is gone', async () => {
  const { svc, events } = setup();
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '11:00', customer: guest }, CUSTOMER);
  assert.equal(a.ok, true);
  assert.equal(a.reservation.status, 'confirmed');
  assert.equal(a.reservation.customer, undefined, 'customer view hides personal data');
  assert.ok(a.cancelToken);
  const b = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '11:30', customer: guest }, CUSTOMER);
  assert.equal(b.ok, false);
  assert.equal(b.evaluation.reasons[0].code, 'conflict');
  const days = await svc.availability({ menuIds: ['cut'], startDate: '2026-12-01', days: 1 }, CUSTOMER);
  assert.ok(!days['2026-12-01'].scheduling.availableStartTimes.includes('11:00'));
  assert.deepEqual(events, ['created']);
});

test('resending the same request books once and returns the same token', async () => {
  const { svc, store } = setup();
  const req = { requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '13:00', customer: guest };
  const a = await svc.create(req, CUSTOMER);
  const b = await svc.create(req, CUSTOMER);
  assert.equal(b.replayed, true);
  assert.equal(b.reservation.id, a.reservation.id);
  assert.equal(b.cancelToken, a.cancelToken);
  assert.equal((await store.list('reservations/')).length, 1);
  await assert.rejects(svc.create({ ...req, time: '14:00' }, CUSTOMER), /request_id_reused/);
});

test('two customers racing for one slot: exactly one wins', async () => {
  // Interleave: both transactions read before either commits.
  let gate, waiting = 0;
  const both = new Promise(r => { gate = r; });
  const { svc, store } = setup({ storeHooks: { beforeCommit: async ({ attempt }) => { if (attempt === 1 && ++waiting === 2) gate(); if (attempt === 1) await both; } } });
  const [a, b] = await Promise.all([
    svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: guest }, CUSTOMER),
    svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:30', customer: { name: '佐藤', phone: '08011112222' } }, CUSTOMER)
  ]);
  assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
  assert.ok(store.stats.aborts >= 1);
  assert.equal((await store.list('reservations/')).length, 1);
});

test('customer cancel needs the token and frees the slot', async () => {
  const { svc, events } = setup();
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '11:00', customer: guest }, CUSTOMER);
  await assert.rejects(svc.cancel({ requestId: rid(), reservationId: a.reservation.id, cancelToken: 'wrong' }, CUSTOMER), /forbidden/);
  const c = await svc.cancel({ requestId: rid(), reservationId: a.reservation.id, cancelToken: a.cancelToken }, CUSTOMER);
  assert.equal(c.reservation.status, 'cancelled');
  const again = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '11:00', customer: guest }, CUSTOMER);
  assert.equal(again.ok, true);
  assert.deepEqual(events, ['created', 'cancelled', 'created']);
});

test('customer cancel deadline (24h in the sample config)', async () => {
  const { svc, setNow } = setup();
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '11:00', customer: guest }, CUSTOMER);
  setNow('2026-12-02T03:00:00Z'); // 12:00 JST the day before: 23h before
  const c = await svc.cancel({ requestId: rid(), reservationId: a.reservation.id, cancelToken: a.cancelToken }, CUSTOMER);
  assert.equal(c.code, 'cancel_deadline_passed');
});

test('store reschedule checks the revision and moves the occupancy', async () => {
  const { svc } = setup();
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-04', time: '11:00', customer: guest }, STAFF);
  assert.equal(a.reservation.customer.name, '山田 花子');
  const stale = await svc.reschedule({ requestId: rid(), reservationId: a.reservation.id, expectedRevision: 0, date: '2026-12-04', time: '15:00' }, STAFF);
  assert.equal(stale.code, 'revision_conflict');
  const moved = await svc.reschedule({ requestId: rid(), reservationId: a.reservation.id, expectedRevision: 1, date: '2026-12-05', time: '15:00' }, STAFF);
  assert.equal(moved.reservation.revision, 2);
  const d = await svc.availability({ menuIds: ['cut'], startDate: '2026-12-04', days: 2 }, CUSTOMER);
  assert.ok(d['2026-12-04'].scheduling.availableStartTimes.includes('11:00'));
  assert.ok(!d['2026-12-05'].scheduling.availableStartTimes.includes('15:00'));
  await assert.rejects(svc.reschedule({ requestId: rid(), reservationId: a.reservation.id, expectedRevision: 2, date: '2026-12-05', time: '16:00' }, CUSTOMER), /unauthorized/);
});

test('store blocks and forced bookings', async () => {
  const { svc } = setup();
  await svc.create({ requestId: rid(), kind: 'block', date: '2026-12-04', time: '13:00', endTime: '14:00', title: '休憩' }, STAFF);
  const c = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-04', time: '13:00', customer: guest }, CUSTOMER);
  assert.equal(c.evaluation.reasons[0].code, 'conflict');
  const s = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-04', time: '13:00', customer: guest }, STAFF);
  assert.equal(s.code, 'needs_store_confirmation');
  const f = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-04', time: '13:00', customer: guest, force: true }, STAFF);
  assert.equal(f.ok, true);
  assert.equal(f.reservation.warnings[0].code, 'conflict');
});

test('approval flow: pending occupies, approve / reject / auto-confirm', async () => {
  const config = { ...sample, booking: { ...sample.booking, approval: { enabled: true, autoConfirmMinutesBefore: 60 } } };
  const { svc, events, setNow } = setup({ config });
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-08', time: '11:00', customer: guest }, CUSTOMER);
  assert.equal(a.reservation.status, 'pending');
  assert.deepEqual(a.reservation.approvalDeadline, { date: '2026-12-08', time: '10:00' });
  const b = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-08', time: '11:00', customer: guest }, CUSTOMER);
  assert.equal(b.ok, false, 'a pending booking occupies its slot');
  const r = await svc.reject({ requestId: rid(), reservationId: a.reservation.id, expectedRevision: 1 }, STAFF);
  assert.equal(r.reservation.status, 'rejected');
  const c = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-08', time: '11:00', customer: guest }, CUSTOMER);
  assert.equal(c.ok, true);
  setNow('2026-12-08T00:30:00Z'); // 09:30 JST: not yet
  assert.deepEqual(await svc.autoConfirmDue(), []);
  setNow('2026-12-08T01:00:00Z'); // 10:00 JST
  assert.deepEqual(await svc.autoConfirmDue(), [c.reservation.id]);
  assert.equal((await svc.getReservation(c.reservation.id, STAFF)).status, 'confirmed');
  assert.deepEqual(events, ['created', 'rejected', 'created', 'auto_confirmed']);
});

test('special days set by the store close the day for customers', async () => {
  const { svc } = setup();
  await svc.setSpecialDay({ date: '2026-12-09', value: { closed: true } }, STAFF);
  const d = await svc.availability({ menuIds: ['cut'], startDate: '2026-12-09', days: 1 }, CUSTOMER);
  assert.equal(d['2026-12-09'].state, 'unavailable');
  await svc.setSpecialDay({ date: '2026-12-07', value: { open: '12:00', close: '16:00' } }, STAFF); // a Monday
  const m = await svc.availability({ menuIds: ['cut'], startDate: '2026-12-07', days: 1 }, CUSTOMER);
  assert.equal(m['2026-12-07'].scheduling.availableStartTimes[0], '12:00');
});

test('customer input is validated', async () => {
  const { svc } = setup();
  const base = { menuIds: ['cut'], date: '2026-12-01', time: '15:00' };
  await assert.rejects(svc.create({ ...base, requestId: rid(), customer: { name: 'https://spam.example', phone: '09012345678' } }, CUSTOMER), /invalid_customer_name/);
  await assert.rejects(svc.create({ ...base, requestId: rid(), customer: { name: 'A'.repeat(41), phone: '09012345678' } }, CUSTOMER), /invalid_customer_name/);
  await assert.rejects(svc.create({ ...base, requestId: rid(), customer: { name: '田中', phone: '12345' } }, CUSTOMER), /invalid_customer_phone/);
  await assert.rejects(svc.create({ ...base, requestId: 'x', customer: guest }, CUSTOMER), /invalid_request_id/);
});

test('a failing hook never undoes a committed booking', async () => {
  const errors = [];
  const { svc } = setup({ hooks: { onCommitted: () => { throw new Error('LINE down'); }, onHookError: e => errors.push(e.message) } });
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '11:00', customer: guest }, CUSTOMER);
  assert.equal(a.ok, true);
  assert.deepEqual(errors, ['LINE down']);
});
