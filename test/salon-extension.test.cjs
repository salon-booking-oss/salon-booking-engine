'use strict';
// The salon's own rules (extension): questions, extra items (price/time) and refusals, on top of config.json.
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeConfig, createEvaluator, createBookingService, createMemoryStore } = require('../src/index.cjs');
const sample = require('../examples/sample-salon/config.json');

const extension = {
  questions: [
    { id: 'visit', label: 'ご来店は？', options: [{ value: 'first', label: 'はじめて' }, { value: 'returning', label: '2回目以降' }] },
    { id: 'kidAge', label: '小学生以下ですか？', menuIds: ['kids_cut'], options: [{ value: 'yes', label: 'はい' }, { value: 'no', label: 'いいえ' }] }
  ],
  adjust({ authority, menuIds, answers }) {
    if (!answers.visit) return authority === 'store' ? {} : { missing: ['visit'] };
    const out = { addItems: [], reasons: [] };
    if (answers.visit === 'first') out.addItems.push({ id: 'counseling', name: '初回カウンセリング', priceYen: 1000, durationMinutes: 30 });
    if (menuIds.includes('kids_cut') && answers.kidAge === 'no') out.reasons.push({ code: 'kids_only', message: '小学生以下のお子さま向けです' });
    return out;
  }
};
const snap = { now: { date: '2026-12-16', time: '09:00' }, occupancy: [], specialDays: {} };
const ev = createEvaluator(normalizeConfig(sample), { extension });

test('questions are listed for the picked menus', () => {
  assert.deepEqual(ev.listQuestions(['cut']).map(q => q.id), ['visit']);
  assert.deepEqual(ev.listQuestions(['kids_cut']).map(q => q.id), ['visit', 'kidAge']);
  assert.deepEqual(ev.listQuestions().map(q => q.id), ['visit', 'kidAge']);
});

test('a missing answer asks for it; an extra item adds price and time; a refusal carries its message', () => {
  const missing = ev.evaluate({ menuIds: ['cut'], date: '2026-12-17' }, snap);
  assert.equal(missing.state, 'needs_information');
  assert.deepEqual(missing.missingInformation, ['answers.visit']);
  const first = ev.evaluate({ menuIds: ['cut'], answers: { visit: 'first' }, date: '2026-12-17' }, snap);
  const back = ev.evaluate({ menuIds: ['cut'], answers: { visit: 'returning' }, date: '2026-12-17' }, snap);
  assert.equal(first.pricing.total.minYen, back.pricing.total.minYen + 1000);
  assert.equal(first.durationMinutes, back.durationMinutes + 30);
  assert.ok(first.pricing.items.some(i => i.extra && i.name === '初回カウンセリング'));
  const kid = ev.evaluate({ menuIds: ['kids_cut'], answers: { visit: 'returning', kidAge: 'no' }, date: '2026-12-17' }, snap);
  assert.equal(kid.state, 'rejected');
  assert.equal(kid.reasons[0].message, '小学生以下のお子さま向けです');
  assert.equal(ev.evaluate({ menuIds: ['cut'], date: '2026-12-17' }, snap, 'store').state === 'needs_information', false);
});

test('bad answers are refused; no extension keeps the old behaviour', () => {
  assert.throws(() => ev.evaluate({ menuIds: ['cut'], answers: { visit: 1 }, date: '2026-12-17' }, snap), /invalid_answers/);
  const plain = createEvaluator(normalizeConfig(sample));
  assert.deepEqual(plain.listQuestions(), []);
  assert.equal(plain.evaluate({ menuIds: ['cut'], date: '2026-12-17' }, snap).state, 'ready_for_time_selection');
});

test('the booking service passes answers through availability and saves them on the reservation', async () => {
  const svc = createBookingService({ config: sample, store: createMemoryStore(), extension, now: () => new Date('2026-12-16T00:00:00.000Z'), cancelSecret: 'salon-extension-secret-0123456789abcdef' });
  const days = await svc.availability({ menuIds: ['cut'], answers: { visit: 'first' }, startDate: '2026-12-17', days: 1 }, { kind: 'customer' });
  const day = days['2026-12-17'];
  const time = day.scheduling.availableStartTimes[0];
  assert.ok(time);
  const out = await svc.create({ requestId: 'ext-req-000001', menuIds: ['cut'], answers: { visit: 'first' }, date: '2026-12-17', time,
    customer: { name: '山田 花子', phone: '09012345678', email: 'hanako@example.com' } }, { kind: 'customer' });
  assert.equal(out.ok, true, JSON.stringify(out));
  const saved = await svc.getReservation(out.reservation.id, { kind: 'store', staffId: 'owner' });
  assert.deepEqual(saved.answers, { visit: 'first' });
  assert.equal(saved.durationMinutes, day.durationMinutes);
});
