'use strict';
// In-memory document store with Firestore-like optimistic transactions.
//
// runTransaction(fn): fn(tx) reads with tx.get / tx.getAll (all reads before any write), then
// tx.set / tx.delete. The commit is all-or-nothing. If a document the transaction read was
// changed by someone else before the commit, the attempt is thrown away and fn runs again,
// so fn must not have side effects outside tx.
//
// Good for tests, demos and a single-process server that does not need persistence.

const { fail } = require('../errors.cjs');
const MAX_ATTEMPTS = 5;
const copy = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));

function createMemoryStore({ hooks = {} } = {}) {
  const docs = new Map(); // path -> {json, version}
  let clock = 0;
  const stats = { transactions: 0, commits: 0, aborts: 0 };
  const read = path => {
    const d = docs.get(path);
    return d ? { exists: true, data: JSON.parse(d.json), version: d.version } : { exists: false, data: null, version: 0 };
  };

  async function runTransaction(fn) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      stats.transactions++;
      const seen = new Map(), writes = new Map();
      let writing = false;
      const tx = {
        async getAll(paths) {
          if (writing) fail('read_after_write');
          for (const p of paths) if (!seen.has(p)) seen.set(p, read(p));
          return paths.map(p => { const s = seen.get(p); return { exists: s.exists, data: copy(s.data) }; });
        },
        async get(path) { return (await tx.getAll([path]))[0]; },
        set(path, data) { writing = true; writes.set(path, JSON.stringify(data)); },
        delete(path) { writing = true; writes.set(path, null); }
      };
      const result = await fn(tx);
      if (hooks.beforeCommit) await hooks.beforeCommit({ attempt, paths: [...writes.keys()] });
      const changed = [...seen].some(([p, s]) => (docs.get(p)?.version || 0) !== s.version);
      if (changed) { stats.aborts++; continue; }
      clock++;
      for (const [p, json] of writes) json === null ? docs.delete(p) : docs.set(p, { json, version: clock });
      stats.commits++;
      return result;
    }
    fail('transaction_contention');
  }

  async function get(path) { const s = read(path); return { exists: s.exists, data: s.data }; }

  // All documents whose path starts with prefix (e.g. 'reservations/'). Small data sets only.
  async function list(prefix) {
    return [...docs.keys()].filter(p => p.startsWith(prefix)).sort().map(p => ({ path: p, data: read(p).data }));
  }

  function dump() { return Object.fromEntries([...docs].map(([p, d]) => [p, JSON.parse(d.json)])); }
  function load(snapshot) { for (const [p, data] of Object.entries(snapshot)) { clock++; docs.set(p, { json: JSON.stringify(data), version: clock }); } }

  return { runTransaction, get, list, dump, load, stats };
}

module.exports = { createMemoryStore };
