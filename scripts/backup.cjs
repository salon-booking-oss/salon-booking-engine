'use strict';
// CLI backup: saves all salon store data into backups/salon-backup-YYYYMMDD-HHmm.json.
// Reads FIRESTORE_ROOT / DATA_FILE / SALON_CONFIG from environment (and examples/line-booking/.env).
// Logs only file path and document counts — never any customer PII.

const fs = require('node:fs');
const path = require('node:path');
const {
  exportBackup,
  backupFilename,
  loadEnvFile,
  resolveSalonConfig,
  openCliStore,
  uniqueFilePath,
  formatCountsLine
} = require('./backup-lib.cjs');

async function runBackup({
  env = process.env,
  cwd = process.cwd(),
  now = () => new Date(),
  firestoreDb = null,
  store: injectedStore = null,
  root: injectedRoot = null,
  log = console
} = {}) {
  const cfg = resolveSalonConfig(env);
  const tz = cfg?.salon?.timeZone || 'Asia/Tokyo';
  const opened = injectedStore
    ? { mode: injectedRoot ? 'firestore' : 'memory', root: injectedRoot || '', store: injectedStore }
    : openCliStore({ env, firestoreDb });

  const nowDate = now();
  const backup = await exportBackup({ store: opened.store, root: opened.root, now: () => nowDate, env });
  const backupsDir = path.resolve(cwd, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  const filename = backupFilename(nowDate, tz, 'salon-backup');
  const outPath = uniqueFilePath(backupsDir, filename);
  fs.writeFileSync(outPath, JSON.stringify(backup, null, 2), { mode: 0o600 });

  const total = Object.keys(backup.docs).length;
  log.log(`バックアップを保存しました: ${outPath}`);
  log.log(`合計 ${total}件（${formatCountsLine(backup.counts)}）`);
  log.log('※ お客様の個人情報が入っています。人に送らない・共有フォルダに置かないでください。');
  return { ok: true, filePath: outPath, backup, total };
}

if (require.main === module) {
  loadEnvFile(path.resolve(__dirname, '../examples/line-booking/.env'));
  runBackup().catch(err => {
    console.error('バックアップに失敗しました:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { runBackup };
