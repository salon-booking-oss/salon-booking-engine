'use strict';
// Cloudflare D1 store: same behaviour as the memory store (optimistic transactions, list by prefix).
// Runs on Node 22+ (node:sqlite stands in for D1); Node 20 has no node:sqlite, so these tests are skipped there.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createD1Store, createBookingService } = require('../src/index.cjs');
const { createFakeD1, hasSqlite } = require('./helpers/fake-d1.cjs');
const sample = require('../examples/sample-salon/config.json');
const opts = { skip: hasSqlite ? false : 'node:sqlite is not available (Node 22.5+)' };

async function fresh(o) { const db = createFakeD1(o); const store = createD1Store({ db }); await store.ensureSchema(); return { db, store }; }

test('d1 store: get / set / delete / list by prefix', opts, async () => {
  const { store } = await fresh();
  await store.runTransaction(async tx => { tx.set('reservations/b', { n: 2 }); tx.set('reservations/a', { n: 1 }); tx.set('customers/x', { n: 9 }); });
  assert.deepEqual(await store.get('reservations/a'), { exists: true, data: { n: 1 } });
  assert.deepEqual((await store.list('reservations/')).map(d => d.path), ['reservations/a', 'reservations/b']);
  await store.runTransaction(async tx => { const a = await tx.get('reservations/a'); tx.set('reservations/a', { n: a.data.n + 1 }); tx.delete('reservations/b'); });
  assert.deepEqual(await store.get('reservations/a'), { exists: true, data: { n: 2 } });
  assert.deepEqual(await store.get('reservations/b'), { exists: false, data: null });
  assert.deepEqual((await store.list('reservations/')).map(d => d.path), ['reservations/a']);
  assert.deepEqual(Object.keys(await store.dump()), ['customers/x', 'reservations/a']);
  await assert.rejects(store.runTransaction(async tx => { tx.set('a', {}); }), /invalid_path/);
  await assert.rejects(store.runTransaction(async tx => { tx.set('x/a', {}); await tx.get('x/b'); }), /read_after_write/);
});

test('d1 store: a write by someone else between read and commit makes the transaction run again', opts, async () => {
  let other = null;
  const { store } = await fresh({ beforeBatch: async () => { if (other) { const f = other; other = null; await f(); } } });
  await store.runTransaction(async tx => { tx.set('counters/c', { n: 0 }); });
  let runs = 0;
  other = () => store.runTransaction(async tx => { const c = await tx.get('counters/c'); tx.set('counters/c', { n: c.data.n + 10 }); });
  await store.runTransaction(async tx => { runs++; const c = await tx.get('counters/c'); tx.set('counters/c', { n: c.data.n + 1 }); });
  assert.equal(runs, 2);
  assert.equal((await store.get('counters/c')).data.n, 11);
  assert.equal(store.stats.aborts, 1);
});

test('d1 store: a deleted and re-created document still counts as changed', opts, async () => {
  let other = null;
  const { store } = await fresh({ beforeBatch: async () => { if (other) { const f = other; other = null; await f(); } } });
  await store.runTransaction(async tx => { tx.set('slots/s', { by: 'first' }); });
  other = async () => {
    await store.runTransaction(async tx => { tx.delete('slots/s'); });
    await store.runTransaction(async tx => { tx.set('slots/s', { by: 'other' }); });
  };
  let runs = 0;
  await store.runTransaction(async tx => { runs++; const s = await tx.get('slots/s'); tx.set('slots/s', { by: 'me', saw: s.data.by }); });
  assert.equal(runs, 2);
  assert.deepEqual((await store.get('slots/s')).data, { by: 'me', saw: 'other' });
});

test('d1 store: the booking service books, refuses a double booking and cancels', opts, async () => {
  const { store } = await fresh();
  const svc = createBookingService({ config: { ...sample, booking: { ...sample.booking, approval: { enabled: false } } }, store, now: () => new Date('2026-11-30T03:00:00.000Z'), cancelSecret: 'd'.repeat(40) });
  const make = (name, phone) => svc.create({ requestId: 'req-d1-' + phone, menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name, phone } }, { kind: 'customer' });
  const a = await make('一 花子', '09011110001');
  assert.equal(a.ok, true);
  const b = await make('二 花子', '09011110002');
  assert.equal(b.ok, false);
  const c = await svc.cancel({ requestId: 'req-d1-cancel', reservationId: a.reservation.id, cancelToken: a.cancelToken }, { kind: 'customer' });
  assert.equal(c.ok, true);
  assert.equal((await make('二 花子', '09011110003')).ok, true);
});
