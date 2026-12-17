'use strict';
// The scheduled work reads only the days around now (through days docs), not every reservation ever made,
// and the karte retention (karte.deleteAfterYears) deletes customers whose last booking is too old.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBookingService, createMemoryStore, normalizeConfig } = require('../src/index.cjs');
const sample = require('../examples/sample-salon/config.json');

const STAFF = { kind: 'store', staffId: 'owner-1' };
let rq = 0; const rid = () => 'req-range-' + (++rq);

function countingStore() {
  const store = createMemoryStore();
  const listed = [];
  const list = store.list;
  store.list = async prefix => { listed.push(prefix); return list.call(store, prefix); };
  return { store, listed };
}

test('scheduled reads: reminders and auto-confirm never list every reservation', async () => {
  const cfg = { ...sample, features: { ...sample.features, karte: true }, booking: { ...sample.booking, approval: { enabled: true, autoConfirmMinutesBefore: 60 } },
    notify: { owner: 'none', customer: { line: false, email: false }, reminder: { enabled: true, daysBefore: 1, time: '19:00', sameDayTime: '08:00' } } };
  const { store, listed } = countingStore();
  let now = new Date('2026-11-30T03:00:00.000Z');
  const svc = createBookingService({ config: cfg, store, now: () => now, cancelSecret: 'r'.repeat(40) });
  const a = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name: '範囲 花子', phone: '09012120001' } }, { kind: 'customer' });
  const b = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-05', time: '11:00', customer: { name: '範囲 太郎', phone: '09012120002' } }, { kind: 'customer' });
  assert.equal(a.reservation.status, 'pending');
  await svc.approve({ requestId: rid(), reservationId: a.reservation.id, expectedRevision: a.reservation.revision }, STAFF);

  listed.length = 0;
  now = new Date('2026-12-01T10:00:00.000Z'); // 12/01 19:00 JST: a (12/02) is due, b (12/05) is not
  assert.deepEqual(await svc.listDueReminders(), [a.reservation.id]);
  // b's approval deadline is 12/05 10:00; at 12/05 09:30 JST it is still pending, at 10:00 it is confirmed
  now = new Date('2026-12-05T00:30:00.000Z');
  assert.deepEqual(await svc.autoConfirmDue(), []);
  now = new Date('2026-12-05T01:00:00.000Z');
  assert.deepEqual(await svc.autoConfirmDue(), [b.reservation.id]);
  assert.deepEqual(listed.filter(p => p === 'reservations/' || p === 'customers/'), []);
});

test('karte retention: deletes customers whose last booking is older than deleteAfterYears, once a day', async () => {
  const cfg = { ...sample, features: { ...sample.features, karte: true }, booking: { ...sample.booking, approval: { enabled: false } }, karte: { deleteAfterYears: 2 } };
  assert.equal(normalizeConfig(cfg).karte.deleteAfterYears, 2);
  assert.throws(() => normalizeConfig({ ...cfg, karte: { deleteAfterYears: 0 } }), /karte\.deleteAfterYears/);
  const store = createMemoryStore();
  let now = new Date('2024-03-01T03:00:00.000Z');
  const svc = createBookingService({ config: cfg, store, now: () => now, cancelSecret: 'k'.repeat(40) });
  const old = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2024-03-05', time: '11:00', customer: { name: '古い 花子', phone: '09034340001' } }, { kind: 'customer' });
  now = new Date('2025-06-01T03:00:00.000Z');
  const recent = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2025-06-03', time: '11:00', customer: { name: '新しい 太郎', phone: '09034340002' } }, { kind: 'customer' });
  const oldCid = (await svc.getReservation(old.reservation.id, STAFF)).customerId;
  const recentCid = (await svc.getReservation(recent.reservation.id, STAFF)).customerId;
  // A customer saved before lastBookedOn existed is handled too
  const raw = (await store.get('customers/' + oldCid)).data; delete raw.lastBookedOn;
  await store.runTransaction(async tx => { tx.set('customers/' + oldCid, raw); });

  now = new Date('2026-03-04T03:00:00.000Z'); // 2 years minus a day after 2024-03-05: nothing yet
  assert.deepEqual((await svc.purgeExpiredCustomers()).deleted, []);
  assert.equal((await svc.purgeExpiredCustomers()).ran, false, 'once a day');
  now = new Date('2026-03-06T03:00:00.000Z');
  const out = await svc.purgeExpiredCustomers();
  assert.deepEqual(out.deleted, [oldCid]);
  assert.equal(await svc.getCustomer(oldCid, STAFF), null);
  assert.notEqual(await svc.getCustomer(recentCid, STAFF), null);
});

test('karte retention: off without deleteAfterYears or without the karte', async () => {
  const svc = createBookingService({ config: { ...sample, features: { ...sample.features, karte: true } }, store: createMemoryStore(), now: () => new Date('2026-03-06T03:00:00.000Z'), cancelSecret: 'k'.repeat(40) });
  assert.equal((await svc.purgeExpiredCustomers()).ran, false);
});
