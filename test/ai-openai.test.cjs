'use strict';
// AI受付 on OpenAI (Responses API, fake HTTP).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBookingService, createMemoryStore, normalizeConfig } = require('../src/index.cjs');
const { createReception } = require('../src/ai/reception.cjs');
const { createOpenAIClient } = require('../src/ai/openai.cjs');
const sample = require('../examples/sample-salon/config.json');

const cfg = { ...sample, features: { aiReception: true } };

function fakeOpenAI(script) {
  const requests = [];
  let n = 0;
  const fetchImpl = async (url, opts) => {
    requests.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    const step = script[n++];
    if (!step) throw new Error('no more scripted turns');
    const data = typeof step === 'function' ? step(requests[requests.length - 1].body) : step;
    return { ok: !data.error, status: data.error ? data.error.status : 200, json: async () => data };
  };
  return { requests, fetchImpl };
}
const call = (name, args) => ({ output: [{ id: 'fc_' + name, type: 'function_call', call_id: 'call_' + name, name, arguments: JSON.stringify(args) }] });
const say = text => ({ output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
const lastOutput = body => { const it = body.input[body.input.length - 1]; assert.equal(it.type, 'function_call_output'); return { callId: it.call_id, result: JSON.parse(it.output) }; };

test('config: openai provider defaults to gpt-5.6-luna', () => {
  assert.equal(normalizeConfig({ ...cfg, ai: { provider: 'openai' } }).ai.model, 'gpt-5.6-luna');
  assert.throws(() => normalizeConfig({ ...cfg, ai: { provider: 'openai', model: 'claude-sonnet-5-5' } }), /OpenAI/);
});

test('OpenAI: books after the customer answers; call ids and output items go back unchanged', async () => {
  let instant = new Date('2026-11-30T00:00:00Z');
  const store = createMemoryStore();
  const svc = createBookingService({ config: cfg, store, now: () => instant });
  let proposalId;
  const o = fakeOpenAI([
    call('propose_booking', { menuIds: ['cut'], variants: null, date: '2026-12-01', time: '11:00', name: '鈴木 花', phone: '080-5555-6666', note: null }),
    body => { const r = lastOutput(body); assert.equal(r.callId, 'call_propose_booking'); proposalId = r.result.proposalId;
      assert.deepEqual(body.input[1], { id: 'fc_propose_booking', type: 'function_call', call_id: 'call_propose_booking', name: 'propose_booking', arguments: body.input[1].arguments });
      return say('この内容でよろしいですか？'); },
    () => call('create_booking', { proposalId }),
    body => { assert.equal(lastOutput(body).result.ok, true); return say('ご予約を承りました。'); },
  ]);
  const ai = createReception({ service: svc, store, client: createOpenAIClient({ apiKey: 'sk-test', fetchImpl: o.fetchImpl }), model: 'gpt-5.6-luna', now: () => instant });
  const U = 'U' + '9'.repeat(32);
  assert.match(await ai.handle({ userId: U, text: '明日11時カット' }), /よろしいですか/);
  assert.match(await ai.handle({ userId: U, text: 'はい' }), /承りました/);
  const first = o.requests[0];
  assert.equal(first.url, 'https://api.openai.com/v1/responses');
  assert.equal(first.headers.Authorization, 'Bearer sk-test');
  assert.equal(first.body.model, 'gpt-5.6-luna');
  assert.equal(first.body.store, false);
  assert.deepEqual(first.body.reasoning, { effort: 'none' });
  assert.match(first.body.instructions, /予約受付/);
  assert.ok(first.body.tools.every(t => t.type === 'function' && t.strict === true && t.parameters.additionalProperties === false));
  assert.equal(first.body.betas, undefined, 'no Anthropic-only fields');
  const res = (await store.list('reservations/')).map(x => x.data);
  assert.equal(res.length, 1);
  assert.equal(res[0].customer.lineUserId, U);
});

test('OpenAI: refusal and HTTP errors', async () => {
  const store = createMemoryStore();
  const svc = createBookingService({ config: cfg, store });
  const o = fakeOpenAI([{ output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }, { error: { status: 429, message: 'rate' } }]);
  const ai = createReception({ service: svc, store, client: createOpenAIClient({ apiKey: 'k', fetchImpl: o.fetchImpl }), model: 'gpt-5.6-luna' });
  assert.match(await ai.handle({ userId: 'U' + '8'.repeat(32), text: '???' }), /お答えできません/);
  await assert.rejects(ai.handle({ userId: 'U' + '7'.repeat(32), text: 'hi' }), err => err.status === 429);
});
