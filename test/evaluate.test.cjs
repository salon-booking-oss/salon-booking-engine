'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeConfig, createEvaluator, dayHours } = require('../src/index.cjs');
const sample = require('../examples/sample-salon/config.json');

const config = normalizeConfig(sample);
const ev = createEvaluator(config);
const NOW = { date: '2026-11-30', time: '09:00' }; // Monday
const snap = (occupancy = [], extra = {}) => ({ now: NOW, occupancy, ...extra });

test('business hours: weekly, nth-week holiday and special days', () => {
  assert.equal(dayHours(config, '2026-11-30').closed, true);          // Mon
  assert.deepEqual(dayHours(config, '2026-12-01'), { closed: false, open: '10:30', close: '19:00', lastStart: null, reason: null }); // Tue
  assert.equal(dayHours(config, '2026-12-06').closed, true);          // 1st Sun
  assert.equal(dayHours(config, '2026-12-13').closed, false);         // 2nd Sun
  assert.equal(dayHours(config, '2026-12-20').closed, true);          // 3rd Sun
  assert.equal(dayHours(config, '2026-12-31').reason, 'special_closed');
  assert.equal(dayHours(config, '2026-11-30', { '2026-11-30': { closed: false, open: '12:00', close: '15:00' } }).open, '12:00');
});

test('containment and normalization merge cut + shave', () => {
  const r = ev.evaluate({ menuIds: ['cut', 'shave'], date: '2026-12-01' }, snap());
  assert.deepEqual(r.effectiveMenuIds, ['cut_shave']);
  assert.equal(r.pricing.total.minYen, 5000);
  assert.equal(r.durationMinutes, 90);
  const r2 = ev.evaluate({ menuIds: ['cut_shave', 'cut'], date: '2026-12-01' }, snap());
  assert.deepEqual(r2.effectiveMenuIds, ['cut_shave']);
});

test('exclusions reject, offline menus are store only', () => {
  const r = ev.evaluate({ menuIds: ['cut', 'kids_cut'], date: '2026-12-01' }, snap());
  assert.equal(r.state, 'rejected');
  assert.equal(r.reasons[0].code, 'excluded_combination');
  assert.equal(ev.evaluate({ menuIds: ['consultation'], date: '2026-12-01' }, snap()).reasons[0].code, 'menu_not_bookable_online');
  assert.equal(ev.evaluate({ menuIds: ['consultation'], date: '2026-12-01' }, snap(), 'store').state, 'ready_for_time_selection');
});

test('variants: missing variant asks, price range and pair discount', () => {
  assert.deepEqual(ev.evaluate({ menuIds: ['cut', 'color'], date: '2026-12-01' }, snap()).missingInformation, ['variants.color']);
  const r = ev.evaluate({ menuIds: ['cut', 'color'], variants: { color: 'long' }, date: '2026-12-01' }, snap());
  assert.deepEqual(r.pricing.subtotal, { minYen: 12000, maxYen: 14000 });
  assert.equal(r.pricing.discount.amountYen, 1000);
  assert.deepEqual(r.pricing.total, { minYen: 11000, maxYen: 13000 });
  assert.equal(r.pricing.certainty, 'estimate');
  assert.equal(r.durationMinutes, 130); // combinationDurations beats 60+120
  const spa = ev.evaluate({ menuIds: ['cut', 'color', 'head_spa'], variants: { color: 'short' }, date: '2026-12-01' }, snap());
  assert.equal(spa.pricing.discount.amountYen, 1000, 'largest pair applies once');
  assert.equal(spa.durationMinutes, 160);
  assert.equal(ev.evaluate({ menuIds: ['cut', 'color'], variants: { color: 'short' }, date: '2026-12-01' }, snap([], { discountDisabled: true })).pricing.discount.amountYen, 0);
});

test('customer start times: grid, closing, overlap and gap fill', () => {
  const free = ev.evaluate({ menuIds: ['cut'], date: '2026-12-01' }, snap());
  assert.equal(free.scheduling.availableStartTimes[0], '10:30');
  assert.equal(free.scheduling.availableStartTimes.at(-1), '18:00');
  const busy = ev.evaluate({ menuIds: ['cut'], date: '2026-12-01' },
    snap([{ id: 'a', startDate: '2026-12-01', startTime: '11:00', endDate: '2026-12-01', endTime: '12:40' }]));
  const t = busy.scheduling.availableStartTimes;
  assert.ok(!t.includes('10:30') && !t.includes('12:00'));
  assert.ok(t.includes('12:40'), 'gap-fill start after an off-grid end');
  assert.ok(t.includes('13:00'));
  assert.equal(ev.evaluate({ menuIds: ['cut'], date: '2026-12-01', time: '12:40' },
    snap([{ id: 'a', startDate: '2026-12-01', startTime: '11:00', endDate: '2026-12-01', endTime: '12:40' }])).state, 'allowed');
  assert.equal(ev.evaluate({ menuIds: ['cut'], date: '2026-12-01', time: '12:50' }, snap()).reasons[0].code, 'invalid_start_time');
});

test('customer rejections: closed, past, lead time, too far, conflict', () => {
  const code = (date, time, s = snap()) => ev.evaluate({ menuIds: ['cut'], date, time }, s).reasons[0]?.code;
  assert.equal(code('2026-11-30', '11:00'), 'closed');
  assert.equal(code('2026-12-01', '18:30'), 'outside_hours');
  const today = { now: { date: '2026-12-01', time: '11:10' }, occupancy: [] };
  assert.equal(code('2026-12-01', '11:00', today), 'past_start');
  assert.equal(code('2026-12-01', '12:00', today), 'within_lead_time');
  assert.equal(ev.evaluate({ menuIds: ['cut'], date: '2026-12-01', time: '12:30' }, today).state, 'allowed');
  assert.equal(code('2027-03-02', '11:00'), 'too_far_ahead');
  assert.equal(code('2026-12-01', '11:00', snap([{ id: 'x', startDate: '2026-12-01', startTime: '11:30', endDate: '2026-12-01', endTime: '12:00' }])), 'conflict');
});

test('store: any 10-minute start, warnings need force', () => {
  const s = snap([{ id: 'x', startDate: '2026-12-01', startTime: '11:00', endDate: '2026-12-01', endTime: '12:00' }]);
  const r = ev.evaluate({ menuIds: ['cut'], date: '2026-12-01', time: '11:10' }, s, 'store');
  assert.equal(r.state, 'needs_store_confirmation');
  assert.deepEqual(r.warnings, [{ code: 'conflict', reservationIds: ['x'] }]);
  assert.equal(ev.evaluate({ menuIds: ['cut'], date: '2026-12-01', time: '11:10', force: true }, s, 'store').state, 'allowed_with_warnings');
  assert.equal(ev.evaluate({ menuIds: ['cut'], date: '2026-12-01', time: '12:10' }, s, 'store').state, 'allowed');
  assert.throws(() => ev.evaluate({ menuIds: ['cut'], date: '2026-12-01', durationOverrideMinutes: 30 }, s), /unauthorized_store_operation/);
});

test('capacity 2 allows one overlap, not two', () => {
  const ev2 = createEvaluator(normalizeConfig({ ...sample, booking: { ...sample.booking, capacity: 2 } }));
  const one = [{ id: 'a', startDate: '2026-12-01', startTime: '11:00', endDate: '2026-12-01', endTime: '12:00' }];
  assert.equal(ev2.evaluate({ menuIds: ['cut'], date: '2026-12-01', time: '11:00' }, snap(one)).state, 'allowed');
  const two = [...one, { id: 'b', startDate: '2026-12-01', startTime: '11:30', endDate: '2026-12-01', endTime: '12:30' }];
  assert.equal(ev2.evaluate({ menuIds: ['cut'], date: '2026-12-01', time: '11:30' }, snap(two)).state, 'rejected');
  // a and b overlap only 11:30-12:00; a start at 12:00 meets just b.
  assert.equal(ev2.evaluate({ menuIds: ['cut'], date: '2026-12-01', time: '12:00' }, snap(two)).state, 'allowed');
});

test('config validation explains mistakes', () => {
  assert.throws(() => normalizeConfig({ ...sample, menus: [{ id: 'x', name: 'X', priceYen: 100, durationMinutes: 45 }] }), /10分単位/);
  assert.throws(() => normalizeConfig({ ...sample, rules: { exclusions: [['cut', 'nope']] } }), /unknown menu id/);
  assert.throws(() => normalizeConfig({ ...sample, businessHours: { weekly: { mon: null } } }), /businessHours.weekly/);
});

test('最終受付 (lastStart) and 第1・第3火曜休み: the test shop from the template trial', () => {
  const shop = { ...require('../examples/sample-salon/config.json'), businessHours: {
    weekly: { mon: null, tue: { open: '09:00', close: '20:00', lastStart: '19:00' }, wed: { open: '09:00', close: '20:00', lastStart: '19:00' },
      thu: { open: '09:00', close: '20:00', lastStart: '19:00' }, fri: { open: '09:00', close: '20:00', lastStart: '19:00' },
      sat: { open: '09:00', close: '20:00', lastStart: '19:00' }, sun: { open: '09:00', close: '20:00', lastStart: '19:00' } },
    closedRules: [{ weekday: 'tue', weeksOfMonth: [1, 3] }] } };
  const c = normalizeConfig(shop);
  assert.equal(dayHours(c, '2026-12-01').closed, true, '1st Tue');
  assert.equal(dayHours(c, '2026-12-08').closed, false, '2nd Tue');
  assert.equal(dayHours(c, '2026-12-15').closed, true, '3rd Tue');
  const e = createEvaluator(c);
  const s = { now: { date: '2026-11-30', time: '09:00' }, occupancy: [], specialDays: {} };
  const cut = e.evaluate({ menuIds: ['cut'], date: '2026-12-09' }, s).scheduling.availableStartTimes; // 60 min
  assert.equal(cut[cut.length - 1], '19:00', 'last start is 19:00 even though a 60-min cut could start at 19:00 and end at 20:00');
  const shave = e.evaluate({ menuIds: ['shave'], date: '2026-12-09' }, s).scheduling.availableStartTimes; // 30 min
  assert.equal(shave[shave.length - 1], '19:00', '19:30 would end by 20:00 but is after 最終受付');
  const bleach = e.evaluate({ menuIds: ['bleach'], date: '2026-12-09' }, s).scheduling.availableStartTimes; // 120 min
  assert.equal(bleach[bleach.length - 1], '18:00', 'long menus still have to end by 20:00');
  assert.equal(e.evaluate({ menuIds: ['shave'], date: '2026-12-09', time: '19:30' }, s).reasons[0].code, 'outside_hours');
  assert.throws(() => normalizeConfig({ ...shop, businessHours: { ...shop.businessHours, weekly: { ...shop.businessHours.weekly, tue: { open: '09:00', close: '20:00', lastStart: '20:00' } } } }), /lastStart/);
});

test('cross-day lead time cutoff: applies across midnight, excludes exact boundary, leaves store unrestricted, works with sameDay.enabled=false', () => {
  const cfg720 = normalizeConfig({ ...sample, booking: { ...sample.booking, sameDay: { enabled: true, leadMinutes: 720 } } });
  const ev720 = createEvaluator(cfg720);
  // 2026-12-01 (Tue) 23:30 -> +720 min = 2026-12-02 (Wed) 11:30 (Wed opens 10:30, 30-min customer interval)
  const lateNight = { now: { date: '2026-12-01', time: '23:30' }, occupancy: [] };
  const reason720 = (date, time) => ev720.evaluate({ menuIds: ['cut'], date, time }, lateNight).reasons[0]?.code;

  assert.equal(reason720('2026-12-02', '10:30'), 'within_lead_time');
  assert.equal(reason720('2026-12-02', '11:00'), 'within_lead_time');
  assert.equal(reason720('2026-12-02', '11:30'), 'within_lead_time', 'exact boundary (now + leadMinutes) is rejected');
  assert.equal(ev720.evaluate({ menuIds: ['cut'], date: '2026-12-02', time: '12:00' }, lateNight).state, 'allowed', 'next slot after cutoff is allowed');

  // Availability list (evaluateDays) also hides slots within cross-day lead time
  const days = ev720.evaluateDays({ menuIds: ['cut'], startDate: '2026-12-02' }, lateNight, 2);
  const availNextDay = days['2026-12-02'].scheduling.availableStartTimes;
  assert.ok(!availNextDay.includes('10:30') && !availNextDay.includes('11:00') && !availNextDay.includes('11:30'));
  assert.equal(availNextDay[0], '12:00');

  // Store is NOT restricted by lead time
  assert.equal(ev720.evaluate({ menuIds: ['cut'], date: '2026-12-02', time: '11:00' }, lateNight, 'store').state, 'allowed');
  assert.equal(ev720.evaluate({ menuIds: ['cut'], date: '2026-12-02', time: '11:30' }, lateNight, 'store').state, 'allowed');

  // 60-min lead time at 23:30 -> next day's opening slot (10:30) is allowed as before
  assert.equal(ev.evaluate({ menuIds: ['cut'], date: '2026-12-02', time: '10:30' }, lateNight).state, 'allowed');

  // sameDay.enabled=false with leadMinutes=720: today is same_day_closed, tomorrow uses leadMinutes only
  const cfgNoSameDay = normalizeConfig({ ...sample, booking: { ...sample.booking, sameDay: { enabled: false, leadMinutes: 720 } } });
  const evNoSameDay = createEvaluator(cfgNoSameDay);
  const afternoon = { now: { date: '2026-12-01', time: '14:00' }, occupancy: [] };
  assert.equal(evNoSameDay.evaluate({ menuIds: ['cut'], date: '2026-12-01', time: '16:00' }, afternoon).reasons[0]?.code, 'same_day_closed');
  assert.equal(evNoSameDay.evaluate({ menuIds: ['cut'], date: '2026-12-02', time: '11:00' }, lateNight).reasons[0]?.code, 'within_lead_time');
  assert.equal(evNoSameDay.evaluate({ menuIds: ['cut'], date: '2026-12-02', time: '11:30' }, lateNight).reasons[0]?.code, 'within_lead_time');
  assert.equal(evNoSameDay.evaluate({ menuIds: ['cut'], date: '2026-12-02', time: '12:00' }, lateNight).state, 'allowed');
});
