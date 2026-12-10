'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const script = path.join(__dirname, '..', 'scripts', 'check-config.cjs');

test('check-config prints a summary for a good file and the problem for a bad one', () => {
  const ok = spawnSync(process.execPath, [script, path.join(__dirname, '..', 'examples', 'sample-salon', 'config.json')], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /OK: サンプル美容室/);
  assert.match(ok.stdout, /お客様への通知: LINE 送る/);
  assert.match(ok.stdout, /リマインド: 1日前の 19:00/);
  assert.match(ok.stdout, /1日の予約上限: 電話番号ごと 3件　メールごと 3件　全体 30件/);
  const ng = spawnSync(process.execPath, [script, __filename], { encoding: 'utf8' });
  assert.equal(ng.status, 1);
  assert.match(ng.stderr, /NG: JSONとして読めません/);
});
