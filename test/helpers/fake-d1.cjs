'use strict';
// A small stand-in for a Cloudflare D1 binding on top of node:sqlite (Node 22.5+), for tests only.
// prepare(sql).bind(...).all() / first() / run(), and batch() as one all-or-nothing transaction like D1.
let sqlite = null;
try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }

function createFakeD1({ beforeBatch = null } = {}) {
  if (!sqlite) return null;
  const db = new sqlite.DatabaseSync(':memory:');
  const stmt = (sql, params = []) => ({
    bind: (...p) => stmt(sql, p),
    async all() { return { results: db.prepare(sql).all(...params), success: true }; },
    async first() { return db.prepare(sql).get(...params) ?? null; },
    async run() { db.prepare(sql).run(...params); return { success: true }; },
    _exec() { return db.prepare(sql).run(...params); }
  });
  return {
    prepare: sql => stmt(sql),
    async batch(list) {
      if (beforeBatch) await beforeBatch(list);
      db.exec('BEGIN');
      try { for (const s of list) s._exec(); db.exec('COMMIT'); }
      catch (err) { db.exec('ROLLBACK'); throw err; }
      return list.map(() => ({ success: true }));
    },
    _raw: db
  };
}

module.exports = { createFakeD1, hasSqlite: !!sqlite };
