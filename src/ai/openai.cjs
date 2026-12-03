'use strict';
// OpenAI (Responses API) for the AI受付, e.g. the low-cost gpt-5.6-luna.
// Same request/response shape the reception uses for Claude, so reception.cjs does not change:
//   create({ model, system, tools, messages }) -> { stop_reason, content: [text | tool_use blocks] }
// Each assistant turn keeps OpenAI's own output items in an `openai_output` block and sends them
// back unchanged on the next request (history is managed here, store: false).
// Reasoning is turned off (effort "none"): cheaper, and no reasoning items to carry between turns.

const API = 'https://api.openai.com/v1/responses';

function toInput(messages) {
  const input = [];
  for (const m of messages) {
    if (m.role === 'user') {
      if (typeof m.content === 'string') { input.push({ role: 'user', content: m.content }); continue; }
      for (const b of m.content) if (b.type === 'tool_result') input.push({ type: 'function_call_output', call_id: b.tool_use_id, output: String(b.content) });
      continue;
    }
    const raw = m.content.find(b => b.type === 'openai_output');
    if (raw) { input.push(...raw.items.filter(it => it.type !== 'reasoning')); continue; }
    const text = m.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
    if (text) input.push({ role: 'assistant', content: text });
  }
  return input;
}

function createOpenAIClient({ apiKey, fetchImpl = globalThis.fetch }) {
  if (!apiKey) throw new Error('OPENAI_API_KEY is required');
  async function create({ model, system, tools, messages }) {
    const body = {
      model, store: false, reasoning: { effort: 'none' }, max_output_tokens: 4096,
      instructions: Array.isArray(system) ? system.map(s => s.text).join('\n') : system,
      input: toInput(messages),
      tools: tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema, strict: true }))
    };
    const res = await fetchImpl(API, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error('OpenAI API ' + res.status + ': ' + (data.error?.message || '')), { status: res.status });
    const items = Array.isArray(data.output) ? data.output : [];
    const content = [];
    let refused = false;
    for (const it of items) {
      if (it.type === 'message') {
        for (const c of it.content || []) {
          if (c.type === 'output_text' && c.text) content.push({ type: 'text', text: c.text });
          if (c.type === 'refusal') refused = true;
        }
      }
      if (it.type === 'function_call') {
        let input = {};
        try { input = JSON.parse(it.arguments || '{}'); } catch (_) { input = {}; }
        content.push({ type: 'tool_use', id: it.call_id, name: it.name, input });
      }
    }
    if (refused && !content.some(b => b.type === 'tool_use')) return { stop_reason: 'refusal', content: [] };
    content.push({ type: 'openai_output', items });
    return { stop_reason: content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn', content };
  }
  return { beta: { messages: { create } } };
}

module.exports = { createOpenAIClient, toInput };
