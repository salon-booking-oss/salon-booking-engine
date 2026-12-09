'use strict';
// Settings pasted with the AI template's brackets (LIFF_ID=（2000000000-AbCdEfGh）) used to break the AI受付
// ("Cannot convert argument to a ByteString ... 65288") and leave the LINE button stuck. Now they are cleaned at start.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkEnv } = require('../examples/line-booking/env-check.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const LIFF = '2000000000-AbCdEfGh';
const KEY = 'sk-proj-dummy-key';

test('brackets, quotes and spaces around keys and ids are removed and named in the log, values are not logged', () => {
  const { env, notices, warnings } = checkEnv({
    LIFF_ID: `（${LIFF}）`, OPENAI_API_KEY: `「${KEY}」`, ANTHROPIC_API_KEY: ` <sk-ant-abc> `, LINE_CHANNEL_SECRET: '　abc123　',
    GEMINI_API_KEY: '"AIzaTest"', CANCEL_SECRET: 'c'.repeat(40), SALON_CONFIG: '（そのまま）.json'
  });
  assert.equal(env.LIFF_ID, LIFF);
  assert.equal(env.OPENAI_API_KEY, KEY);
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-abc');
  assert.equal(env.LINE_CHANNEL_SECRET, 'abc123');
  assert.equal(env.GEMINI_API_KEY, 'AIzaTest');
  assert.equal(env.CANCEL_SECRET, 'c'.repeat(40));
  assert.equal(env.SALON_CONFIG, '（そのまま）.json', 'paths are not touched');
  assert.ok(notices.some(n => n.startsWith('LIFF_ID の前後にあった （ ） を外しました')), notices.join('\n'));
  assert.ok(notices.some(n => n.startsWith('LINE_CHANNEL_SECRET の前後にあった 全角空白 を外しました')));
  assert.equal(notices.length, 5);
  assert.deepEqual(warnings, []);
  const all = notices.join('\n');
  for (const secret of [LIFF, KEY, 'sk-ant-abc', 'abc123', 'AIzaTest']) assert.ok(!all.includes(secret), 'value leaked: ' + secret);
});

test('clean values give no notice and no warning; the input object is not changed', () => {
  const input = { LIFF_ID: LIFF, OPENAI_API_KEY: KEY, LINE_LOGIN_CHANNEL_ID: '1000000000', OWNER_LINE_USER_ID: 'U' + 'a'.repeat(32),
    GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop', OWNER_EMAIL: 'owner@example.invalid', PORT: '8080' };
  const r = checkEnv(input);
  assert.deepEqual(r.notices, []);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.env, input);
  const raw = { LIFF_ID: `（${LIFF}）` };
  checkEnv(raw);
  assert.equal(raw.LIFF_ID, `（${LIFF}）`);
});

test('what cannot be fixed safely is explained in Japanese, without the value', () => {
  const { env, warnings } = checkEnv({
    OPENAI_API_KEY: 'sk-sk-proj-abcdef', ANTHROPIC_API_KEY: 'sk-ant-sk-ant-xyz', GEMINI_API_KEY: '（ここにAPIキー）',
    LIFF_ID: 'ここにLIFF_ID', LINE_LOGIN_CHANNEL_ID: '12345abc', GMAIL_APP_PASSWORD: 'mypassword', ADMIN_TOKEN: 'abc def', LINE_CHANNEL_SECRET: '（）'
  });
  const has = (key, word) => assert.ok(warnings.some(w => w.startsWith(key) && w.includes(word)), `${key}: ${word}\n${warnings.join('\n')}`);
  has('OPENAI_API_KEY', 'sk-sk-');
  has('ANTHROPIC_API_KEY', 'sk-sk-');
  has('GEMINI_API_KEY', '日本語');
  assert.equal(env.GEMINI_API_KEY, 'ここにAPIキー', 'brackets are still taken off');
  has('LIFF_ID', '日本語');
  has('LINE_LOGIN_CHANNEL_ID', '数字だけ');
  has('GMAIL_APP_PASSWORD', '英字16文字');
  has('ADMIN_TOKEN', '空白');
  has('LINE_CHANNEL_SECRET', '空です');
  for (const v of ['abcdef', 'xyz', 'mypassword', 'abc def']) assert.ok(!warnings.join('\n').includes(v));
});

test('server: a bracketed LIFF_ID reaches the page clean, and a bracketed OpenAI key is sent clean (no ByteString error)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-'));
  const cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...sample, features: { ...(sample.features || {}), aiReception: true }, ai: { provider: 'openai', model: 'gpt-5.6-luna' } }));
  const logs = [];
  const sentKeys = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).includes('openai')) sentKeys.push(opts.headers.Authorization);
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const app = createApp({
    env: { CANCEL_SECRET: 'c'.repeat(40), SALON_CONFIG: cfg, LIFF_ID: `（${LIFF}）`, OPENAI_API_KEY: `（${KEY}）`,
      LINE_CHANNEL_SECRET: 'line-secret', LINE_CHANNEL_ACCESS_TOKEN: 'token' },
    fetchImpl, log: { error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) }
  });
  t.after(() => app.server.close());
  assert.ok(app.reception, 'AI受付 is on');
  assert.ok(logs.some(l => l.includes('LIFF_ID の前後にあった （ ） を外しました')), logs.join('\n'));
  assert.ok(logs.some(l => l.includes('OPENAI_API_KEY の前後にあった')));
  assert.ok(!logs.join('\n').includes(KEY) && !logs.join('\n').includes(LIFF));

  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${app.server.address().port}/config.js`);
  const js = await res.text();
  assert.ok(js.includes(JSON.stringify(LIFF)), js);
  assert.ok(!js.includes('（'));

  await app.reception.respond({ userId: 'U' + 'a'.repeat(32), text: 'こんにちは', eventId: 'e1' }).catch(() => {});
  assert.ok(sentKeys.length >= 1, 'the AI was called');
  for (const h of sentKeys) assert.equal(h, 'Bearer ' + KEY);
});
