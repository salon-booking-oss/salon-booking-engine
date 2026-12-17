'use strict';
// Owner notices by e-mail (default) / LINE / none, and the AI受付 fixes that came out of the first live run:
// one confirmation only (no LINE push on top of the AI's reply) and the 「はい、お願いします」 button.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeConfig, createBookingService, createMemoryStore } = require('../src/index.cjs');
const { createReception } = require('../src/ai/reception.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const { createOwnerMailer } = require('../examples/line-booking/mail.cjs');
const sample = require('../examples/sample-salon/config.json');

const BASE_ENV = { CANCEL_SECRET: 'c'.repeat(40), ADMIN_TOKEN: 'admin-token-0123456789', PUBLIC_URL: 'https://booking.example',
  LINE_LOGIN_CHANNEL_ID: '1000000000', LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access-token', LINE_CHANNEL_SECRET: 'line-secret-for-tests' };
const MAIL_ENV = { OWNER_EMAIL: 'owner@example.invalid', GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop' };
const U = 'U' + 'a'.repeat(32);

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}
function fakeMail() { const sent = []; return { sent, sendMail: async m => { sent.push(m); return { messageId: 'x' }; } }; }
function fakeFetch() {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body || '{}') });
    if (url.endsWith('/oauth2/v2.1/verify')) return { ok: true, status: 200, json: async () => ({ sub: U }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}
function fakeClaude(script) {
  const requests = []; let n = 0;
  return { requests, beta: { messages: { create: async req => {
    requests.push(JSON.parse(JSON.stringify(req)));
    const step = script[n++];
    if (!step) throw new Error('no more scripted turns');
    return typeof step === 'function' ? step(req) : step;
  } } } };
}
const toolUse = (name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_' + crypto.randomBytes(3).toString('hex'), name, input }] });
const say = text => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const lastToolResult = req => JSON.parse(req.messages.at(-1).content[0].content);

async function start({ env = {}, config = {}, mail = null, client = null, logs = [] } = {}) {
  const f = fakeFetch();
  const app = createApp({ env: { ...BASE_ENV, SALON_CONFIG: tmpConfig({ ...sample, ...config }), ...env }, fetchImpl: f.fetchImpl,
    mailTransport: mail, anthropicClient: client, now: () => new Date('2026-11-30T00:00:00Z'),
    log: { error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const webhook = async (text, id) => {
    const body = JSON.stringify({ events: [{ type: 'message', webhookEventId: id, replyToken: 'rt-' + id, source: { type: 'user', userId: U }, message: { type: 'text', text } }] });
    const sig = crypto.createHmac('sha256', BASE_ENV.LINE_CHANNEL_SECRET).update(body).digest('base64');
    return fetch(base + '/api/line/webhook', { method: 'POST', body, headers: { 'X-Line-Signature': sig } });
  };
  return { ...app, ...f, call, webhook, logs, close: () => new Promise(r => app.server.close(r)) };
}

test('config: notify.owner is email by default; line / none; typos are explained', () => {
  assert.equal(normalizeConfig(sample).notify.owner, 'email');
  assert.equal(normalizeConfig({ ...sample, notify: { owner: 'line' } }).notify.owner, 'line');
  assert.equal(normalizeConfig({ ...sample, notify: { owner: 'none' } }).notify.owner, 'none');
  assert.throws(() => normalizeConfig({ ...sample, notify: { owner: 'mail' } }), /notify\.owner は email \/ line \/ none/);
  assert.throws(() => normalizeConfig({ ...sample, notify: { ownr: 'email' } }), /notify\.ownr/);
});

test('mailer: Gmail address and app password are needed; spaces in the app password are fine', () => {
  assert.deepEqual(createOwnerMailer({ env: {} }).missing, ['OWNER_EMAIL', 'GMAIL_APP_PASSWORD']);
  assert.deepEqual(createOwnerMailer({ env: { OWNER_EMAIL: 'not-mail', GMAIL_APP_PASSWORD: 'x' } }).missing, ['OWNER_EMAIL']);
  const ok = createOwnerMailer({ env: MAIL_ENV, transport: fakeMail() });
  assert.equal(ok.mailer.to, 'owner@example.invalid');
  assert.equal(createOwnerMailer({ env: { ...MAIL_ENV, OWNER_EMAIL_TO: 'other@example.invalid' }, transport: fakeMail() }).mailer.to, 'other@example.invalid');
});

test('email (default): owner gets new bookings and customer cancels by mail, no LINE push to the owner', async t => {
  const mail = fakeMail();
  const s = await start({ env: { ...MAIL_ENV, OWNER_LINE_USER_ID: 'U' + 'b'.repeat(32) }, mail }); t.after(s.close);
  const made = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'mail-req-00001', menuIds: ['cut'], date: '2026-12-01', time: '12:30', customer: { name: '山田', phone: '09000000000', email: 'yamada@example.invalid' }, note: '短めで' } });
  assert.equal(made.status, 200);
  const ownerMails = () => mail.sent.filter(m => m.to === 'owner@example.invalid');
  assert.equal(ownerMails().length, 1);
  assert.equal(ownerMails()[0].from, 'owner@example.invalid');
  assert.equal(ownerMails()[0].to, 'owner@example.invalid');
  assert.equal(ownerMails()[0].subject, '【新しい予約】12/1 12:30 山田様');
  assert.match(ownerMails()[0].text, /2026-12-01 12:30〜[\s\S]*4,000円[\s\S]*山田 様（WEB）[\s\S]*ご要望：短めで/);
  assert.match(ownerMails()[0].text, /https:\/\/booking\.example\/admin\.html#r=[^&\s]+&d=2026-12-01/);
  assert.doesNotMatch(ownerMails()[0].text, /yamada@example\.invalid/);
  assert.doesNotMatch(ownerMails()[0].text, /09000000000/, "owner notice leaves the phone number out");
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 0, 'no LINE message is used for the owner');
  const token = decodeURIComponent(made.body.cancelUrl.split('token=')[1]);
  await s.call(`/api/reservations/${made.body.reservation.id}/cancel`, { method: 'POST', body: { requestId: 'mail-req-00002', cancelToken: token } });
  assert.equal(ownerMails().length, 2);
  assert.match(ownerMails()[1].subject, /^【キャンセル】12\/1 12:30 山田様$/);
  // The owner's own actions send nothing.
  const admin = { Authorization: 'Bearer ' + BASE_ENV.ADMIN_TOKEN };
  await s.call('/api/admin/reservations', { method: 'POST', headers: admin, body: { requestId: 'mail-req-00003', menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name: '店', phone: '09000000001' } } });
  assert.equal(ownerMails().length, 2);
});

test('email not set up: clear Japanese log at start, bookings still work; a failing send keeps the booking', async t => {
  const s = await start(); t.after(s.close);
  assert.match(s.logs.join('\n'), /店主へのメール通知はオフです。環境変数 OWNER_EMAIL, GMAIL_APP_PASSWORD を設定してください/);
  const made = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'nomail-req-001', menuIds: ['cut'], date: '2026-12-01', time: '12:30', customer: { name: '山田', phone: '09000000000' } } });
  assert.equal(made.status, 200);

  const broken = { sendMail: async () => { throw new Error('Invalid login'); } };
  const s2 = await start({ env: MAIL_ENV, mail: broken }); t.after(s2.close);
  const made2 = await s2.call('/api/reservations', { method: 'POST', body: { requestId: 'badmail-req-01', menuIds: ['cut'], date: '2026-12-01', time: '12:30', customer: { name: '山田', phone: '09000000000', email: 'yamada@example.invalid' } } });
  assert.equal(made2.status, 200);
  assert.match(s2.logs.join('\n'), /店主への通知に失敗しました（予約はできています）: Invalid login/);
});

test('none: nothing is sent and nothing is logged about it', async t => {
  const mail = fakeMail();
  const s = await start({ config: { notify: { owner: 'none', customer: { email: false } } }, env: MAIL_ENV, mail }); t.after(s.close);
  assert.doesNotMatch(s.logs.join('\n'), /店主/);
  const made = await s.call('/api/reservations', { method: 'POST', body: { requestId: 'none-req-00001', menuIds: ['cut'], date: '2026-12-01', time: '12:30', customer: { name: '山田', phone: '09000000000' } } });
  assert.equal(made.status, 200);
  assert.equal(mail.sent.length, 0);
});

test('line: missing OWNER_LINE_USER_ID is logged', async t => {
  const s = await start({ config: { notify: { owner: 'line' } } }); t.after(s.close);
  assert.match(s.logs.join('\n'), /店主へのLINE通知はオフです。環境変数 OWNER_LINE_USER_ID/);
});

test('AI受付 booking: one confirmation (the AI reply, no push), owner mail says LINE・AI受付, and the はい button shows', async t => {
  const mail = fakeMail();
  let proposalId = null;
  const client = fakeClaude([
    toolUse('propose_booking', { menuIds: ['cut'], variants: null, date: '2026-12-01', time: '11:00', name: '佐藤 一郎', phone: '080-1111-2222', note: null }),
    req => { proposalId = lastToolResult(req).proposalId; return say('12/1（火）11:00 カット 4,000円\nこの内容で予約してよろしいですか？'); },
    () => toolUse('create_booking', { proposalId }),
    req => {
      const r = lastToolResult(req);
      assert.equal(r.ok, true);
      assert.match(r.booked, /2026-12-01（火）11:00〜/);
      assert.match(r.instruction, /1回だけ/);
      return say('ご予約が確定しました。12/1（火）11:00〜 カット');
    },
  ]);
  const s = await start({ config: { features: { aiReception: true } }, env: MAIL_ENV, mail, client }); t.after(s.close);
  await s.webhook('明日11時カット 佐藤一郎 080-1111-2222', 'w1');
  const ask = s.calls.at(-1);
  assert.match(ask.url, /\/reply$/);
  assert.deepEqual(ask.body.messages[0].quickReply.items.map(i => i.action.text), ['はい、お願いします', 'やめる']);
  await s.webhook('はい、お願いします', 'w2');
  const pushes = s.calls.filter(c => c.url.endsWith('/push'));
  assert.equal(pushes.length, 0, 'no LINE push: the AI reply is the only confirmation');
  const replies = s.calls.filter(c => c.url.endsWith('/reply')).map(c => c.body.messages[0].text).join('\n');
  assert.equal(replies.match(/ご予約が確定しました/g).length, 1);
  assert.equal(mail.sent.length, 1);
  assert.match(mail.sent[0].text, /佐藤 一郎 様（LINE・AI受付）/);
});

test('AI受付: a confirmation question without a proposal makes the AI propose first, so はい books at once', async () => {
  const store = createMemoryStore();
  const svc = createBookingService({ config: { ...sample, features: { aiReception: true } }, store, now: () => new Date('2026-11-30T00:00:00Z'), cancelSecret: 's'.repeat(40) });
  let proposalId = null;
  const client = fakeClaude([
    say('12/1（火）11:00 カット 佐藤様でよろしいですか？'), // its own summary: no proposal yet
    req => { assert.match(req.messages.at(-1).content, /［システム］お客様に確認を聞く前に、propose_booking/); return toolUse('propose_booking', { menuIds: ['cut'], variants: null, date: '2026-12-01', time: '11:00', name: '佐藤', phone: '080-1111-2222', note: null }); },
    req => { proposalId = lastToolResult(req).proposalId; return say('12/1（火）11:00〜 カット 4,000円\nこの内容で予約してよろしいですか？'); },
    // Customer fixes the phone number; the AI asks again about the same earlier proposal (no new one).
    say('お電話番号は 080-1111-2222 のままで、この内容で予約してよろしいですか？'),
    () => toolUse('create_booking', { proposalId }),
    req => { assert.equal(lastToolResult(req).ok, true); return say('ご予約が確定しました。'); },
  ]);
  const ai = createReception({ service: svc, store, client, now: () => new Date('2026-11-30T00:00:00Z') });
  const first = await ai.respond({ userId: U, text: '明日11時カット 佐藤 080-1111-2222' });
  assert.deepEqual(first.quickReply, ['はい、お願いします', 'やめる']);
  assert.match(first.text, /4,000円/);
  const again = await ai.respond({ userId: U, text: '電話番号あってます' });
  assert.deepEqual(again.quickReply, ['はい、お願いします', 'やめる'], 'asking again about an open proposal still shows the button');
  const done = await ai.respond({ userId: U, text: 'はい、お願いします' });
  assert.equal(done.text, 'ご予約が確定しました。');
  assert.equal((await store.list('reservations/')).length, 1);
  assert.equal(done.quickReply[0], '予約する');
});
