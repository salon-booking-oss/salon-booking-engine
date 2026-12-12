'use strict';
// A resent cancel request (same requestId) must still prove it may touch the reservation:
// the stored result is only replayed to a caller with the right cancel token or LINE user.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBookingService, createMemoryStore } = require('../src/index.cjs');
const sample = require('../examples/sample-salon/config.json');

const SECRET = 'test-secret-test-secret-test-secret-0123';
const CUSTOMER = { kind: 'customer' };
const guest = { name: '山田 花子', phone: '090-0000-0000' };
let seq = 0;
const rid = () => 'replay-' + String(++seq).padStart(6, '0');

function setup() {
  const store = createMemoryStore();
  const svc = createBookingService({ config: sample, store, now: () => new Date('2026-11-30T00:00:00Z'), cancelSecret: SECRET });
  return { svc, store };
}

test('cancel replay: the owner of the cancel token gets the same result again', async () => {
  const { svc } = setup();
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '11:00', customer: guest }, CUSTOMER);
  const req = { requestId: rid(), reservationId: a.reservation.id, cancelToken: a.cancelToken };
  const first = await svc.cancel(req, CUSTOMER);
  assert.equal(first.ok, true);
  const again = await svc.cancel(req, CUSTOMER);
  assert.equal(again.ok, true);
  assert.equal(again.replayed, true);
});

test('cancel replay: a wrong or missing cancel token is refused, not answered from the stored result', async () => {
  const { svc } = setup();
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '11:00', customer: guest }, CUSTOMER);
  const requestId = rid();
  await svc.cancel({ requestId, reservationId: a.reservation.id, cancelToken: a.cancelToken }, CUSTOMER);
  await assert.rejects(svc.cancel({ requestId, reservationId: a.reservation.id, cancelToken: 'wrong' }, CUSTOMER), /forbidden/);
  await assert.rejects(svc.cancel({ requestId, reservationId: a.reservation.id }, CUSTOMER), /forbidden/);
});

test('cancel replay: another LINE user is refused', async () => {
  const { svc } = setup();
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '11:00',
    customer: { ...guest, lineUserId: 'Uowner000000000000000000000000000' } }, CUSTOMER);
  const requestId = rid();
  const first = await svc.cancel({ requestId, reservationId: a.reservation.id, lineUserId: 'Uowner000000000000000000000000000' }, CUSTOMER);
  assert.equal(first.ok, true);
  await assert.rejects(svc.cancel({ requestId, reservationId: a.reservation.id, lineUserId: 'Uother000000000000000000000000000' }, CUSTOMER), /forbidden/);
  const again = await svc.cancel({ requestId, reservationId: a.reservation.id, lineUserId: 'Uowner000000000000000000000000000' }, CUSTOMER);
  assert.equal(again.replayed, true);
});
