'use strict';
// booking.customerCancelMinutesBefore: 'previous_day' = customers can cancel until the end of the day before.
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeConfig, createBookingService, createMemoryStore } = require('../src/index.cjs');
const { formatCancelDeadline } = require('../examples/line-booking/customer-notify.cjs');
const T = require('../src/time.cjs');
const sample = require('../examples/sample-salon/config.json');

const cfg = { ...sample, booking: { ...sample.booking, customerCancelMinutesBefore: 'previous_day', approval: { enabled: false } } };
let rq = 0; const rid = () => 'req-prev-' + (++rq);

test('previous_day: the config accepts it, other strings are refused', () => {
  assert.equal(normalizeConfig(cfg).booking.customerCancelMinutesBefore, 'previous_day');
  assert.throws(() => normalizeConfig({ ...sample, booking: { ...sample.booking, customerCancelMinutesBefore: 'tomorrow' } }));
  assert.equal(formatCancelDeadline('previous_day'), 'ご予約の前日までキャンセル可能です（当日はキャンセルできません）。');
});

test('previous_day: until 23:59 the day before; not from 00:00 on the day', () => {
  const s = { date: '2026-12-02', time: '18:00' };
  assert.equal(T.cancelTooLate('previous_day', s, { date: '2026-12-01', time: '23:59' }), false);
  assert.equal(T.cancelTooLate('previous_day', s, { date: '2026-12-02', time: '00:00' }), true);
  assert.equal(T.cancelTooLate(60, s, { date: '2026-12-02', time: '16:59' }), false);
  assert.equal(T.cancelTooLate(60, s, { date: '2026-12-02', time: '17:01' }), true);
});

test('previous_day: the cancel link works the day before and is refused on the day', async () => {
  let now = new Date('2026-11-30T03:00:00.000Z');
  const svc = createBookingService({ config: cfg, store: createMemoryStore(), now: () => now, cancelSecret: 'p'.repeat(40) });
  const book = async time => svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time, customer: { name: '前日 花子', phone: '0903333' + String(1000 + rq) } }, { kind: 'customer' });
  const a = await book('11:00'); const b = await book('14:00');
  assert.equal(a.ok, true, JSON.stringify(a).slice(0, 200)); assert.equal(b.ok, true, JSON.stringify(b).slice(0, 200));
  now = new Date('2026-12-01T14:59:00.000Z'); // 23:59 the day before (Asia/Tokyo)
  const ok = await svc.cancel({ requestId: rid(), reservationId: a.reservation.id, cancelToken: a.cancelToken }, { kind: 'customer' });
  assert.equal(ok.ok, true);
  now = new Date('2026-12-01T15:00:00.000Z'); // 00:00 on the day
  const late = await svc.cancel({ requestId: rid(), reservationId: b.reservation.id, cancelToken: b.cancelToken }, { kind: 'customer' });
  assert.equal(late.ok, false);
  assert.equal(late.code, 'cancel_deadline_passed');
});
