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
  assert.deepEqual(dayHours(config, '2026-12-01'), { closed: false, open: '10:30', close: '19:00', reason: null }); // Tue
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
