'use strict';
// Shared backup & restore engine for salon-booking-engine (memory store & Firestore store).
//
// - Exports all salon data collections into one JSON envelope (format: "salon-booking-backup", version: 1).
// - Excludes adminSessions/ (active login sessions) and operations/ older than 30 days.
// - Strips any secret/credential keys or env secret values if ever found in a document.
// - Validates backup files strictly (JSON, format, version, root match, collection/path hygiene).
// - Restores in bounded transactional batches (safe for Firestore's 500-write limit) and deletes
//   extra documents not present in the backup so the store matches the backup exactly.
//   Re-running after a mid-way crash skips already-matching documents and finishes cleanly.

const fs = require('node:fs');
const path = require('node:path');
const T = require('../src/time.cjs');
const { canonical } = require('../src/booking.cjs');

const BACKUP_FORMAT = 'salon-booking-backup';
const BACKUP_VERSION = 1;
const OPERATIONS_RETENTION_DAYS = 30;
const OPERATIONS_RETENTION_MS = OPERATIONS_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const BACKUP_INFO_PATH = 'settings/backupInfo';
const BACKUP_COOLDOWN_MS = 60 * 1000;
const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 200;

// Every store collection backed up by exportBackup / managed by restore.
const BACKUP_COLLECTIONS = Object.freeze([
  'reservations',
  'days',
  'customers',
  'lineLinks',
  'settings',
  'notifications',
  'conversations',
  'deletions',
  'limits',
  'aiUsage',
  'operations',
  'adminLogin',
  'reviewRequests',
  'retail',
  'retailOrders',
  'retailBuyers'
]);

// Store collections intentionally excluded from backups and untouched by restore.
// retailImages: product photos (large; the salon can upload them again), so backups stay small.
const EXCLUDED_COLLECTIONS = Object.freeze([
  'adminSessions',
  'retailImages'
]);

const BACKUP_COLLECTION_SET = new Set(BACKUP_COLLECTIONS);
const EXCLUDED_COLLECTION_SET = new Set(EXCLUDED_COLLECTIONS);

const SECRET_ENV_NAMES = Object.freeze([
  'ADMIN_TOKEN',
  'ADMIN_PASSWORD',
  'CANCEL_SECRET',
  'SCHEDULER_TOKEN',
  'LINE_CHANNEL_SECRET',
  'LINE_CHANNEL_ACCESS_TOKEN',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'GMAIL_APP_PASSWORD'
]);

const SECRET_KEY_RE = /^(admin_?token|admin_?password|cancel_?secret|scheduler_?token|line_?channel_?secret|line_?channel_?access_?token|anthropic_?api_?key|gemini_?api_?key|openai_?api_?key|gmail_?app_?password|api_?key|secret_?key|private_?key|client_?secret|access_?token|password)$/i;

function normalizeRoot(root) {
  return String(root || '').trim().replace(/^\/+|\/+$/g, '');
}

function formatBackupTimestamp(nowDate = new Date(), timeZone = 'Asia/Tokyo') {
  const c = T.clockIn(timeZone || 'Asia/Tokyo', nowDate);
  return c.date.replace(/-/g, '') + '-' + c.time.replace(':', '');
}

function backupFilename(nowDate = new Date(), timeZone = 'Asia/Tokyo', prefix = 'salon-backup') {
  return `${prefix}-${formatBackupTimestamp(nowDate, timeZone)}.json`;
}

function collectSecretValues(env) {
  if (!env || typeof env !== 'object') return [];
  const out = [];
  for (const k of SECRET_ENV_NAMES) {
    const v = env[k];
    if (typeof v === 'string' && v.trim().length >= 8) out.push(v.trim());
  }
  return out;
}

function scrubSecrets(value, secretValues = []) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    for (const s of secretValues) {
      if (value === s) return undefined;
    }
    return value;
  }
  if (Array.isArray(value)) {
    const arr = [];
    for (const item of value) {
      const cleaned = scrubSecrets(item, secretValues);
      if (cleaned !== undefined) arr.push(cleaned);
    }
    return arr;
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) continue;
      const cleaned = scrubSecrets(v, secretValues);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return value;
}

function isValidDocPath(docPath) {
  if (typeof docPath !== 'string') return false;
  const parts = docPath.split('/');
  if (parts.length !== 2) return false;
  const [col, id] = parts;
  if (!col || !id) return false;
  if (id === '.' || id === '..' || id.includes('\\') || id.includes('\0')) return false;
  if (EXCLUDED_COLLECTION_SET.has(col)) return false;
  return BACKUP_COLLECTION_SET.has(col);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Export all supported collections from store into a backup JSON object.
async function exportBackup({ store, root = '', now = () => new Date(), env = null } = {}) {
  if (!store || typeof store.list !== 'function') throw new Error('store_required');
  const nowDate = now();
  const nowMs = nowDate.getTime();
  const opCutoffMs = nowMs - OPERATIONS_RETENTION_MS;
  const secretValues = collectSecretValues(env);

  const lists = await Promise.all(BACKUP_COLLECTIONS.map(col => store.list(col + '/')));
  const counts = {};
  const entries = [];

  for (let i = 0; i < BACKUP_COLLECTIONS.length; i++) {
    const col = BACKUP_COLLECTIONS[i];
    let n = 0;
    for (const item of lists[i]) {
      if (!item || !isValidDocPath(item.path)) continue;
      if (col === 'operations') {
        const atMs = item.data && typeof item.data.at === 'string' ? Date.parse(item.data.at) : NaN;
        if (Number.isFinite(atMs) && atMs < opCutoffMs) continue;
      }
      const cleaned = scrubSecrets(item.data, secretValues);
      if (!isPlainObject(cleaned)) continue;
      entries.push([item.path, cleaned]);
      n++;
    }
    counts[col] = n;
  }

  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const docs = Object.fromEntries(entries);

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: nowDate.toISOString(),
    root: normalizeRoot(root),
    counts,
    docs
  };
}

// Validate a parsed or raw JSON backup string before previewing or restoring.
function validateBackup(raw, { expectedRoot = '', allowRootMismatch = false } = {}) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch (_) {
      return { ok: false, code: 'invalid_json', message: 'バックアップファイルが壊れています（JSONとして読み込めません）。' };
    }
  }
  if (!isPlainObject(obj)) {
    return { ok: false, code: 'invalid_format', message: 'バックアップファイルの形式が正しくありません。' };
  }
  if (obj.format !== BACKUP_FORMAT) {
    return { ok: false, code: 'invalid_format', message: `別の形式のファイルです（format は "${BACKUP_FORMAT}" である必要があります）。` };
  }
  if (obj.version !== BACKUP_VERSION) {
    return { ok: false, code: 'unsupported_version', message: `対応していないバックアップバージョンです（version: ${obj.version}）。` };
  }
  if (typeof obj.createdAt !== 'string' || !Number.isFinite(Date.parse(obj.createdAt))) {
    return { ok: false, code: 'invalid_format', message: 'バックアップの作成日時（createdAt）が正しくありません。' };
  }
  if (!isPlainObject(obj.docs)) {
    return { ok: false, code: 'invalid_format', message: 'バックアップに docs が含まれていません。' };
  }
  if (obj.counts !== undefined && !isPlainObject(obj.counts)) {
    return { ok: false, code: 'invalid_format', message: 'バックアップの counts の形式が正しくありません。' };
  }

  const backupRoot = normalizeRoot(obj.root);
  const targetRoot = normalizeRoot(expectedRoot);
  if (!allowRootMismatch && backupRoot !== targetRoot) {
    return {
      ok: false,
      code: 'root_mismatch',
      backupRoot,
      targetRoot,
      message: `別の店舗（root）のバックアップです（ファイル: "${backupRoot || '(なし)'}" / 戻し先: "${targetRoot || '(なし)'}"）。意図して戻す場合は --root-mismatch-ok を付けてください。`
    };
  }

  const counts = Object.fromEntries(BACKUP_COLLECTIONS.map(c => [c, 0]));
  const docPaths = Object.keys(obj.docs).sort();
  for (const p of docPaths) {
    if (!isValidDocPath(p)) {
      return { ok: false, code: 'invalid_document', message: `対象外または不正な文書パスが含まれています: ${p}` };
    }
    if (!isPlainObject(obj.docs[p])) {
      return { ok: false, code: 'invalid_document', message: `文書の内容がオブジェクトではありません: ${p}` };
    }
    const col = p.split('/')[0];
    counts[col] = (counts[col] || 0) + 1;
  }

  return {
    ok: true,
    backup: {
      format: obj.format,
      version: obj.version,
      createdAt: obj.createdAt,
      root: backupRoot,
      counts,
      docs: obj.docs
    },
    counts,
    totalDocs: docPaths.length
  };
}

// Compute the exact diff between backup and current store state without writing anything.
async function planRestore({ store, backup } = {}) {
  if (!store || typeof store.list !== 'function') throw new Error('store_required');
  const lists = await Promise.all(BACKUP_COLLECTIONS.map(col => store.list(col + '/')));
  const currentDocs = new Map();
  const currentCounts = {};
  for (let i = 0; i < BACKUP_COLLECTIONS.length; i++) {
    const col = BACKUP_COLLECTIONS[i];
    currentCounts[col] = lists[i].length;
    for (const item of lists[i]) {
      if (item && item.path) currentDocs.set(item.path, item.data);
    }
  }

  const backupPaths = Object.keys(backup.docs).sort();
  const backupSet = new Set(backupPaths);
  const toCreate = [];
  const toUpdate = [];
  const unchanged = [];
  const toDelete = [];

  for (const p of backupPaths) {
    if (!currentDocs.has(p)) {
      toCreate.push(p);
    } else if (canonical(currentDocs.get(p)) !== canonical(backup.docs[p])) {
      toUpdate.push(p);
    } else {
      unchanged.push(p);
    }
  }
  for (const p of [...currentDocs.keys()].sort()) {
    if (!backupSet.has(p)) toDelete.push(p);
  }

  const backupCounts = Object.fromEntries(BACKUP_COLLECTIONS.map(c => [c, 0]));
  for (const p of backupPaths) {
    const col = p.split('/')[0];
    backupCounts[col] = (backupCounts[col] || 0) + 1;
  }

  return {
    backupCounts,
    currentCounts,
    totalInBackup: backupPaths.length,
    totalInCurrent: currentDocs.size,
    toCreate,
    toUpdate,
    unchanged,
    toDelete,
    totalChanges: toCreate.length + toUpdate.length + toDelete.length
  };
}

// Apply a validated backup to store in bounded transactional batches.
// Naturally resumable: re-running after an interruption skips already-identical documents.
async function applyRestore({ store, backup, batchSize = DEFAULT_BATCH_SIZE } = {}) {
  if (!store || typeof store.runTransaction !== 'function') throw new Error('store_required');
  const chunkSize = Math.min(Math.max(Math.floor(Number(batchSize) || DEFAULT_BATCH_SIZE), 1), MAX_BATCH_SIZE);
  const plan = await planRestore({ store, backup });

  const writes = [...plan.toCreate, ...plan.toUpdate];
  let written = 0;
  for (let i = 0; i < writes.length; i += chunkSize) {
    const chunk = writes.slice(i, i + chunkSize);
    await store.runTransaction(async tx => {
      for (const p of chunk) {
        tx.set(p, JSON.parse(JSON.stringify(backup.docs[p])));
      }
    });
    written += chunk.length;
  }

  let deleted = 0;
  for (let i = 0; i < plan.toDelete.length; i += chunkSize) {
    const chunk = plan.toDelete.slice(i, i + chunkSize);
    await store.runTransaction(async tx => {
      for (const p of chunk) {
        tx.delete(p);
      }
    });
    deleted += chunk.length;
  }

  return {
    ok: true,
    written,
    created: plan.toCreate.length,
    updated: plan.toUpdate.length,
    unchanged: plan.unchanged.length,
    deleted,
    totalInBackup: plan.totalInBackup,
    backupCounts: plan.backupCounts
  };
}

// Helpers shared by CLI scripts (scripts/backup.cjs and scripts/restore.cjs).
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

function resolveSalonConfig(env = process.env, serverDir = path.resolve(__dirname, '../examples/line-booking')) {
  const rawPath = env.SALON_CONFIG || '../sample-salon/config.json';
  const candidate = path.isAbsolute(rawPath)
    ? rawPath
    : (fs.existsSync(path.resolve(process.cwd(), rawPath))
      ? path.resolve(process.cwd(), rawPath)
      : path.resolve(serverDir, rawPath));
  if (!fs.existsSync(candidate)) return { salon: { timeZone: 'Asia/Tokyo' } };
  try {
    return JSON.parse(fs.readFileSync(candidate, 'utf8'));
  } catch (_) {
    return { salon: { timeZone: 'Asia/Tokyo' } };
  }
}

function openCliStore({ env = process.env, firestoreDb = null, serverDir = path.resolve(__dirname, '../examples/line-booking') } = {}) {
  const { createMemoryStore, createFirestoreStore } = require('../src/index.cjs');
  const root = normalizeRoot(env.FIRESTORE_ROOT);
  if (root) {
    let db = firestoreDb;
    if (!db) {
      const { initializeApp, getApps } = require('firebase-admin/app');
      const { getFirestore } = require('firebase-admin/firestore');
      if (!getApps().length) initializeApp();
      db = getFirestore();
    }
    return {
      mode: 'firestore',
      root,
      store: createFirestoreStore({ db, root }),
      save: () => {}
    };
  }
  if (env.DATA_FILE) {
    const dataFile = path.isAbsolute(env.DATA_FILE)
      ? env.DATA_FILE
      : path.resolve(serverDir, env.DATA_FILE);
    const store = createMemoryStore();
    if (fs.existsSync(dataFile)) {
      store.load(JSON.parse(fs.readFileSync(dataFile, 'utf8')));
    }
    return {
      mode: 'file',
      root: '',
      dataFile,
      store,
      save: () => {
        fs.mkdirSync(path.dirname(dataFile), { recursive: true });
        fs.writeFileSync(dataFile, JSON.stringify(store.dump(), null, 1), { mode: 0o600 });
      }
    };
  }
  throw new Error('FIRESTORE_ROOT または DATA_FILE が設定されていません（examples/line-booking/.env または環境変数を確認してください）。');
}

function uniqueFilePath(dir, filename) {
  const full = path.join(dir, filename);
  if (!fs.existsSync(full)) return full;
  const ext = path.extname(filename);
  const base = filename.slice(0, -ext.length);
  for (let n = 2; n < 1000; n++) {
    const cand = path.join(dir, `${base}-${n}${ext}`);
    if (!fs.existsSync(cand)) return cand;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

function formatCountsLine(counts) {
  return BACKUP_COLLECTIONS
    .filter(c => (counts[c] || 0) > 0)
    .map(c => `${c}: ${counts[c]}件`)
    .join(', ') || '0件';
}

module.exports = {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  OPERATIONS_RETENTION_DAYS,
  OPERATIONS_RETENTION_MS,
  BACKUP_INFO_PATH,
  BACKUP_COOLDOWN_MS,
  DEFAULT_BATCH_SIZE,
  MAX_BATCH_SIZE,
  BACKUP_COLLECTIONS,
  EXCLUDED_COLLECTIONS,
  SECRET_ENV_NAMES,
  normalizeRoot,
  formatBackupTimestamp,
  backupFilename,
  scrubSecrets,
  isValidDocPath,
  exportBackup,
  validateBackup,
  planRestore,
  applyRestore,
  loadEnvFile,
  resolveSalonConfig,
  openCliStore,
  uniqueFilePath,
  formatCountsLine
};
