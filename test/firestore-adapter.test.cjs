'use strict';
// Runs the booking service on the Firestore adapter with a small fake of the Firestore API
// (doc / collection / runTransaction with getAll, set, delete). Real Firestore: see docs/firestore.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBookingService } = require('../src/index.cjs');
const { createFirestoreStore } = require('../src/store/firestore.cjs');
const sample = require('../examples/sample-salon/config.json');

function fakeFirestore() {
  const docs = new Map();
  let version = 0;
  const snap = (path, d) => ({ id: path.split('/').pop(), exists: !!d, get: k => d && d.fields[k] });
  const doc = path => ({ path, get: async () => snap(path, docs.get(path)) });
  return {
    docs,
    doc,
    collection: name => ({ get: async () => ({ docs: [...docs].filter(([p]) => p.startsWith(name + '/') && p.split('/').length === name.split('/').length + 1).map(([p, d]) => snap(p, d)) }) }),
    async runTransaction(fn, { maxAttempts = 5 } = {}) {
      for (let i = 0; i < maxAttempts; i++) {
        const seen = new Map(), writes = [];
        const t = {
          async getAll(...refs) { return refs.map(r => { const d = docs.get(r.path); seen.set(r.path, d ? d.v : 0); return snap(r.path, d); }); },
          set(r, fields) { writes.push([r.path, fields]); },
          delete(r) { writes.push([r.path, null]); }
        };
        const out = await fn(t);
        if ([...seen].some(([p, v]) => (docs.get(p)?.v || 0) !== v)) continue;
        version++;
        for (const [p, f] of writes) f === null ? docs.delete(p) : docs.set(p, { fields: f, v: version });
        return out;
      }
      throw new Error('ABORTED');
    }
  };
}

test('booking service works on the Firestore adapter with a root prefix', async () => {
  const db = fakeFirestore();
  const store = createFirestoreStore({ db, root: 'salons/sample' });
  const svc = createBookingService({ config: sample, store, now: () => new Date('2026-11-30T00:00:00Z'), cancelSecret: 'x'.repeat(32) });
  const a = await svc.create({ requestId: 'req-fs-0001', menuIds: ['cut', 'shave'], date: '2026-12-01', time: '11:00', customer: { name: '山田', phone: '09000000000' } }, { kind: 'customer' });
  assert.equal(a.ok, true);
  assert.ok(db.docs.has('salons/sample/reservations/' + a.reservation.id));
  assert.ok(db.docs.has('salons/sample/days/2026-12-01'));
  assert.equal(typeof db.docs.get('salons/sample/days/2026-12-01').fields.json, 'string');
  const list = await svc.listReservations({ from: '2026-12-01', to: '2026-12-31' }, { kind: 'store', staffId: 's' });
  assert.deepEqual(list.map(r => r.effectiveMenuIds), [['cut_shave']]);
  const c = await svc.cancel({ requestId: 'req-fs-0002', reservationId: a.reservation.id, cancelToken: a.cancelToken }, { kind: 'customer' });
  assert.equal(c.reservation.status, 'cancelled');
});
