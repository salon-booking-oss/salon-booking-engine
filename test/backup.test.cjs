'use strict';
// Tests for Phase 4-2: Backup & restore
// - Full round-trip (all collections) on memory store & Firestore adapter, excluding adminSessions & >30d operations
// - Store collection coverage guard: fails automatically if a new store collection is added without backup coverage
// - Dry-run (--yes omitted) writes nothing; --yes saves before-restore snapshot & restores exact state (including deletes)
// - Resumable batched restore after simulated mid-batch crash
// - Restored settings/overrides take effect immediately without server restart
// - Rejects broken JSON, wrong format, wrong version, wrong root (unless --root-mismatch-ok), and excluded paths
// - GET /api/admin/backup auth (ADMIN_TOKEN / Cookie / cross-origin rejected), headers, settings/backupInfo, 1/min rate limit
// - Zero customer PII in backup/restore logs; admin.html UI & .gitignore checks

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {
  createBookingService,
  createMemoryStore,
  createFirestoreStore,
  lineLinkPathOf,
  conversationPathOf
} = require('../src/index.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');
const {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  BACKUP_COLLECTIONS,
  EXCLUDED_COLLECTIONS,
  BACKUP_INFO_PATH,
  exportBackup,
  validateBackup,
  planRestore,
  applyRestore
} = require('../scripts/backup-lib.cjs');
const { runBackup } = require('../scripts/backup.cjs');
const { runRestore } = require('../scripts/restore.cjs');

const SECRET = 'b'.repeat(40);
const ADMIN_TOKEN = 'admin-token-backup-0123456789';
const ADMIN_PASSWORD = 'backup-passphrase-1234';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const STAFF = { kind: 'store', staffId: 'owner-1' };
const CUSTOMER = { kind: 'customer' };
const USER_A = 'U' + 'a'.repeat(32);

let seq = 0;
const rid = () => 'bak-req-' + String(++seq).padStart(6, '0');

function tmpDir(prefix = 'salon-bak-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tmpConfig(obj) {
  const dir = tmpDir('salon-bak-cfg-');
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeFirestore() {
  const docs = new Map();
  let version = 0;
  const snap = (p, d) => ({ id: p.split('/').pop(), exists: !!d, get: k => d && d.fields[k] });
  const doc = p => ({ path: p, get: async () => snap(p, docs.get(p)) });
  return {
    docs,
    doc,
    collection: name => ({
      get: async () => ({
        docs: [...docs]
          .filter(([p]) => p.startsWith(name + '/') && p.split('/').length === name.split('/').length + 1)
          .map(([p, d]) => snap(p, d))
      })
    }),
    async runTransaction(fn, { maxAttempts = 5 } = {}) {
      for (let i = 0; i < maxAttempts; i++) {
        const seen = new Map(), writes = [];
        const t = {
          async getAll(...refs) {
            return refs.map(r => {
              const d = docs.get(r.path);
              seen.set(r.path, d ? d.v : 0);
              return snap(r.path, d);
            });
          },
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

async function startServer({ nowIso = '2026-12-10T03:00:00.000Z', extraEnv = {} } = {}) {
  let currentNow = new Date(nowIso);
  const app = createApp({
    env: {
      CANCEL_SECRET: SECRET,
      ADMIN_TOKEN,
      ADMIN_PASSWORD,
      PUBLIC_URL: 'https://booking.example',
      LINE_LOGIN_CHANNEL_ID: '1000000000',
      LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access-token-secret',
      SALON_CONFIG: tmpConfig({ ...sample, features: { ...sample.features, karte: true } }),
      ...extraEnv
    },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    now: () => new Date(currentNow.getTime()),
    log: { error() {}, warn() {}, info() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const ct = res.headers.get('content-type') || '';
    const text = await res.text();
    let parsed = text;
    if (ct.includes('json')) {
      try { parsed = JSON.parse(text); } catch (_) {}
    }
    return { status: res.status, headers: res.headers, body: parsed, text };
  };
  return {
    ...app,
    call,
    setNow: iso => { currentNow = new Date(iso); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('store collection coverage guard: every store path in src/ and examples/line-booking/ is explicitly covered by BACKUP_COLLECTIONS or EXCLUDED_COLLECTIONS', () => {
  const rootDir = path.resolve(__dirname, '..');
  const files = [];
  const walk = dir => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'public' || ent.name === 'node_modules') continue;
        walk(full);
      } else if (ent.name.endsWith('.cjs')) {
        files.push(full);
      }
    }
  };
  walk(path.join(rootDir, 'src'));
  walk(path.join(rootDir, 'examples/line-booking'));

  // Extract collection names from store calls and path literals in runtime code.
  // Matches both single-line store calls (store.list('reservations/')) and multi-line path builders (return 'lineLinks/' + ...).
  const discovered = new Set();
  const nonCollections = new Set([
    'https', 'http', 'application', 'text', 'node', 'api', 'booking', 'salons',
    'oauth2', 'v2', 'utf8', 'Asia', 'firebase-admin', 'anthropic-ai', 'google-cloud'
  ]);
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const lines = src.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      if (/\brequire\s*\(|Content-Type|headers|https?:\/\//i.test(line)) continue;
      for (const m of line.matchAll(/['"]([a-zA-Z][a-zA-Z0-9_-]*)\/[a-zA-Z0-9_-]*['"]/g)) {
        const col = m[1];
        if (!nonCollections.has(col)) discovered.add(col);
      }
    }
  }

  assert.ok(discovered.size >= 13, `expected to discover >= 13 collections, got: ${[...discovered].join(', ')}`);

  // BACKUP_COLLECTIONS and EXCLUDED_COLLECTIONS must be disjoint
  const known = new Set([...BACKUP_COLLECTIONS, ...EXCLUDED_COLLECTIONS]);
  assert.equal(known.size, BACKUP_COLLECTIONS.length + EXCLUDED_COLLECTIONS.length);

  // Every discovered collection MUST be in BACKUP_COLLECTIONS or EXCLUDED_COLLECTIONS
  for (const col of discovered) {
    assert.ok(known.has(col), `Store collection "${col}" is missing from BACKUP_COLLECTIONS / EXCLUDED_COLLECTIONS in scripts/backup-lib.cjs!`);
  }
  // Every declared collection should actually exist in the codebase (avoid stale typos)
  for (const col of known) {
    assert.ok(discovered.has(col), `Declared collection "${col}" was not found in src/ or examples/line-booking/`);
  }
});

test('full round-trip on memory store: backup -> wipe + stray docs -> restore matches original exactly (excluding adminSessions & >30d operations), and settings cache updates without restart', async () => {
  const store = createMemoryStore();
  let currentNow = new Date('2026-12-01T00:00:00.000Z');
  const svc = createBookingService({
    config: { ...sample, features: { ...sample.features, karte: true } },
    store,
    now: () => new Date(currentNow.getTime()),
    cancelSecret: SECRET
  });

  // 1) Create booking, karte note, visit record, special day, overrides, lineLink, notification, conversation, deletion, aiUsage, adminLogin, adminSession, and old operation
  const b1 = await svc.create({
    requestId: rid(),
    menuIds: ['cut'],
    date: '2026-12-02',
    time: '11:00',
    customer: { name: '復元 花子', phone: '09012345678', email: 'restore@example.invalid', lineUserId: USER_A },
    note: '復元テストメモ'
  }, CUSTOMER);
  assert.equal(b1.ok, true);
  const rId = b1.reservation.id;
  const cid = (await store.get('reservations/' + rId)).data.customerId;

  await svc.addCustomerNote({ requestId: rid(), customerId: cid, text: '施術ノート1' }, STAFF);
  await svc.setSpecialDay({ date: '2026-12-20', value: { closed: true } }, STAFF);
  await svc.updateSettings({ expectedRevision: 0, patch: { booking: { maxDaysAhead: 45 } } }, STAFF);

  await store.runTransaction(async tx => {
    tx.set('notifications/n-1', { id: 'n-1', reservationId: rId, status: 'sent', target: 'customer', type: 'created', channel: 'line' });
    tx.set(conversationPathOf(USER_A), { messages: [{ role: 'user', content: 'こんにちは' }], proposals: {}, turn: 1, updatedAt: '2026-12-01T00:00:00.000Z', seenEvents: [], model: 'm' });
    tx.set('deletions/del-001', { id: 'del-001', requestId: 'del-001', status: 'completed', counts: { customers: 1, reservations: 1 }, completedAt: '2026-12-01T00:00:00.000Z' });
    tx.set('aiUsage/2026-12-01', { date: '2026-12-01', count: 3 });
    tx.set('adminLogin/state', { failedCount: 1, lockedUntil: null, updatedAt: '2026-12-01T00:00:00.000Z' });
    tx.set('adminSessions/' + 'a'.repeat(64), { createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: '2026-12-01T00:00:00.000Z', expiresAt: '2027-03-01T00:00:00.000Z', label: 'iPhone' });
    // Old operation (> 30 days ago) — MUST be excluded
    tx.set('operations/op-old-0001', { requestId: 'op-old-0001', kind: 'create', contentHash: 'h1', result: { ok: true }, at: '2026-10-01T00:00:00.000Z' });
    // Recent operation (within 30 days) — MUST be included
    tx.set('operations/op-new-0001', { requestId: 'op-new-0001', kind: 'create', contentHash: 'h2', result: { ok: true }, at: '2026-11-25T00:00:00.000Z' });
    // Accidental secret field in a doc — MUST be scrubbed out
    tx.set('settings/backupInfo', { lastDownloadedAt: '2026-12-01T00:00:00.000Z', apiKey: 'should-never-be-backed-up' });
  });

  // Export backup at 2026-12-01T01:00:00Z
  currentNow = new Date('2026-12-01T01:00:00.000Z');
  const backup = await exportBackup({
    store,
    root: '',
    now: () => new Date(currentNow.getTime()),
    env: { ADMIN_TOKEN, CANCEL_SECRET: SECRET }
  });

  assert.equal(backup.format, BACKUP_FORMAT);
  assert.equal(backup.version, BACKUP_VERSION);
  assert.equal(backup.createdAt, '2026-12-01T01:00:00.000Z');
  assert.equal(backup.root, '');
  assert.equal(backup.counts.reservations, 1);
  assert.equal(backup.counts.customers, 1);
  assert.equal(backup.counts.lineLinks, 1);
  assert.equal(backup.counts.notifications, 1);
  assert.equal(backup.counts.conversations, 1);
  assert.equal(backup.counts.deletions, 1);
  assert.equal(backup.counts.aiUsage, 1);
  assert.equal(backup.counts.adminLogin, 1);
  assert.equal(backup.docs['adminSessions/' + 'a'.repeat(64)], undefined, 'adminSessions must be excluded');
  assert.equal(backup.docs['operations/op-old-0001'], undefined, 'operations older than 30 days must be excluded');
  assert.ok(backup.docs['operations/op-new-0001'], 'recent operations must be included');
  assert.equal(backup.docs['settings/backupInfo'].apiKey, undefined, 'secret key must be scrubbed');

  // Snapshot expected docs (original minus adminSessions, old op, and scrubbed secret key)
  const expectedDocs = JSON.parse(JSON.stringify(backup.docs));

  // 2) Mutate store heavily: delete everything in backup collections, change settings/overrides, add stray docs!
  const allCurrent = store.dump();
  await store.runTransaction(async tx => {
    for (const p of Object.keys(allCurrent)) {
      if (!p.startsWith('adminSessions/')) tx.delete(p);
    }
    tx.set('reservations/stray-res', { id: 'stray-res', kind: 'reservation', status: 'confirmed' });
    tx.set('settings/overrides', { revision: 99, updatedAt: '2026-12-05T00:00:00.000Z', values: { booking: { maxDaysAhead: 14 } } });
  });

  // Verify live svc reads the mutated override (14 days) before restore
  assert.equal((await svc.getEffectiveConfig()).booking.maxDaysAhead, 14);

  // 3) Validate and restore
  const checked = validateBackup(JSON.stringify(backup), { expectedRoot: '' });
  assert.equal(checked.ok, true);
  const res = await applyRestore({ store, backup: checked.backup, batchSize: 3 });
  assert.equal(res.ok, true);
  assert.equal(res.deleted, 1); // stray-res deleted!

  // 4) Compare restored store (excluding adminSessions) with expectedDocs -> 100% identical!
  const afterDump = store.dump();
  assert.ok(afterDump['adminSessions/' + 'a'.repeat(64)], 'adminSessions must be left untouched by restore');
  const afterManaged = Object.fromEntries(Object.entries(afterDump).filter(([p]) => !p.startsWith('adminSessions/')));
  assert.deepEqual(afterManaged, expectedDocs);

  // 5) Settings cache reflects restored value (45 days) immediately WITHOUT restarting svc!
  assert.equal((await svc.getEffectiveConfig()).booking.maxDaysAhead, 45);
  assert.equal((await svc.getSettings(STAFF)).effective.booking.maxDaysAhead, 45);
});

test('CLI backup & restore: dry-run writes nothing, --yes writes before-restore snapshot & restores cleanly, crash/resume works, and zero PII in logs', async () => {
  const workDir = tmpDir('salon-cli-bak-');
  const store = createMemoryStore();
  const svc = createBookingService({
    config: { ...sample, features: { ...sample.features, karte: true } },
    store,
    now: () => new Date('2026-12-10T01:00:00.000Z'),
    cancelSecret: SECRET
  });

  await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-12', time: '11:00',
    customer: { name: '極秘 顧客名', phone: '09087654321', email: 'secret.cli@example.invalid', lineUserId: USER_A }
  }, CUSTOMER);
  await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-13', time: '11:00',
    customer: { name: '極秘 顧客名', phone: '09087654321', email: 'secret.cli@example.invalid', lineUserId: USER_A }
  }, CUSTOMER);

  const logs = [];
  const capLog = {
    log: (...a) => logs.push(a.join(' ')),
    error: (...a) => logs.push(a.join(' '))
  };

  // Run CLI backup
  const bakOut = await runBackup({
    env: {},
    cwd: workDir,
    now: () => new Date('2026-12-10T05:30:00.000Z'), // 14:30 JST
    store,
    root: '',
    log: capLog
  });
  assert.equal(bakOut.ok, true);
  assert.match(path.basename(bakOut.filePath), /^salon-backup-20261210-1430\.json$/);
  assert.ok(fs.existsSync(bakOut.filePath));

  // Modify store so there is a real diff (add extra doc & delete one reservation)
  const dump1 = store.dump();
  const firstResPath = Object.keys(dump1).find(p => p.startsWith('reservations/'));
  await store.runTransaction(async tx => {
    tx.delete(firstResPath);
    tx.set('reservations/extra-doc', { id: 'extra-doc', kind: 'reservation', status: 'confirmed' });
  });

  // Dry-run restore (NO --yes): MUST NOT write a single document or create before-restore file!
  const commitsBeforeDry = store.stats.commits;
  const dryOut = await runRestore({
    args: [bakOut.filePath],
    env: {},
    cwd: workDir,
    now: () => new Date('2026-12-10T06:00:00.000Z'),
    store,
    root: '',
    log: capLog
  });
  assert.equal(dryOut.ok, true);
  assert.equal(dryOut.dryRun, true);
  assert.equal(dryOut.plan.toCreate.length, 1);
  assert.equal(dryOut.plan.toDelete.length, 1);
  assert.equal(store.stats.commits, commitsBeforeDry, 'dry-run must NOT commit any transaction');
  assert.equal(fs.readdirSync(path.join(workDir, 'backups')).filter(f => f.startsWith('before-restore-')).length, 0);

  // Real restore (--yes): creates before-restore-YYYYMMDD-HHmm.json and restores exact state!
  const realOut = await runRestore({
    args: [bakOut.filePath, '--yes'],
    env: {},
    cwd: workDir,
    now: () => new Date('2026-12-10T06:00:00.000Z'), // 15:00 JST
    store,
    root: '',
    log: capLog
  });
  assert.equal(realOut.ok, true);
  assert.equal(realOut.dryRun, false);
  assert.match(path.basename(realOut.beforeRestorePath), /^before-restore-20261210-1500\.json$/);
  assert.ok(fs.existsSync(realOut.beforeRestorePath));
  const beforeData = JSON.parse(fs.readFileSync(realOut.beforeRestorePath, 'utf8'));
  assert.ok(beforeData.docs['reservations/extra-doc'], 'before-restore snapshot must capture pre-restore state');
  assert.equal((await store.get('reservations/extra-doc')).exists, false, 'extra doc must be deleted after restore');
  assert.equal((await store.get(firstResPath)).exists, true, 'deleted reservation must be restored');

  // Verify ZERO PII in all backup & restore logs!
  const logText = logs.join('\n');
  for (const needle of ['極秘 顧客名', '09087654321', 'secret.cli@example.invalid', USER_A]) {
    assert.equal(logText.includes(needle), false, `PII leaked in backup/restore log: ${needle}`);
  }

  // Simulated mid-batch crash & resume on applyRestore
  let commits = 0;
  let shouldFail = true;
  const crashStore = createMemoryStore({
    hooks: {
      beforeCommit: async () => {
        commits++;
        if (shouldFail && commits === 2) throw new Error('simulated_restore_crash');
      }
    }
  });
  await assert.rejects(
    applyRestore({ store: crashStore, backup: bakOut.backup, batchSize: 2 }),
    /simulated_restore_crash/
  );
  // Partially written -> retry with same backup finishes cleanly!
  shouldFail = false;
  const resumed = await applyRestore({ store: crashStore, backup: bakOut.backup, batchSize: 2 });
  assert.equal(resumed.ok, true);
  assert.ok(resumed.unchanged >= 2, 'already-written batch should be skipped on resume');
  assert.deepEqual(crashStore.dump(), bakOut.backup.docs);
});

test('validation rejects broken JSON, wrong format, unsupported version, excluded paths, and root mismatch (unless --root-mismatch-ok)', async () => {
  const validBackup = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: '2026-12-10T00:00:00.000Z',
    root: 'salons/salon-a',
    counts: { settings: 1 },
    docs: { 'settings/specialDays': { days: {} } }
  };

  assert.equal(validateBackup('{not valid json').code, 'invalid_json');
  assert.equal(validateBackup(JSON.stringify({ ...validBackup, format: 'other-app' }), { expectedRoot: 'salons/salon-a' }).code, 'invalid_format');
  assert.equal(validateBackup(JSON.stringify({ ...validBackup, version: 2 }), { expectedRoot: 'salons/salon-a' }).code, 'unsupported_version');
  assert.equal(validateBackup(JSON.stringify({
    ...validBackup,
    docs: { 'adminSessions/abc': { label: 'iPhone' } }
  }), { expectedRoot: 'salons/salon-a' }).code, 'invalid_document');

  // Different root -> rejected by default, accepted with allowRootMismatch: true
  const mismatch = validateBackup(JSON.stringify(validBackup), { expectedRoot: 'salons/salon-b' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'root_mismatch');

  const allowed = validateBackup(JSON.stringify(validBackup), { expectedRoot: 'salons/salon-b', allowRootMismatch: true });
  assert.equal(allowed.ok, true);

  // Firestore store adapter round-trip with root prefix
  const db = fakeFirestore();
  const fsStore = createFirestoreStore({ db, root: 'salons/salon-a' });
  await fsStore.runTransaction(async tx => {
    tx.set('settings/specialDays', { days: { '2026-12-31': { closed: true } } });
    tx.set('customers/c1', { id: 'c1', name: 'FS テスト', phone: '09000001111' });
  });
  const fsBak = await exportBackup({ store: fsStore, root: 'salons/salon-a', now: () => new Date('2026-12-10T00:00:00.000Z') });
  assert.equal(fsBak.root, 'salons/salon-a');
  assert.equal(fsBak.counts.customers, 1);

  // Restore into a fresh Firestore root (salons/salon-b) with --root-mismatch-ok via runRestore
  const workDir = tmpDir('salon-fs-res-');
  const bakFile = path.join(workDir, 'fs-bak.json');
  fs.writeFileSync(bakFile, JSON.stringify(fsBak));
  const db2 = fakeFirestore();
  const fsStore2 = createFirestoreStore({ db: db2, root: 'salons/salon-b' });
  const silent = { log() {}, error() {} };

  // Without --root-mismatch-ok -> refused!
  const refused = await runRestore({
    args: [bakFile, '--yes'],
    cwd: workDir,
    store: fsStore2,
    root: 'salons/salon-b',
    mode: 'firestore',
    log: silent
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'root_mismatch');
  assert.equal(db2.docs.size, 0);

  // With --root-mismatch-ok --yes -> succeeds!
  const okFs = await runRestore({
    args: [bakFile, '--yes', '--root-mismatch-ok'],
    cwd: workDir,
    store: fsStore2,
    root: 'salons/salon-b',
    mode: 'firestore',
    log: silent
  });
  assert.equal(okFs.ok, true);
  assert.ok(db2.docs.has('salons/salon-b/customers/c1'));
  assert.ok(db2.docs.has('salons/salon-b/settings/specialDays'));
});

test('GET /api/admin/backup enforces owner auth, cross-origin protection, headers, settings/backupInfo, and 1-per-minute rate limit', async t => {
  const s = await startServer({ nowIso: '2026-12-10T03:15:00.000Z' }); // 12:15 JST
  t.after(s.close);

  // Seed one reservation so backup is non-empty
  await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-12', time: '11:00', customer: { name: 'DL テスト', phone: '09022223333' } }
  });

  // 1) Unauthenticated -> 401
  assert.equal((await s.call('/api/admin/backup')).status, 401);
  assert.equal((await s.call('/api/admin/backup', { headers: { Authorization: 'Bearer wrong-token-00000000' } })).status, 401);

  // 2) Login via passphrase cookie
  const login = await s.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  // Cross-origin Origin / Referer / Sec-Fetch-Site -> 403 invalid_origin
  const crossOrigin = await s.call('/api/admin/backup', { headers: { Cookie: cookie, Origin: 'https://evil.example' } });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.body.code, 'invalid_origin');

  const crossRef = await s.call('/api/admin/backup', { headers: { Cookie: cookie, Referer: 'https://evil.example/steal.html' } });
  assert.equal(crossRef.status, 403);
  assert.equal(crossRef.body.code, 'invalid_origin');

  const crossSite = await s.call('/api/admin/backup', { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.body.code, 'invalid_origin');

  // 3) Before download, /api/admin/settings shows backupInfo.lastDownloadedAt = null
  const stBefore = await s.call('/api/admin/settings', { headers: { Cookie: cookie } });
  assert.equal(stBefore.status, 200);
  assert.equal(stBefore.body.backupInfo.lastDownloadedAt, null);

  // 4) Valid same-origin Cookie download -> 200 with attachment & no-store headers!
  const dl1 = await s.call('/api/admin/backup', {
    headers: { Cookie: cookie, Origin: 'https://booking.example', 'Sec-Fetch-Site': 'same-origin' }
  });
  assert.equal(dl1.status, 200);
  assert.equal(dl1.headers.get('cache-control'), 'no-store');
  assert.equal(dl1.headers.get('content-disposition'), 'attachment; filename="salon-backup-20261210-1215.json"');
  assert.equal(dl1.body.format, BACKUP_FORMAT);
  assert.equal(dl1.body.version, BACKUP_VERSION);
  assert.equal(dl1.body.counts.reservations, 1);
  // Active admin session MUST NOT appear in backup!
  assert.equal(Object.keys(dl1.body.docs).some(k => k.startsWith('adminSessions/')), false);

  // settings/backupInfo records ONLY lastDownloadedAt (no PII)
  const infoDoc = (await s.store.get(BACKUP_INFO_PATH)).data;
  assert.deepEqual(infoDoc, { lastDownloadedAt: '2026-12-10T03:15:00.000Z' });
  const stAfter = await s.call('/api/admin/settings', { headers: ADMIN_HDR });
  assert.equal(stAfter.body.backupInfo.lastDownloadedAt, '2026-12-10T03:15:00.000Z');

  // 5) Rate limit: 2nd download within 1 minute (59s later) -> 429!
  s.setNow('2026-12-10T03:15:59.000Z');
  const dl2 = await s.call('/api/admin/backup', { headers: ADMIN_HDR });
  assert.equal(dl2.status, 429);
  assert.equal(dl2.body.code, 'backup_rate_limited');
  assert.ok(Number(dl2.headers.get('retry-after')) >= 1);

  // 6) After 60 seconds -> 200 succeeds again!
  s.setNow('2026-12-10T03:16:00.000Z');
  const dl3 = await s.call('/api/admin/backup', { headers: ADMIN_HDR });
  assert.equal(dl3.status, 200);
  assert.equal(dl3.headers.get('content-disposition'), 'attachment; filename="salon-backup-20261210-1216.json"');
});

test('admin.html backup UI, .gitignore, and package.json scripts obey all requirements and safety rules', () => {
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/admin.html'), 'utf8');
  assert.doesNotMatch(html, /\binnerHTML\b/);
  assert.doesNotMatch(html, /\b(window\.)?(confirm|alert)\s*\(/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /type\s*=\s*["']?number["']?/i);

  for (const text of [
    'バックアップをダウンロード',
    'お客様の個人情報が入っています。人に送らない・共有フォルダに置かないでください',
    '月に1回はダウンロードしておくと安心です',
    '最後にダウンロードした日時',
    '/api/admin/backup'
  ]) {
    assert.ok(html.includes(text), `admin.html should include: ${text}`);
  }
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new vm.Script(m[1]));

  const gitignore = fs.readFileSync(path.join(__dirname, '../.gitignore'), 'utf8');
  assert.match(gitignore, /^backups\/$/m);

  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  assert.equal(pkg.scripts.backup, 'node scripts/backup.cjs');
  assert.equal(pkg.scripts.restore, 'node scripts/restore.cjs');
});
