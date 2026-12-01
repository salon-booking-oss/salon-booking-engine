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
  const ng = spawnSync(process.execPath, [script, __filename], { encoding: 'utf8' });
  assert.equal(ng.status, 1);
  assert.match(ng.stderr, /NG: JSONとして読めません/);
});
