'use strict';
// Gemini (Google) for the AI受付, mainly for demos on the Gemini API free tier.
// It speaks the same request/response shape the reception uses for Claude, so reception.cjs
// does not need to know which provider answers:
//   create({ model, system, tools, messages }) -> { stop_reason, content: [text | tool_use blocks] }
// Gemini 3+ requires the model turn (with its thought signatures) to be sent back unchanged,
// so each assistant turn keeps the raw Gemini content in a `gemini_content` block.
//
// Free tier note: Google may use free-tier prompts to improve its products. Do not use the
// free tier where real customers' names and phone numbers go through the chat.
//
// vertexProject (GEMINI_VERTEX_PROJECT): send the same request to Vertex AI instead, on the global
// endpoint of that Google Cloud project (postpaid Cloud billing, so Cloud credits pay for it).
// The key is then a Google Cloud API key bound to a service account with the "Vertex AI User" role.

const API = 'https://generativelanguage.googleapis.com/v1beta/models/';
const VERTEX = 'https://aiplatform.googleapis.com/v1/projects/';
// Project id (6–30 lowercase letters, digits, hyphens) or project number.
const VERTEX_PROJECT = /^([a-z][a-z0-9-]{4,28}[a-z0-9]|[1-9][0-9]{5,19})$/;

function endpointFor(model, vertexProject) {
  const m = encodeURIComponent(model);
  return vertexProject ? VERTEX + vertexProject + '/locations/global/publishers/google/models/' + m + ':generateContent' : API + m + ':generateContent';
}
const SAFETY = ['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'RECITATION'];

// Gemini takes an OpenAPI-style schema subset: no additionalProperties, no type arrays.
// ["array","null"] becomes "array" and the field turns optional (the tools treat missing as null).
function toGeminiSchema(s) {
  if (!s || typeof s !== 'object') return s;
  const out = {};
  let nullable = false;
  for (const [k, v] of Object.entries(s)) {
    if (k === 'additionalProperties' || k === 'strict') continue;
    if (k === 'type' && Array.isArray(v)) { nullable = v.includes('null'); out.type = v.find(t => t !== 'null'); continue; }
    if (k === 'properties') { out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toGeminiSchema(pv)])); continue; }
    if (k === 'items') { out.items = toGeminiSchema(v); continue; }
    out[k] = v;
  }
  if (out.required && out.properties) out.required = out.required.filter(r => !out.properties[r]?._nullable);
  for (const p of Object.values(out.properties || {})) delete p._nullable;
  if (nullable) out._nullable = true;
  return out;
}

function toContents(messages) {
  const calls = new Map(); // tool_use id -> { name, geminiId }
  const contents = [];
  for (const m of messages) {
    if (m.role === 'user') {
      if (typeof m.content === 'string') { contents.push({ role: 'user', parts: [{ text: m.content }] }); continue; }
      contents.push({ role: 'user', parts: m.content.filter(b => b.type === 'tool_result').map(b => {
        const call = calls.get(b.tool_use_id) || {};
        let result; try { result = JSON.parse(b.content); } catch (_) { result = b.content; }
        return { functionResponse: { name: call.name, ...(call.geminiId ? { id: call.geminiId } : {}), response: { result } } };
      }) });
      continue;
    }
    for (const b of m.content) if (b.type === 'tool_use') calls.set(b.id, { name: b.name, geminiId: b.geminiId || null });
    const raw = m.content.find(b => b.type === 'gemini_content');
    contents.push(raw ? raw.content : { role: 'model', parts: m.content.filter(b => b.type === 'text').map(b => ({ text: b.text })) });
  }
  return contents;
}

function createGeminiClient({ apiKey, vertexProject = null, fetchImpl = globalThis.fetch }) {
  if (!apiKey) throw new Error('GEMINI_API_KEY is required');
  if (vertexProject && !VERTEX_PROJECT.test(vertexProject)) throw new Error('GEMINI_VERTEX_PROJECT は Google Cloud のプロジェクトID（例: my-project-123456）です');
  let seq = 0;
  async function create({ model, system, tools, messages }) {
    const body = {
      systemInstruction: { parts: [{ text: (Array.isArray(system) ? system.map(s => s.text).join('\n') : system) || '' }] },
      contents: toContents(messages),
      tools: [{ functionDeclarations: tools.map(t => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.input_schema) })) }],
      generationConfig: { maxOutputTokens: 4096 }
    };
    const res = await fetchImpl(endpointFor(model, vertexProject || null), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error((vertexProject ? 'Vertex AI ' : 'Gemini API ') + res.status + ': ' + (data.error?.message || '')), { status: res.status });
    const cand = data.candidates?.[0];
    if (data.promptFeedback?.blockReason || !cand || SAFETY.includes(cand.finishReason)) return { stop_reason: 'refusal', content: [] };
    const parts = cand.content?.parts || [];
    const content = [];
    for (const p of parts) {
      if (p.thought) continue;
      if (typeof p.text === 'string' && p.text) content.push({ type: 'text', text: p.text });
      if (p.functionCall) content.push({ type: 'tool_use', id: 'g' + (++seq) + '_' + Date.now().toString(36), geminiId: p.functionCall.id || null, name: p.functionCall.name, input: p.functionCall.args || {} });
    }
    content.push({ type: 'gemini_content', content: { role: 'model', parts } });
    return { stop_reason: content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn', content };
  }
  return { beta: { messages: { create } } };
}

module.exports = { createGeminiClient, toGeminiSchema, toContents, endpointFor, VERTEX_PROJECT };
