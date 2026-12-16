'use strict';
// Tests for Fix A: LINE friendship verification before push, email fallback, no_destination reason 'line_not_friend',
// owner notice warning, webhook follow/unfollow recording even when AI reception is OFF, and admin UI copy.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../examples/line-booking/server.cjs');
const { createLine } = require('../examples/line-booking/line.cjs');
const { createCustomerNotifier } = require('../examples/line-booking/customer-notify.cjs');
const { lineLinkPathOf } = require('../src/booking.cjs');
const sample = require('../examples/sample-salon/config.json');

const BASE_ENV = {
  CANCEL_SECRET: 'c'.repeat(40),
  ADMIN_TOKEN: 'admin-token-0123456789',
  PUBLIC_URL: 'https://booking.example',
  LINE_LOGIN_CHANNEL_ID: '1000000000',
  LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access-token',
  LINE_CHANNEL_SECRET: 'line-secret-for-tests'
};
const MAIL_ENV = { OWNER_EMAIL: 'owner@example.invalid', GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop' };
const ADMIN_HDR = { Authorization: 'Bearer ' + BASE_ENV.ADMIN_TOKEN };
const UID = 'U' + 'f'.repeat(32);

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-friend-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeMail() {
  const sent = [];
  return {
    sent,
    sendMail: async m => { sent.push(m); return { messageId: 'm-' + sent.length }; }
  };
}

function fakeFetch({ profileHandler = () => ({ ok: true, status: 200, json: async () => ({ userId: UID }) }) } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    const body = u.endsWith('/verify') ? opts.body : (opts.body ? JSON.parse(opts.body) : null);
    calls.push({ url: u, method: opts.method || 'GET', body });
    if (u.endsWith('/oauth2/v2.1/verify')) {
      const p = new URLSearchParams(opts.body);
      const ok = p.get('id_token') === 'good-token';
      return { ok, status: ok ? 200 : 400, json: async () => ok ? { sub: UID, name: '未友だち客' } : { error: 'invalid' } };
    }
    if (u.includes('/v2/bot/profile/')) {
      return profileHandler(u, opts);
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}

async function start({ env = MAIL_ENV, config = {}, mail = fakeMail(), profileHandler, nowIso = '2026-12-08T01:00:00Z', anthropicClient = null } = {}) {
  let currentNow = new Date(nowIso);
  const f = fakeFetch({ ...(profileHandler ? { profileHandler } : {}) });
  const logs = [];
  const app = createApp({
    env: { ...BASE_ENV, ...env, SALON_CONFIG: tmpConfig({ ...sample, ...config }) },
    fetchImpl: f.fetchImpl,
    mailTransport: mail,
    anthropicClient,
    now: () => new Date(currentNow.getTime()),
    log: { error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, body: ct.includes('json') ? await res.json() : await res.text() };
  };
  const sendWebhook = async (events, { badSig = false } = {}) => {
    const raw = JSON.stringify({ events });
    const sig = badSig ? 'invalid-signature' : crypto.createHmac('sha256', BASE_ENV.LINE_CHANNEL_SECRET).update(raw).digest('base64');
    const res = await fetch(base + '/api/line/webhook', { method: 'POST', body: raw, headers: { 'X-Line-Signature': sig } });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return {
    ...app, ...f, mail, call, sendWebhook, logs,
    setNow: iso => { currentNow = new Date(iso); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('line.isFriend: 200->true, 404->false, 500/error/timeout->null', async () => {
  const mk = (fetchImpl, timeoutMs = 50) => createLine({
    channelAccessToken: 'tok', fetchImpl, timeoutMs, log: { error() {} }
  });

  const l200 = mk(async (url, opts) => {
    assert.equal(url, 'https://api.line.me/v2/bot/profile/' + UID);
    assert.equal(opts.method, 'GET');
    assert.equal(opts.headers.Authorization, 'Bearer tok');
    return { ok: true, status: 200, json: async () => ({ userId: UID }) };
  });
  assert.equal(await l200.isFriend(UID), true);

  const l404 = mk(async () => ({ ok: false, status: 404, json: async () => ({ message: 'Not found' }) }));
  assert.equal(await l404.isFriend(UID), false);

  const l500 = mk(async () => ({ ok: false, status: 500, json: async () => ({ message: 'err' }) }));
  assert.equal(await l500.isFriend(UID), null);

  const lErr = mk(async () => { throw new Error('network down'); });
  assert.equal(await lErr.isFriend(UID), null);

  const lTimeout = mk(() => new Promise(() => {}), 30);
  assert.equal(await lTimeout.isFriend(UID), null);
});

test('not friend + email: falls back to email without calling LINE push, returns fallbackFrom', async t => {
  const mail = fakeMail();
  const s = await start({
    mail,
    profileHandler: () => ({ ok: false, status: 404, json: async () => ({ message: 'Not found' }) })
  });
  t.after(s.close);

  // Unit check on deliver return shape and channelFor
  const lineMock = createLine({
    channelAccessToken: 'tok',
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    log: { error() {} }
  });
  const sentUnit = [];
  const notifier = createCustomerNotifier({
    config: sample,
    line: lineMock,
    mailer: { sendTo: async (to, sub, txt) => { sentUnit.push({ to, sub, txt }); } }
  });
  const fakeRes = {
    id: 'r1', kind: 'reservation', status: 'confirmed',
    start: { date: '2026-12-10', time: '10:30' }, end: { date: '2026-12-10', time: '11:30' },
    customer: { name: '花子', phone: '09011112222', email: 'fallback@example.invalid', lineUserId: UID }
  };
  assert.equal(await notifier.channelFor(fakeRes), 'email');
  const unitOut = await notifier.notifyEvent({ type: 'created', actor: { kind: 'customer' }, reservation: fakeRes });
  assert.deepEqual(unitOut, { sent: true, channel: 'email', applicable: true, fallbackFrom: 'line_not_friend' });
  assert.equal(sentUnit.length, 1);

  // Full server flow
  const made = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: 'nf-email-0001',
      menuIds: ['cut'],
      date: '2026-12-10',
      time: '10:30',
      customer: { name: 'フォールバック客', phone: '09011112222', email: 'fb@example.invalid' },
      lineIdToken: 'good-token'
    }
  });
  assert.equal(made.status, 200);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 0, 'LINE push must not be called');
  const custMail = mail.sent.find(m => m.to === 'fb@example.invalid');
  assert.ok(custMail, 'fallback confirmation email sent');
  const ownerMail = mail.sent.find(m => m.to === 'owner@example.invalid');
  assert.ok(ownerMail);
  assert.doesNotMatch(ownerMail.text, /友だち未追加/, 'owner warning omitted when email succeeded');
  const open = await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR });
  assert.equal(open.body.length, 0, 'not recorded in unresolved list when email fallback succeeded');
});

test('not friend + no email: records no_destination with reason line_not_friend for booking, reminder, and store reschedule; owner notice warns', async t => {
  const mail = fakeMail();
  const s = await start({
    mail,
    profileHandler: () => ({ ok: false, status: 404, json: async () => ({ message: 'Not found' }) }),
    nowIso: '2026-12-08T01:00:00Z'
  });
  t.after(s.close);

  // 1. Customer LINE booking without email
  const made = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: 'nf-noemail-01',
      menuIds: ['cut'],
      date: '2026-12-10',
      time: '10:30',
      customer: { name: '未友だち太郎', phone: '09022223333' },
      lineIdToken: 'good-token'
    }
  });
  assert.equal(made.status, 200);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 0);

  // Owner mail includes not-friend warning
  const ownerMail = mail.sent.find(m => m.to === 'owner@example.invalid');
  assert.ok(ownerMail);
  assert.match(ownerMail.text, /※このお客様にはLINE通知が届きません（友だち未追加）/);

  // Open notifications contains created with reason: 'line_not_friend'
  const open1 = (await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR })).body;
  assert.equal(open1.length, 1);
  assert.equal(open1[0].status, 'no_destination');
  assert.equal(open1[0].type, 'created');
  assert.equal(open1[0].reason, 'line_not_friend');

  // 2. Day-before reminder at 2026-12-09 19:00 JST (10:00Z) also records no_destination (type: 'reminder')
  s.setNow('2026-12-09T10:00:00Z');
  const remRun = await s.runScheduled();
  assert.deepEqual(remRun.reminded, []);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 0);
  const open2 = (await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR })).body;
  assert.equal(open2.length, 2);
  const remNotif = open2.find(n => n.type === 'reminder');
  assert.ok(remNotif);
  assert.equal(remNotif.status, 'no_destination');
  assert.equal(remNotif.reason, 'line_not_friend');

  // Running scheduled again does NOT duplicate reminder no_destination
  s.setNow('2026-12-09T10:05:00Z');
  await s.runScheduled();
  const open2b = (await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR })).body;
  assert.equal(open2b.length, 2);

  // 3. Store-created booking with lineUserId (not friend, no email) -> store reschedule records no_destination
  const storeMade = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: {
      requestId: 'nf-store-0001',
      menuIds: ['cut'],
      date: '2026-12-11',
      time: '13:00',
      customer: { name: '店頭LINE客', phone: '09022224444', lineUserId: UID }
    }
  });
  assert.equal(storeMade.status, 200);
  await s.call(`/api/admin/reservations/${storeMade.body.reservation.id}/reschedule`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'nf-store-mv01', expectedRevision: 1, date: '2026-12-11', time: '14:00' }
  });
  const open3 = (await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR })).body;
  assert.ok(open3.some(n => n.reservationId === storeMade.body.reservation.id && n.type === 'rescheduled' && n.reason === 'line_not_friend'));

  // admin.html contains required text for line_not_friend
  const adminHtml = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/admin.html'), 'utf8');
  assert.match(adminHtml, /LINEの友だち追加がされていないため届いていません。お電話などでご連絡ください/);
});

test('isFriend null tries LINE push; webhook follow/unfollow updates lineLinks even when AI reception is OFF and guides null fallback', async t => {
  let profileStatus = 500;
  const mail = fakeMail();
  const s = await start({
    mail,
    config: { features: { homepage: false, aiReception: false, karte: false } },
    profileHandler: () => ({ ok: profileStatus === 200, status: profileStatus, json: async () => ({}) })
  });
  t.after(s.close);

  // Bad signature -> 401 and no lineLinks change
  const bad = await s.sendWebhook([{ type: 'unfollow', source: { type: 'user', userId: UID } }], { badSig: true });
  assert.equal(bad.status, 401);
  assert.equal(s.store.dump()[lineLinkPathOf(UID)], undefined);

  // isFriend=null (500) with no lineLinks friend flag -> tries LINE push as before
  const b1 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: 'nf-null-00001',
      menuIds: ['cut'],
      date: '2026-12-10',
      time: '10:30',
      customer: { name: '不明客', phone: '09033330001' },
      lineIdToken: 'good-token'
    }
  });
  assert.equal(b1.status, 200);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 1);

  // Webhook unfollow with AI reception OFF -> sets friend: false & friendUpdatedAt, sends NO push
  const pushesBefore = s.calls.filter(c => c.url.endsWith('/push')).length;
  const unf = await s.sendWebhook([{ type: 'unfollow', source: { type: 'user', userId: UID } }]);
  assert.equal(unf.status, 200);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, pushesBefore, 'no push on unfollow');
  const linkAfterUnf = s.store.dump()[lineLinkPathOf(UID)];
  assert.equal(linkAfterUnf.friend, false);
  assert.ok(linkAfterUnf.friendUpdatedAt);
  assert.equal(linkAfterUnf.name, '不明客', 'existing link profile preserved');

  // Now isFriend still returns null (500), but lineLinks.friend === false -> treated as not friend!
  const b2 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: 'nf-null-00002',
      menuIds: ['cut'],
      date: '2026-12-10',
      time: '12:00',
      customer: { name: '不明客', phone: '09033330001' },
      lineIdToken: 'good-token'
    }
  });
  assert.equal(b2.status, 200);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, pushesBefore, 'push skipped due to lineLinks.friend === false');
  const open = (await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR })).body;
  assert.ok(open.some(n => n.reservationId === b2.body.reservation.id && n.reason === 'line_not_friend'));

  // Webhook follow -> sets friend: true & updates friendUpdatedAt
  const fol = await s.sendWebhook([{ type: 'follow', source: { type: 'user', userId: UID } }]);
  assert.equal(fol.status, 200);
  const linkAfterFol = s.store.dump()[lineLinkPathOf(UID)];
  assert.equal(linkAfterFol.friend, true);
  assert.ok(linkAfterFol.friendUpdatedAt);

  // Follow before ever booking keeps /api/line/me linked: false
  const freshUid = 'U' + 'e'.repeat(32);
  await s.sendWebhook([{ type: 'follow', source: { type: 'user', userId: freshUid } }]);
  const freshLink = s.store.dump()[lineLinkPathOf(freshUid)];
  assert.equal(freshLink.friend, true);
  assert.equal(freshLink.name, undefined);
});

test('AI reception booking does not push or record no_destination even if profile check would return 404', async t => {
  const mail = fakeMail();
  let proposalId = null;
  const toolUse = (name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_' + crypto.randomBytes(3).toString('hex'), name, input }] });
  const say = text => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  const lastToolResult = req => JSON.parse(req.messages.at(-1).content[0].content);
  let step = 0;
  const script = [
    toolUse('propose_booking', { menuIds: ['cut'], variants: null, date: '2026-12-10', time: '11:00', name: 'AI客', phone: '080-1111-2222', note: null }),
    req => { proposalId = lastToolResult(req).proposalId; return say('12/10 11:00 カットでよろしいですか？'); },
    () => toolUse('create_booking', { proposalId }),
    () => say('ご予約が確定しました。')
  ];
  const anthropicClient = { beta: { messages: { create: async req => { const x = script[step++]; return typeof x === 'function' ? x(req) : x; } } } };

  const s = await start({
    mail,
    config: { features: { homepage: false, aiReception: true, karte: false } },
    profileHandler: () => ({ ok: false, status: 404, json: async () => ({}) }),
    anthropicClient
  });
  t.after(s.close);

  await s.sendWebhook([{ type: 'message', webhookEventId: 'e1', replyToken: 'rt1', source: { type: 'user', userId: UID }, message: { type: 'text', text: '12/10 11時カット' } }]);
  await s.sendWebhook([{ type: 'message', webhookEventId: 'e2', replyToken: 'rt2', source: { type: 'user', userId: UID }, message: { type: 'text', text: 'はい、お願いします' } }]);

  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 0);
  const open = (await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR })).body;
  assert.equal(open.length, 0);
});
