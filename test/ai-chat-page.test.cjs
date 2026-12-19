'use strict';
// AI受付 on the chat page (public/ai.html → POST /api/ai/chat) and ai.talk false (the LINE talk is left to the salon).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig } = require('../src/index.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const LINE_SECRET = 'line-chat-secret-0123456789';
const USER = 'U' + 'd'.repeat(32);

function tmpConfig(obj) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'salon-chat-')), 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}
function fakeAi(texts) {
  const calls = [];
  return { calls, beta: { messages: { create: async req => { calls.push(req); return { stop_reason: 'end_turn', content: [{ type: 'text', text: texts.shift() || 'ok' }] }; } } } };
}
async function start(t, { ai = {}, aiReception = true, client }) {
  const replies = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).includes('/oauth2/v2.1/verify')) {
      const token = new URLSearchParams(opts.body).get('id_token');
      return token === 'good-token' ? { ok: true, status: 200, json: async () => ({ sub: USER }) } : { ok: false, status: 400, json: async () => ({}) };
    }
    if (String(url).endsWith('/message/reply')) replies.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const app = createApp({
    env: {
      CANCEL_SECRET: 'f'.repeat(40), PUBLIC_URL: 'https://booking.example', LIFF_ID: '2000000000-AbCdEfGh', LINE_LOGIN_CHANNEL_ID: '2000000000',
      LINE_CHANNEL_SECRET: LINE_SECRET, LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access',
      SALON_CONFIG: tmpConfig({ ...sample, features: { ...sample.features, aiReception }, ai: { provider: 'anthropic', ...ai } })
    },
    fetchImpl, aiClient: client, now: () => new Date('2026-12-09T00:00:00.000Z'), log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => app.server.close(r)));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const chat = (body) => fetch(base + '/api/ai/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const webhook = async text => {
    const raw = JSON.stringify({ events: [{ type: 'message', webhookEventId: 'ev-' + Math.random(), replyToken: 'rt', source: { type: 'user', userId: USER }, message: { type: 'text', text } }] });
    const sig = crypto.createHmac('sha256', LINE_SECRET).update(raw).digest('base64');
    return fetch(base + '/api/line/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body: raw });
  };
  return { base, chat, webhook, replies };
}

test('config: ai.talk defaults to true, accepts false, rejects non-booleans', () => {
  assert.equal(normalizeConfig(sample).ai.talk, true);
  assert.equal(normalizeConfig({ ...sample, ai: { talk: false } }).ai.talk, false);
  assert.throws(() => normalizeConfig({ ...sample, ai: { talk: 'no' } }), /ai\.talk/);
});

test('chat page API: greeting, AI answer for the verified LINE user, bad token 403', async t => {
  const client = fakeAi(['こんにちは、ご用件をどうぞ']);
  const { chat } = await start(t, { client });
  const g = await (await chat({ lineIdToken: 'good-token', text: '' })).json();
  assert.equal(g.ok, true);
  assert.ok(g.quickReply.includes('予約する'));
  assert.equal(client.calls.length, 0, 'the greeting does not call the AI');
  const r = await (await chat({ lineIdToken: 'good-token', text: '空いてる日ある？' })).json();
  assert.equal(r.ok, true);
  assert.equal(r.text, 'こんにちは、ご用件をどうぞ');
  assert.equal(client.calls.length, 1);
  assert.equal((await chat({ lineIdToken: 'bad', text: 'hi' })).status, 403);
  assert.equal((await chat({ lineIdToken: 'good-token', text: 'あ'.repeat(501) })).status, 400);
});

test('chat page API: AI受付 OFF answers ai_off without calling the AI', async t => {
  const client = fakeAi([]);
  const { chat } = await start(t, { client, aiReception: false });
  const r = await (await chat({ lineIdToken: 'good-token', text: 'hi' })).json();
  assert.equal(r.code, 'ai_off');
  assert.equal(client.calls.length, 0);
});

test('ai.talk false: talk messages get no AI reply, the chat page still answers', async t => {
  const client = fakeAi(['画面での返事']);
  const { chat, webhook, replies } = await start(t, { client, ai: { talk: false } });
  const wh = await webhook('予約したい');
  assert.equal(wh.status, 200);
  assert.equal(replies.length, 0);
  assert.equal(client.calls.length, 0);
  const r = await (await chat({ lineIdToken: 'good-token', text: '予約したい' })).json();
  assert.equal(r.text, '画面での返事');
});

test('ai.talk true (default): the talk still gets the AI reply', async t => {
  const client = fakeAi(['トークでの返事']);
  const { webhook, replies } = await start(t, { client });
  assert.equal((await webhook('予約したい')).status, 200);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].messages[0].text, 'トークでの返事');
});

test('ai.html: served at the LIFF path /booking.html/ai, safe DOM only, script parses', async t => {
  const { base } = await start(t, { client: fakeAi([]) });
  const res = await fetch(base + '/booking.html/ai');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /\/api\/ai\/chat/);
  assert.doesNotMatch(html, /\binnerHTML\b/);
  assert.doesNotMatch(html, /\b(window\.)?(confirm|alert)\s*\(/);
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.doesNotThrow(() => new vm.Script(m[1]));
});
