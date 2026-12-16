'use strict';
// notify.reminder.sameDayTime: a second reminder on the day, only for customers whose カルテ has sameDayReminder.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBookingService, createMemoryStore } = require('../src/index.cjs');
const { customerNoticeFor } = require('../examples/line-booking/customer-notify.cjs');
const sample = require('../examples/sample-salon/config.json');

const cfg = {
  ...sample,
  features: { ...sample.features, karte: true },
  booking: { ...sample.booking, approval: { enabled: false } },
  notify: { ...(sample.notify || {}), reminder: { enabled: true, daysBefore: 1, time: '19:00', sameDayTime: '08:00' } }
};
const STAFF = { kind: 'store', staffId: 'owner-1' };
let rq = 0; const rid = () => 'req-same-' + (++rq);

test('same-day reminder: only flagged customers, at sameDayTime on the day, separate from the day-before one', async () => {
  let now = new Date('2026-11-30T03:00:00.000Z');
  const svc = createBookingService({ config: cfg, store: createMemoryStore(), now: () => now, cancelSecret: 's'.repeat(40) });
  const book = (time, name, phone) => svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time, customer: { name, phone } }, { kind: 'customer' });
  const a = await book('11:00', '忘れ 花子', '09011112222');
  const b = await book('14:00', '覚え 太郎', '09033334444');
  assert.equal(a.ok, true); assert.equal(b.ok, true);
  const cid = (await svc.getReservation(a.reservation.id, STAFF)).customerId;
  const cust = await svc.getCustomer(cid, STAFF);
  assert.equal(cust.sameDayReminder, false);
  const set = await svc.setCustomerProfileNote({ customerId: cid, sameDayReminder: true, expectedRevision: cust.revision }, STAFF);
  assert.equal(set.ok, true); assert.equal(set.sameDayReminder, true);
  assert.equal((await svc.getCustomer(cid, STAFF)).sameDayReminder, true);

  // The day before at 19:00 (JST): both get the usual reminder, no same-day one yet.
  now = new Date('2026-12-01T10:00:00.000Z');
  assert.equal((await svc.listDueReminders()).length, 2);
  assert.deepEqual(await svc.listDueReminders({ kind: 'sameDay' }), []);
  for (const id of await svc.listDueReminders()) {
    const r = await svc.claimReminder(id);
    await svc.recordReminderResult(r.id, { forKey: r.reminder.for, sent: true });
  }
  // On the day before 08:00: nothing. At 08:00: only the flagged customer.
  now = new Date('2026-12-01T22:59:00.000Z');
  assert.deepEqual(await svc.listDueReminders({ kind: 'sameDay' }), []);
  now = new Date('2026-12-01T23:00:00.000Z');
  assert.deepEqual(await svc.listDueReminders({ kind: 'sameDay' }), [a.reservation.id]);
  const r = await svc.claimReminder(a.reservation.id, { kind: 'sameDay' });
  assert.equal(r.sameDayReminder.for, '2026-12-02 11:00');
  assert.equal(r.reminder.sentAt !== undefined, true);
  await svc.recordReminderResult(r.id, { forKey: r.sameDayReminder.for, sent: true, kind: 'sameDay' });
  assert.deepEqual(await svc.listDueReminders({ kind: 'sameDay' }), []);
  assert.deepEqual(await svc.listDueReminders(), []);

  const notice = customerNoticeFor({ type: 'reminder', reservation: r, sameDay: true }, cfg);
  assert.match(notice.subject, /本日のご予約/);
});

test('same-day reminder: off when sameDayTime is not set or the usual reminder is already on the day', async () => {
  for (const reminder of [{ enabled: true, daysBefore: 1, time: '19:00' }, { enabled: true, daysBefore: 0, time: '08:00', sameDayTime: '09:00' }]) {
    const svc = createBookingService({ config: { ...cfg, notify: { ...cfg.notify, reminder } }, store: createMemoryStore(), now: () => new Date('2026-12-02T01:00:00.000Z'), cancelSecret: 's'.repeat(40) });
    assert.deepEqual(await svc.listDueReminders({ kind: 'sameDay' }), []);
  }
});
