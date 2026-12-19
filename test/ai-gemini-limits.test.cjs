'use strict';
// AI受付 on Gemini (fake HTTP) and the daily limits for public demos.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBookingService, createMemoryStore, normalizeConfig } = require('../src/index.cjs');
const { createReception, LIMIT_REPLY } = require('../src/ai/reception.cjs');
const { createGeminiClient, toGeminiSchema } = require('../src/ai/gemini.cjs');
const sample = require('../examples/sample-salon/config.json');

const cfg = { ...sample, features: { aiReception: true } };
function setup(at = '2026-11-30T00:00:00Z') {
  let instant = new Date(at);
  const store = createMemoryStore();
  const svc = createBookingService({ config: cfg, store, now: () => instant });
  return { svc, store, now: () => instant, setNow: iso => { instant = new Date(iso); } };
}

function fakeGemini(script) {
  const requests = [];
  let n = 0;
  const fetchImpl = async (url, opts) => {
    requests.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    const step = script[n++];
    if (!step) throw new Error('no more scripted turns');
    const data = typeof step === 'function' ? step(requests[requests.length - 1].body) : step;
    return { ok: !data.error, status: data.error ? data.error.code : 200, json: async () => data };
  };
  return { requests, fetchImpl };
}
const call = (name, args, sig) => ({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { id: 'fc-' + name, name, args }, ...(sig ? { thoughtSignature: sig } : {}) }] } }] });
const say = text => ({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text }] } }] });
const lastResponse = body => body.contents[body.contents.length - 1].parts[0].functionResponse;

test('config: provider and limits', () => {
  assert.deepEqual({ ...normalizeConfig(cfg).ai }, { provider: 'anthropic', model: 'claude-sonnet-5-5', dailyLimitPerUser: 0, dailyLimitTotal: 0, talk: true });
  const g = normalizeConfig({ ...cfg, ai: { provider: 'gemini', dailyLimitPerUser: 10 } }).ai;
  assert.equal(g.model, 'gemini-3.1-flash-lite');
  assert.equal(g.dailyLimitPerUser, 10);
  assert.throws(() => normalizeConfig({ ...cfg, ai: { provider: 'mistral' } }), /provider/);
  assert.throws(() => normalizeConfig({ ...cfg, ai: { provider: 'gemini', model: 'claude-sonnet-5-5' } }), /Gemini/);
  assert.throws(() => normalizeConfig({ ...cfg, ai: { dailyLimitPerUser: -1 } }), /dailyLimitPerUser/);
});

test('schema: Gemini gets no additionalProperties, and nullable fields become optional', () => {
  const s = toGeminiSchema({ type: 'object', properties: { a: { type: 'string' }, b: { type: ['array', 'null'], items: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'], additionalProperties: false } } }, required: ['a', 'b'], additionalProperties: false });
  assert.deepEqual(s, { type: 'object', properties: { a: { type: 'string' }, b: { type: 'array', items: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } } }, required: ['a'] });
});

test('Gemini: books after the customer answers, sends thought signatures and call ids back unchanged', async () => {
  const { svc, store, now } = setup();
  let proposalId;
  const g = fakeGemini([
    call('propose_booking', { menuIds: ['cut'], date: '2026-12-01', time: '11:00', name: '田中 一', phone: '080-3333-4444' }, 'SIG-A'),
    body => { const r = lastResponse(body); proposalId = r.response.result.proposalId; assert.equal(r.id, 'fc-propose_booking'); assert.equal(r.name, 'propose_booking');
      assert.equal(body.contents[1].parts[0].thoughtSignature, 'SIG-A', 'model turn sent back as received'); return say('この内容でよろしいですか？'); },
    () => call('create_booking', { proposalId }, 'SIG-B'),
    body => { assert.equal(lastResponse(body).response.result.ok, true); return say('ご予約を承りました。'); },
  ]);
  const client = createGeminiClient({ apiKey: 'test-gemini-key', fetchImpl: g.fetchImpl });
  const ai = createReception({ service: svc, store, client, model: 'gemini-3.1-flash-lite', now });
  const U = 'U' + '1'.repeat(32);
  assert.match(await ai.handle({ userId: U, text: '明日11時カット 田中一 080-3333-4444' }), /よろしいですか/);
  assert.match(await ai.handle({ userId: U, text: 'はい' }), /承りました/);
  const first = g.requests[0];
  assert.match(first.url, /\/models\/gemini-3\.1-flash-lite:generateContent$/);
  assert.equal(first.headers['x-goog-api-key'], 'test-gemini-key');
  assert.equal(JSON.stringify(first.body).includes('additionalProperties'), false);
  assert.match(first.body.systemInstruction.parts[0].text, /予約受付/);
  const res = (await store.list('reservations/')).map(x => x.data);
  assert.equal(res.length, 1);
  assert.equal(res[0].customer.lineUserId, U);
});

test('Gemini: errors and safety blocks', async () => {
  const { svc, store, now } = setup();
  const g = fakeGemini([{ candidates: [{ finishReason: 'SAFETY' }] }, { error: { code: 429, message: 'quota' } }]);
  const ai = createReception({ service: svc, store, client: createGeminiClient({ apiKey: 'k', fetchImpl: g.fetchImpl }), model: 'gemini-3.1-flash-lite', now });
  assert.match(await ai.handle({ userId: 'U' + '2'.repeat(32), text: '???' }), /お答えできません/);
  await assert.rejects(ai.handle({ userId: 'U' + '3'.repeat(32), text: 'hi' }), err => err.status === 429);
});

test('daily limits: per customer and in total, reset the next day', async () => {
  const { svc, store, now, setNow } = setup('2026-11-30T00:00:00Z');
  let calls = 0;
  const client = { beta: { messages: { create: async () => { calls++; return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'はい' }] }; } } } };
  const ai = createReception({ service: svc, store, client, now, dailyLimitPerUser: 2, dailyLimitTotal: 3 });
  const A = 'U' + 'a'.repeat(32), B = 'U' + 'b'.repeat(32);
  assert.equal(await ai.handle({ userId: A, text: '1' }), 'はい');
  assert.equal(await ai.handle({ userId: A, text: '2' }), 'はい');
  assert.equal(await ai.handle({ userId: A, text: '3' }), LIMIT_REPLY);
  assert.equal(await ai.handle({ userId: B, text: '1' }), 'はい');
  assert.equal(await ai.handle({ userId: B, text: '2' }), LIMIT_REPLY, 'total limit 3 reached');
  assert.equal(calls, 3, 'over the limit, the AI is not called at all');
  setNow('2026-11-30T15:30:00Z'); // 00:30 the next day in Tokyo
  assert.equal(await ai.handle({ userId: A, text: '4' }), 'はい');
});

test('switching model starts a new conversation', async () => {
  const { svc, store, now } = setup();
  const seen = [];
  const mk = model => createReception({ service: svc, store, now, model, client: { beta: { messages: { create: async req => { seen.push(req.messages.length); return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }; } } } } });
  const U = 'U' + 'c'.repeat(32);
  await mk('claude-sonnet-5-5').handle({ userId: U, text: 'a' });
  await mk('claude-sonnet-5-5').handle({ userId: U, text: 'b' });
  await mk('gemini-3.1-flash-lite').handle({ userId: U, text: 'c' });
  assert.deepEqual(seen, [1, 3, 1]);
});

test('server: Gemini needs GEMINI_API_KEY (not the Anthropic one)', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createApp } = require('../examples/line-booking/server.cjs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'salon-')), 'c.json');
  fs.writeFileSync(file, JSON.stringify({ ...cfg, ai: { provider: 'gemini', dailyLimitPerUser: 10 } }));
  const base = { CANCEL_SECRET: 'c'.repeat(40), SALON_CONFIG: file, LINE_CHANNEL_SECRET: 's', LINE_CHANNEL_ACCESS_TOKEN: 't' };
  const errors = [];
  assert.equal(createApp({ env: { ...base, ANTHROPIC_API_KEY: 'x' }, log: { error: m => errors.push(m) } }).reception, null);
  assert.match(errors[0], /GEMINI_API_KEY/);
  assert.ok(createApp({ env: { ...base, GEMINI_API_KEY: 'g' }, log: { error() {} } }).reception);
});

test('gemini: GEMINI_VERTEX_PROJECT sends the same request to Vertex AI (global endpoint)', async () => {
  const { createGeminiClient, endpointFor } = require('../src/ai/gemini.cjs');
  assert.equal(endpointFor('gemini-3.1-flash-lite', null), 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent');
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, key: init.headers['x-goog-api-key'] }); return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }) }; };
  const client = createGeminiClient({ apiKey: 'k', vertexProject: 'my-project-123456', fetchImpl });
  const out = await client.beta.messages.create({ model: 'gemini-3.1-flash-lite', system: 's', tools: [], messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(calls[0].url, 'https://aiplatform.googleapis.com/v1/projects/my-project-123456/locations/global/publishers/google/models/gemini-3.1-flash-lite:generateContent');
  assert.equal(calls[0].key, 'k');
  assert.equal(out.content[0].text, 'ok');
  assert.throws(() => createGeminiClient({ apiKey: 'k', vertexProject: 'Bad Project/x' }), /GEMINI_VERTEX_PROJECT/);
});

test('server: a malformed GEMINI_VERTEX_PROJECT keeps AI受付 off instead of crashing', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createApp } = require('../examples/line-booking/server.cjs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'salon-')), 'c.json');
  fs.writeFileSync(file, JSON.stringify({ ...cfg, ai: { provider: 'gemini' } }));
  const base = { CANCEL_SECRET: 'c'.repeat(40), SALON_CONFIG: file, LINE_CHANNEL_SECRET: 's', LINE_CHANNEL_ACCESS_TOKEN: 't', GEMINI_API_KEY: 'g' };
  const errors = [];
  assert.equal(createApp({ env: { ...base, GEMINI_VERTEX_PROJECT: 'Bad Project' }, log: { error: m => errors.push(m) } }).reception, null);
  assert.match(errors[0], /GEMINI_VERTEX_PROJECT/);
  assert.ok(createApp({ env: { ...base, GEMINI_VERTEX_PROJECT: 'my-project-123456' }, log: { error() {} } }).reception);
});
