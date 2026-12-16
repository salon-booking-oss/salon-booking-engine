'use strict';
// Cloudflare D1 adapter (Workers binding, e.g. env.DB). Same interface as the memory and Firestore stores.
//
//   const store = createD1Store({ db: env.DB });   // run ensureSchema() once, or apply d1-schema.sql
//
// One table holds every document as JSON, like the Firestore adapter ({ json }):
//   docs(path TEXT PRIMARY KEY, json TEXT, version INTEGER)   json NULL = deleted (kept so its version keeps growing)
//
// D1 has no interactive transactions, so runTransaction is optimistic, like the memory store:
// reads remember each document's version; the commit is ONE db.batch() (a D1 batch is all-or-nothing)
// that first checks every read version is unchanged and then writes. A changed version makes a
// guard row break a NOT NULL constraint, which rolls the whole batch back; fn then runs again.
// fn must not have side effects outside tx.

const { fail } = require('../errors.cjs');
const MAX_ATTEMPTS = 5;
const GUARD_ERROR = /NOT NULL constraint failed: store_guard\.ok/i;

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, json TEXT, version INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS store_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)',
  'INSERT OR IGNORE INTO store_meta (id, version) VALUES (1, 0)',
  'CREATE TABLE IF NOT EXISTS store_guard (ok INTEGER NOT NULL)'
];

function createD1Store({ db, prefix = '' }) {
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') fail('d1_db_required');
  const root = prefix ? prefix.replace(/\/+$/, '') + '/' : '';
  const check = path => {
    const parts = String(path).split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) fail('invalid_path', path);
    return root + path;
  };
  const stats = { transactions: 0, commits: 0, aborts: 0 };

  async function ensureSchema() {
    await db.batch(SCHEMA.map(sql => db.prepare(sql)));
  }

  // path -> { exists, data, version } for the given paths (one query per 50 paths).
  async function readMany(paths) {
    const out = new Map();
    for (let i = 0; i < paths.length; i += 50) {
      const chunk = paths.slice(i, i + 50);
      const { results } = await db.prepare(`SELECT path, json, version FROM docs WHERE path IN (${chunk.map(() => '?').join(',')})`)
        .bind(...chunk.map(check)).all();
      for (const row of results || []) out.set(row.path, row);
    }
    return new Map(paths.map(p => {
      const row = out.get(root + p);
      return [p, row && row.json !== null
        ? { exists: true, data: JSON.parse(row.json), version: row.version }
        : { exists: false, data: null, version: row ? row.version : 0 }];
    }));
  }

  async function runTransaction(fn) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      stats.transactions++;
      const seen = new Map(), writes = new Map();
      let writing = false;
      const tx = {
        async getAll(paths) {
          if (writing) fail('read_after_write');
          const fresh = paths.filter(p => !seen.has(p));
          if (fresh.length) for (const [p, s] of await readMany(fresh)) seen.set(p, s);
          return paths.map(p => { const s = seen.get(p); return { exists: s.exists, data: s.exists ? JSON.parse(JSON.stringify(s.data)) : null }; });
        },
        async get(path) { return (await tx.getAll([path]))[0]; },
        set(path, data) { check(path); writing = true; writes.set(path, JSON.stringify(data)); },
        delete(path) { check(path); writing = true; writes.set(path, null); }
      };
      const result = await fn(tx);
      if (!writes.size) {
        // Read-only: still make sure the reads belong together.
        if (!seen.size) return result;
        const now = await readMany([...seen.keys()]);
        if ([...seen].every(([p, s]) => now.get(p).version === s.version)) return result;
        stats.aborts++;
        continue;
      }
      const stmts = [];
      for (const [p, s] of seen) {
        stmts.push(db.prepare('INSERT INTO store_guard (ok) VALUES (CASE WHEN COALESCE((SELECT version FROM docs WHERE path = ?), 0) = ? THEN 1 END)')
          .bind(root + p, s.version));
      }
      stmts.push(db.prepare('UPDATE store_meta SET version = version + 1 WHERE id = 1'));
      for (const [p, json] of writes) {
        stmts.push(db.prepare('INSERT INTO docs (path, json, version) VALUES (?, ?, (SELECT version FROM store_meta WHERE id = 1)) ' +
          'ON CONFLICT(path) DO UPDATE SET json = excluded.json, version = excluded.version').bind(root + p, json));
      }
      if (seen.size) stmts.push(db.prepare('DELETE FROM store_guard'));
      try {
        await db.batch(stmts);
      } catch (err) {
        if (GUARD_ERROR.test(String(err && (err.message || err)))) { stats.aborts++; continue; }
        throw err;
      }
      stats.commits++;
      return result;
    }
    fail('transaction_contention');
  }

  async function get(path) {
    const s = (await readMany([path])).get(path);
    return { exists: s.exists, data: s.data };
  }

  // All documents whose path starts with prefix (e.g. 'reservations/'), sorted by path.
  async function list(collectionPrefix) {
    const from = root + collectionPrefix;
    const { results } = await db.prepare('SELECT path, json FROM docs WHERE path >= ? AND path < ? AND json IS NOT NULL ORDER BY path')
      .bind(from, from + '￿').all();
    return (results || []).map(r => ({ path: r.path.slice(root.length), data: JSON.parse(r.json) }));
  }

  // Backups / moving data in: every live document, and writing many at once (no version checks).
  async function dump() {
    const { results } = await db.prepare('SELECT path, json FROM docs WHERE path >= ? AND path < ? AND json IS NOT NULL ORDER BY path')
      .bind(root, root + '￿').all();
    return Object.fromEntries((results || []).map(r => [r.path.slice(root.length), JSON.parse(r.json)]));
  }
  async function load(snapshot) {
    const entries = Object.entries(snapshot);
    for (let i = 0; i < entries.length; i += 50) {
      const stmts = [db.prepare('UPDATE store_meta SET version = version + 1 WHERE id = 1')];
      for (const [p, data] of entries.slice(i, i + 50)) {
        stmts.push(db.prepare('INSERT INTO docs (path, json, version) VALUES (?, ?, (SELECT version FROM store_meta WHERE id = 1)) ' +
          'ON CONFLICT(path) DO UPDATE SET json = excluded.json, version = excluded.version').bind(check(p), JSON.stringify(data)));
      }
      await db.batch(stmts);
    }
  }

  return { runTransaction, get, list, dump, load, ensureSchema, stats };
}

module.exports = { createD1Store, D1_SCHEMA: SCHEMA };
