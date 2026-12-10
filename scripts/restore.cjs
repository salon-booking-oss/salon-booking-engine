'use strict';
// CLI restore:
//   npm run restore -- <backup-file.json>             (dry-run: validates file & shows diff, writes nothing)
//   npm run restore -- <backup-file.json> --yes       (auto-saves before-restore backup, then restores exactly)
//   --root-mismatch-ok                                (allow restoring a backup from a different FIRESTORE_ROOT)
//
// Logs only file paths, counts, and status — never any customer PII.

const fs = require('node:fs');
const path = require('node:path');
const {
  exportBackup,
  validateBackup,
  planRestore,
  applyRestore,
  backupFilename,
  loadEnvFile,
  resolveSalonConfig,
  openCliStore,
  uniqueFilePath,
  formatCountsLine
} = require('./backup-lib.cjs');

function parseRestoreArgs(argv) {
  let file = null;
  let yes = false;
  let allowRootMismatch = false;
  let batchSize = undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes') yes = true;
    else if (a === '--root-mismatch-ok') allowRootMismatch = true;
    else if (a.startsWith('--batch-size=')) batchSize = Number(a.slice('--batch-size='.length));
    else if (a === '--batch-size' && argv[i + 1]) { batchSize = Number(argv[++i]); }
    else if (!a.startsWith('-') && !file) file = a;
  }
  return { file, yes, allowRootMismatch, batchSize };
}

async function runRestore({
  args = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  now = () => new Date(),
  firestoreDb = null,
  store: injectedStore = null,
  root: injectedRoot = null,
  save: injectedSave = null,
  mode: injectedMode = null,
  log = console
} = {}) {
  const opts = parseRestoreArgs(args);
  if (!opts.file) {
    log.error('使い方: npm run restore -- <バックアップファイル> [--yes] [--root-mismatch-ok]');
    return { ok: false, code: 'missing_file' };
  }
  const filePath = path.isAbsolute(opts.file) ? opts.file : path.resolve(cwd, opts.file);
  if (!fs.existsSync(filePath)) {
    log.error(`バックアップファイルが見つかりません: ${filePath}`);
    return { ok: false, code: 'file_not_found' };
  }

  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    log.error(`バックアップファイルを読み込めません: ${err.message}`);
    return { ok: false, code: 'read_failed' };
  }

  const cfg = resolveSalonConfig(env);
  const tz = cfg?.salon?.timeZone || 'Asia/Tokyo';
  const opened = injectedStore
    ? { mode: injectedMode || (injectedRoot ? 'firestore' : 'memory'), root: injectedRoot || '', store: injectedStore, save: injectedSave || (() => {}) }
    : openCliStore({ env, firestoreDb });

  const checked = validateBackup(raw, {
    expectedRoot: opened.root,
    allowRootMismatch: opts.allowRootMismatch
  });
  if (!checked.ok) {
    log.error(`バックアップファイルを拒否しました: ${checked.message}`);
    return { ok: false, code: checked.code, message: checked.message };
  }

  const backup = checked.backup;
  const plan = await planRestore({ store: opened.store, backup });

  log.log(`バックアップ検査: OK（作成日時: ${backup.createdAt} / root: ${backup.root || '(なし)'}）`);
  log.log(`バックアップ内の件数: 合計 ${plan.totalInBackup}件（${formatCountsLine(plan.backupCounts)}）`);
  log.log(`現在のデータ件数: 合計 ${plan.totalInCurrent}件（${formatCountsLine(plan.currentCounts)}）`);
  log.log(`差分: 追加 ${plan.toCreate.length}件 / 上書き ${plan.toUpdate.length}件 / 変更なし ${plan.unchanged.length}件 / 削除 ${plan.toDelete.length}件`);

  if (!opts.yes) {
    log.log('試し読みモードのため、データには何も書き込んでいません。');
    log.log('実際に戻すには --yes を付けて実行してください。');
    return { ok: true, dryRun: true, plan };
  }

  // Save automatic before-restore snapshot before writing anything.
  const nowDate = now();
  const beforeBackup = await exportBackup({ store: opened.store, root: opened.root, now: () => nowDate, env });
  const backupsDir = path.resolve(cwd, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  const beforePath = uniqueFilePath(backupsDir, backupFilename(nowDate, tz, 'before-restore'));
  fs.writeFileSync(beforePath, JSON.stringify(beforeBackup, null, 2), { mode: 0o600 });
  log.log(`戻す前のデータを保存しました: ${beforePath}`);

  const result = await applyRestore({ store: opened.store, backup, batchSize: opts.batchSize });
  opened.save();

  log.log(`戻し完了: 書き込み ${result.written}件（追加 ${result.created}件 / 上書き ${result.updated}件）・削除 ${result.deleted}件・変更なし ${result.unchanged}件`);
  if (opened.mode === 'file') {
    log.log('ローカルファイル（DATA_FILE）を使用しているため、サーバーを再起動して反映してください。');
  } else {
    log.log('設定の反映にサーバーの再起動は不要です（次のアクセスから反映されます）。');
  }

  return { ok: true, dryRun: false, beforeRestorePath: beforePath, result, plan };
}

if (require.main === module) {
  loadEnvFile(path.resolve(__dirname, '../examples/line-booking/.env'));
  runRestore().then(out => {
    if (!out.ok) process.exitCode = 1;
  }).catch(err => {
    console.error('戻し処理でエラーが発生しました:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { runRestore, parseRestoreArgs };
