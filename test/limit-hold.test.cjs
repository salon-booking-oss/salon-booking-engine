'use strict';
// A customer booking over the daily limit is held for the owner's approval instead of being refused.
// It never confirms by itself, the owner can approve or reject it, the customer can withdraw it,
// and the owner notice says why it waits.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createBookingService, createMemoryStore } = require('../src/index.cjs');
const { ownerNoticeFor } = require('../examples/line-booking/line.cjs');
const sample = require('../examples/sample-salon/config.json');

const CUSTOMER = { kind: 'customer' };
const STAFF = { kind: 'store', staffId: 'owner' };
const rid = () => 'hold-' + crypto.randomBytes(8).toString('hex');

function makeService({ approval, nowRef = { iso: '2026-12-01T00:00:00Z' } } = {}) {
  const store = createMemoryStore();
  const events = [];
  const cfg = { ...sample, booking: { ...sample.booking, dailyLimits: { perPhone: 1, perEmail: 3, total: 30 }, ...(approval ? { approval } : {}) } };
  const svc = createBookingService({
    config: cfg, store, cancelSecret: 's'.repeat(40), now: () => new Date(nowRef.iso),
    hooks: { onCommitted: e => events.push(e) }
  });
  return { svc, store, nowRef, events };
}
const book = (svc, date, time, phone = '09012340000') =>
  svc.create({ requestId: rid(), menuIds: ['cut'], date, time, customer: { name: '山田', phone } }, CUSTOMER);

test('held booking: pending with no deadline, never auto-confirmed, owner can approve it', async () => {
  const { svc, store, nowRef } = makeService();
  assert.equal((await book(svc, '2026-12-03', '10:30')).reservation.status, 'confirmed');
  const held = await book(svc, '2026-12-03', '12:00');
  assert.equal(held.ok, true);
  assert.equal(held.reservation.status, 'pending');
  assert.equal(held.reservation.approvalDeadline, null);

  // The held booking still occupies its slot
  const clash = await book(svc, '2026-12-03', '12:00', '09099990000');
  assert.equal(clash.ok, false);

  // Even right before the start, it does not confirm by itself
  nowRef.iso = '2026-12-03T02:50:00Z'; // 11:50 JST
  assert.deepEqual(await svc.autoConfirmDue(), []);
  assert.equal(store.dump()['reservations/' + held.reservation.id].status, 'pending');

  const ok = await svc.approve({ requestId: rid(), reservationId: held.reservation.id, expectedRevision: 1 }, STAFF);
  assert.equal(ok.ok, true);
  assert.equal(ok.reservation.status, 'confirmed');
});

test('held booking: owner can reject it, and the customer can withdraw one with the cancel link', async () => {
  const { svc } = makeService({ approval: { enabled: false } });
  await book(svc, '2026-12-03', '10:30');
  const a = await book(svc, '2026-12-03', '12:00');
  const rej = await svc.reject({ requestId: rid(), reservationId: a.reservation.id, expectedRevision: 1 }, STAFF);
  assert.equal(rej.reservation.status, 'rejected');

  // Rejecting does not refund the count: the 3rd from the same phone is twice the limit and refused
  const third = await book(svc, '2026-12-03', '13:30');
  assert.deepEqual(third, { ok: false, code: 'daily_limit_reached', limit: 'phone' });

  const { svc: svc2 } = makeService();
  await book(svc2, '2026-12-03', '10:30');
  const b = await book(svc2, '2026-12-03', '12:00');
  const w = await svc2.cancel({ requestId: rid(), reservationId: b.reservation.id, cancelToken: b.cancelToken }, CUSTOMER);
  assert.equal(w.ok, true);
  assert.equal(w.withdrawn, true);
});

test('held booking with the approval setting ON still has no auto-confirm deadline', async () => {
  const { svc } = makeService({ approval: { enabled: true, autoConfirmMinutesBefore: 60 } });
  const first = await book(svc, '2026-12-05', '10:30');
  assert.equal(first.reservation.status, 'pending');
  assert.notEqual(first.reservation.approvalDeadline, null, 'a normal approval booking keeps its deadline');
  const held = await book(svc, '2026-12-05', '12:00');
  assert.equal(held.reservation.status, 'pending');
  assert.equal(held.reservation.approvalDeadline, null);
});

test('owner notice says the booking waits because it went over the daily limit', async () => {
  const { svc, events } = makeService();
  await book(svc, '2026-12-03', '10:30');
  await book(svc, '2026-12-03', '12:00');
  const [normal, held] = events.filter(e => e.type === 'created');
  assert.doesNotMatch(ownerNoticeFor(normal).text, /受付上限/);
  const n = ownerNoticeFor(held);
  assert.match(n.subject, /承認待ち/);
  assert.match(n.text, /1日の受付上限を超えたため、承認待ちにしています/);
});
