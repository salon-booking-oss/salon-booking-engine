'use strict';
// Settings -> coupons: the owner adds, edits, hides and deletes coupons from the admin screen.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBookingService, createMemoryStore } = require('../src/index.cjs');
const sample = require('../examples/sample-salon/config.json');

const STAFF = { kind: 'store', staffId: 'owner-1' };
const SECRET = 'coupon-settings-secret-0123456789abcdef';
const make = (config = sample) => createBookingService({ config, store: createMemoryStore(), now: () => new Date('2026-12-09T00:00:00.000Z'), cancelSecret: SECRET });
const save = async (svc, patch) => {
  const cur = await svc.getSettings(STAFF);
  return svc.updateSettings({ patch, expectedRevision: cur.revision }, STAFF);
};

test('coupons are listed in settings and can be added from the admin screen', async () => {
  const svc = make();
  const before = await svc.getSettings(STAFF);
  assert.deepEqual(before.effective.coupons, []);
  const out = await save(svc, { coupons: [{ id: 'set-a', name: 'カット＋スパ', description: 'セット', menuIds: ['cut', 'head_spa'], discountYen: 500 }] });
  assert.equal(out.ok, true);
  assert.deepEqual(out.settings.changedKeys.includes('coupons'), true);
  assert.equal(out.settings.effective.coupons[0].name, 'カット＋スパ');
  const listed = (await svc.getEffectiveEvaluator()).listCoupons();
  assert.deepEqual(listed.map(c => c.id), ['set-a']);
});

test('coupon edits are validated against the menus and keep unedited fields', async () => {
  const svc = make({ ...sample, coupons: [{ id: 'wk', name: '平日割', menuIds: ['cut'], discountYen: 300, weekdays: ['tue', 'wed'] }] });
  await assert.rejects(save(svc, { coupons: [{ id: 'wk', name: '平日割', menuIds: ['nope'], discountYen: 300 }] }), /nope/);
  const out = await save(svc, { coupons: [{ id: 'wk', name: '平日割', menuIds: ['cut'], discountYen: 400, weekdays: ['tue', 'wed'], online: false }] });
  assert.equal(out.ok, true);
  const c = out.settings.effective.coupons[0];
  assert.equal(c.discountYen, 400);
  assert.deepEqual(c.weekdays, ['tue', 'wed']);
  assert.equal(c.online, false);
  assert.deepEqual((await svc.getEffectiveEvaluator()).listCoupons().map(x => x.id), []);
  assert.deepEqual((await svc.getEffectiveEvaluator()).listCoupons({ includeOffline: true }).map(x => x.id), ['wk']);
});

test('saving coupons equal to config.json drops the override; deleting all coupons is kept', async () => {
  const base = { id: 'wk', name: '平日割', menuIds: ['cut'], discountYen: 300 };
  const svc = make({ ...sample, coupons: [base] });
  const same = await save(svc, { coupons: [{ ...base }] });
  assert.equal(same.settings.changedKeys.includes('coupons'), false);
  const none = await save(svc, { coupons: [] });
  assert.equal(none.ok, true);
  assert.deepEqual(none.settings.effective.coupons, []);
  assert.equal(none.settings.changedKeys.includes('coupons'), true);
});

test('a menu used by an overridden coupon cannot be removed', async () => {
  const svc = make();
  await save(svc, { coupons: [{ id: 'sp', name: 'スパ割', menuIds: ['head_spa'], discountYen: 200 }] });
  const cur = await svc.getSettings(STAFF);
  const menus = cur.effective.menus.filter(m => m.id !== 'head_spa');
  await assert.rejects(svc.updateSettings({ patch: { menus }, expectedRevision: cur.revision }, STAFF), /クーポン/);
});

test('unknown coupon keys are refused', async () => {
  const svc = make();
  await assert.rejects(save(svc, { coupons: [{ id: 'x', name: 'x', menuIds: ['cut'], discountYen: 1, color: 'red' }] }), /color/);
});
