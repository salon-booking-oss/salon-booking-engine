'use strict';
// Firestore adapter (firebase-admin or @google-cloud/firestore). Not a dependency of this package:
// pass your own Firestore instance.
//
//   const { initializeApp } = require('firebase-admin/app');
//   const { getFirestore } = require('firebase-admin/firestore');
//   initializeApp();
//   const store = createFirestoreStore({ db: getFirestore(), root: 'salons/sample' });
//
// Each document is saved as { json: "<the document as JSON>" } so that Firestore never changes a
// value's type (undefined, nested arrays, Date conversion ...). `root` lets several salons share
// one project: documents live under <root>/reservations/<id> and so on.

const { fail } = require('../errors.cjs');

function createFirestoreStore({ db, root = '' }) {
  if (!db || typeof db.runTransaction !== 'function' || typeof db.doc !== 'function') fail('firestore_db_required');
  const prefix = root ? root.replace(/\/+$/, '') + '/' : '';
  const ref = path => {
    const parts = path.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) fail('invalid_path', path);
    return db.doc(prefix + path);
  };
  const decode = snap => snap.exists ? { exists: true, data: JSON.parse(snap.get('json')) } : { exists: false, data: null };

  async function runTransaction(fn) {
    return db.runTransaction(async t => {
      let writing = false;
      const tx = {
        async getAll(paths) {
          if (writing) fail('read_after_write');
          if (!paths.length) return [];
          const snaps = await t.getAll(...paths.map(ref));
          return snaps.map(decode);
        },
        async get(path) { return (await tx.getAll([path]))[0]; },
        set(path, data) { writing = true; t.set(ref(path), { json: JSON.stringify(data) }); },
        delete(path) { writing = true; t.delete(ref(path)); }
      };
      return fn(tx);
    }, { maxAttempts: 5 });
  }

  async function get(path) { return decode(await ref(path).get()); }

  async function list(collectionPrefix) {
    const name = collectionPrefix.replace(/\/$/, '');
    if (!name || name.includes('/')) fail('invalid_collection', collectionPrefix);
    const snap = await db.collection(prefix + name).get();
    return snap.docs.map(d => ({ path: name + '/' + d.id, data: JSON.parse(d.get('json')) }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  return { runTransaction, get, list };
}

module.exports = { createFirestoreStore };
