'use strict';
// Failed notification persistence, automatic retry (5m -> 15m -> unresolved), obsolete checks,
// X-Line-Retry-Key idempotency, no_destination tracking, and admin unresolved notification APIs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const BASE_ENV = {
  CANCEL_SECRET: 'c'.repeat(40),
  ADMIN_TOKEN: 'admin-token-0123456789',
  SCHEDULER_TOKEN: 'sched-' + 'z'.repeat(34),
  PUBLIC_URL: 'https://booking.example',
  LINE_LOGIN_CHANNEL_ID: '1000000000',
  LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access-token'
};
const MAIL_ENV = { OWNER_EMAIL: 'owner@example.invalid', GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop' };
const ADMIN_HDR = { Authorization: 'Bearer ' + BASE_ENV.ADMIN_TOKEN };
const SCHED_HDR = { Authorization: 'Bearer ' + BASE_ENV.SCHEDULER_TOKEN };
const LINE_UID = 'U' + 'c'.repeat(32);

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-retry-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeMail({ shouldFail = () => false, delayMs = 0 } = {}) {
  const sent = [];
  return {
    sent,
    sendMail: async m => {
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      if (shouldFail(m)) throw new Error('SMTP temporary error');
      sent.push(m);
      return { messageId: 'm-' + sent.length };
    }
  };
}

function fakeFetch({ failPush = () => false } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = url.endsWith('/verify') ? opts.body : JSON.parse(opts.body || '{}');
    calls.push({ url, headers: opts.headers || {}, body });
    if (url.endsWith('/oauth2/v2.1/verify')) {
      const p = new URLSearchParams(opts.body);
      const ok = p.get('id_token') === 'good-id-token';
      return { ok, status: ok ? 200 : 400, json: async () => ok ? { sub: LINE_UID, name: 'LINE花子' } : { error: 'invalid' } };
    }
    if (url.endsWith('/v2/bot/message/push') && failPush()) {
      return { ok: false, status: 500, json: async () => ({ message: 'line down' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}

async function start({ env = MAIL_ENV, config = {}, mail = fakeMail(), fetchOpts = {}, nowIso = '2026-12-08T01:00:00Z' } = {}) {
  let currentNow = new Date(nowIso);
  const f = fakeFetch(fetchOpts);
  const logs = [];
  const app = createApp({
    env: { ...BASE_ENV, ...env, SALON_CONFIG: tmpConfig({ ...sample, ...config }) },
    fetchImpl: f.fetchImpl,
    mailTransport: mail,
    now: () => currentNow,
    log: { error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, body: ct.includes('json') ? await res.json() : await res.text() };
  };
  return {
    ...app, ...f, mail, call, logs,
    setNow: iso => { currentNow = new Date(iso); },
    addMinutes: mins => { currentNow = new Date(currentNow.getTime() + mins * 60 * 1000); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('email failure records retrying notification (no PII/body) and succeeds on 5-minute retry', async t => {
  let failCust = true;
  const mail = fakeMail({ shouldFail: m => failCust && m.to === 'cust@example.invalid' });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  const made = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-ok-000001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '山田 花子', phone: '09011112222', email: 'cust@example.invalid' } }
  });
  assert.equal(made.status, 200, 'booking still succeeds despite email failure');
  assert.equal(mail.sent.filter(m => m.to === 'cust@example.invalid').length, 0);

  // Stored notifications document must have status=retrying and NO PII or message body
  const notifs = Object.entries(s.store.dump()).filter(([k]) => k.startsWith('notifications/')).map(([, v]) => v);
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].status, 'retrying');
  assert.equal(notifs[0].attempts, 1);
  assert.equal(notifs[0].target, 'customer');
  assert.equal(notifs[0].channel, 'email');
  const rawDoc = JSON.stringify(notifs[0]);
  assert.doesNotMatch(rawDoc, /cust@example\.invalid|09011112222|山田|ご予約が確定|cancel\.html/);

  // 4 minutes later: not due yet
  failCust = false;
  s.addMinutes(4);
  const early = await s.call('/api/cron/run-scheduled', { method: 'POST', headers: SCHED_HDR });
  assert.equal(early.body.notificationsRetried, 0);
  assert.equal(mail.sent.filter(m => m.to === 'cust@example.invalid').length, 0);

  // 5 minutes total: retried and succeeds -> status becomes sent
  s.addMinutes(1);
  const due = await s.call('/api/cron/run-scheduled', { method: 'POST', headers: SCHED_HDR });
  assert.equal(due.status, 200);
  assert.equal(due.body.notificationsRetried, 1);
  assert.equal(due.body.notificationsUnresolved, 0);
  assert.equal(mail.sent.filter(m => m.to === 'cust@example.invalid').length, 1);
  const after = s.store.dump()['notifications/' + notifs[0].id];
  assert.equal(after.status, 'sent');
  assert.equal(after.attempts, 2);
});

test('3 failed attempts become unresolved, appear in admin list, and can be resent or dismissed (auth required)', async t => {
  let failAllCust = true;
  const mail = fakeMail({ shouldFail: m => failAllCust && m.to !== 'owner@example.invalid' });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  // Admin auth checks
  assert.equal((await s.call('/api/admin/notifications?status=open')).status, 401);
  assert.equal((await s.call('/api/admin/notifications/nonexistent/resend', { method: 'POST' })).status, 401);
  assert.equal((await s.call('/api/admin/notifications/nonexistent/dismiss', { method: 'POST' })).status, 401);

  await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-3x-000001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '再送客', phone: '09022220001', email: 'r1@example.invalid' } }
  });
  await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-3x-000002', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: '確認済客', phone: '09022220002', email: 'r2@example.invalid' } }
  });

  // Attempt 2 at +5m -> fails, schedules +15m
  s.addMinutes(5);
  const run2 = await s.call('/api/cron/run-scheduled', { method: 'POST', headers: SCHED_HDR });
  assert.equal(run2.body.notificationsRetried, 2);
  assert.equal(run2.body.notificationsUnresolved, 0);

  // At +14m after attempt 2: not due yet
  s.addMinutes(14);
  const notYet = await s.call('/api/cron/run-scheduled', { method: 'POST', headers: SCHED_HDR });
  assert.equal(notYet.body.notificationsRetried, 0);

  // Attempt 3 at +15m -> fails -> unresolved!
  s.addMinutes(1);
  const run3 = await s.call('/api/cron/run-scheduled', { method: 'POST', headers: SCHED_HDR });
  assert.equal(run3.body.notificationsRetried, 2);
  assert.equal(run3.body.notificationsUnresolved, 2);

  // Admin open list shows both unresolved items with reservation details
  const open = await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR });
  assert.equal(open.status, 200);
  assert.equal(open.body.length, 2);
  assert.ok(open.body.every(n => n.status === 'unresolved' && n.attempts === 3 && n.lastError && n.reservation.customerName));

  const n1 = open.body.find(n => n.reservation.customerName === '再送客');
  const n2 = open.body.find(n => n.reservation.customerName === '確認済客');

  // Resend n1 while still failing -> stays unresolved with updated attempts
  const badResend = await s.call(`/api/admin/notifications/${n1.id}/resend`, { method: 'POST', headers: ADMIN_HDR });
  assert.equal(badResend.status, 409);
  assert.equal(badResend.body.notification.status, 'unresolved');

  // Fix mail, resend n1 -> sent and disappears from open list
  failAllCust = false;
  const okResend = await s.call(`/api/admin/notifications/${n1.id}/resend`, { method: 'POST', headers: ADMIN_HDR });
  assert.equal(okResend.status, 200);
  assert.equal(okResend.body.ok, true);
  assert.equal(okResend.body.notification.status, 'sent');
  assert.equal(mail.sent.filter(m => m.to === 'r1@example.invalid').length, 1);

  // Dismiss n2 -> dismissed and disappears from open list
  const dismissed = await s.call(`/api/admin/notifications/${n2.id}/dismiss`, { method: 'POST', headers: ADMIN_HDR });
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.body.notification.status, 'dismissed');

  const openAfter = await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR });
  assert.equal(openAfter.body.length, 0);
});

test('cancelled reservation marks stale confirmation obsolete (not sent), while cancellation notice still sends', async t => {
  let failCust = true;
  const mail = fakeMail({ shouldFail: m => failCust && m.to === 'canc@example.invalid' });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  const made = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-obs-00001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '取消客', phone: '09033330001', email: 'canc@example.invalid' } }
  });
  const token = decodeURIComponent(made.body.cancelUrl.split('token=')[1]);

  // Customer cancels while mail is still failing -> cancellation email ALSO fails & gets queued
  await s.call(`/api/reservations/${made.body.reservation.id}/cancel`, {
    method: 'POST',
    body: { requestId: 'ret-obs-canc1', cancelToken: token }
  });

  // Mail recovers; advance 5 minutes and runScheduled
  failCust = false;
  s.addMinutes(5);
  await s.runScheduled();

  const custMails = mail.sent.filter(m => m.to === 'canc@example.invalid');
  assert.equal(custMails.length, 1, 'only the cancellation notice is sent; stale confirmation is skipped');
  assert.equal(custMails[0].subject, '【サンプル美容室】ご予約キャンセルのお知らせ');

  const all = (await s.call('/api/admin/notifications?status=all', { headers: ADMIN_HDR })).body;
  const createdNotif = all.find(n => n.type === 'created');
  const cancelNotif = all.find(n => n.type === 'cancelled');
  assert.equal(createdNotif.status, 'obsolete');
  assert.equal(cancelNotif.status, 'sent');
});

test('concurrent runScheduled (Promise.all) retries each failed notification only once', async t => {
  let failCust = true;
  const mail = fakeMail({ shouldFail: m => failCust && m.to === 'conc@example.invalid', delayMs: 15 });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-conc-0001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '同時再送', phone: '09044440001', email: 'conc@example.invalid' } }
  });
  assert.equal(mail.sent.filter(m => m.to === 'conc@example.invalid').length, 0);

  failCust = false;
  s.addMinutes(5);
  const [r1, r2] = await Promise.all([s.runScheduled(), s.runScheduled()]);
  assert.equal(r1.notificationsRetried + r2.notificationsRetried, 1);
  assert.equal(mail.sent.filter(m => m.to === 'conc@example.invalid').length, 1);
});

test('LINE push retries reuse the exact same X-Line-Retry-Key UUID and store no LINE user ID in notifications doc', async t => {
  let failLine = true;
  const s = await start({ fetchOpts: { failPush: () => failLine }, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  const made = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-line-0001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: 'LINE花子', phone: '09055550001' }, lineIdToken: 'good-id-token' }
  });
  assert.equal(made.status, 200);

  // Stored doc must not contain LINE user id or message text
  const docs = Object.entries(s.store.dump()).filter(([k]) => k.startsWith('notifications/')).map(([, v]) => v);
  assert.equal(docs.length, 1);
  assert.equal(docs[0].channel, 'line');
  assert.doesNotMatch(JSON.stringify(docs[0]), new RegExp(LINE_UID));

  // Retry 1 (+5m, still fails) and Retry 2 (+15m, succeeds)
  s.addMinutes(5);
  await s.runScheduled();
  failLine = false;
  s.addMinutes(15);
  await s.runScheduled();

  const pushes = s.calls.filter(c => c.url.endsWith('/push'));
  assert.equal(pushes.length, 3);
  const keys = pushes.map(c => c.headers['X-Line-Retry-Key']);
  assert.ok(keys[0] && /^[0-9a-f-]{36}$/i.test(keys[0]), 'valid UUID retry key');
  assert.equal(keys[1], keys[0], 'retry 1 uses the exact same X-Line-Retry-Key');
  assert.equal(keys[2], keys[0], 'retry 2 uses the exact same X-Line-Retry-Key');
  assert.equal(s.store.dump()['notifications/' + docs[0].id].status, 'sent');
});

test('no_destination recorded for customer booking without reachable contact, never for store-created bookings', async t => {
  // No Gmail configured -> askEmail is false, WEB booking without email has no reachable destination
  const s = await start({ env: {}, mail: null, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  const web = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-nodest-01', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '電話のみ客', phone: '09066660001' } }
  });
  assert.equal(web.status, 200);

  // Store-created booking without contact must NOT create a no_destination record
  const storeMade = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: 'ret-nodest-02', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: '店頭登録客', phone: '09066660002' } }
  });
  assert.equal(storeMade.status, 200);

  const open = await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR });
  assert.equal(open.body.length, 1);
  assert.equal(open.body[0].status, 'no_destination');
  assert.equal(open.body[0].reservation.customerName, '電話のみ客');

  // Cannot resend no_destination
  const badResend = await s.call(`/api/admin/notifications/${open.body[0].id}/resend`, { method: 'POST', headers: ADMIN_HDR });
  assert.equal(badResend.status, 400);
});

test('owner email failure and reminder failure are both recorded and retried automatically', async t => {
  let failOwner = true;
  let failReminder = true;
  const mail = fakeMail({
    shouldFail: m => (failOwner && m.to === 'owner@example.invalid') || (failReminder && m.subject.includes('明日のご予約のお知らせ'))
  });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  const made = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-own-00001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '確認客', phone: '09077770001', email: 'okcust@example.invalid' } }
  });
  assert.equal(made.status, 200);
  assert.equal(mail.sent.filter(m => m.to === 'owner@example.invalid').length, 0);

  // Retry owner notice after 5 minutes
  failOwner = false;
  s.addMinutes(5);
  const rOwner = await s.runScheduled();
  assert.equal(rOwner.notificationsRetried, 1);
  assert.equal(mail.sent.filter(m => m.to === 'owner@example.invalid').length, 1);

  // Trigger day-before reminder at 2026-12-09 19:00 JST (2026-12-09T10:00:00Z) -> fails
  s.setNow('2026-12-09T10:00:00Z');
  const remFail = await s.runScheduled();
  assert.deepEqual(remFail.failed, [made.body.reservation.id]);

  // 5 minutes later (19:05 JST) -> reminder retries and succeeds!
  failReminder = false;
  s.addMinutes(5);
  const remRetry = await s.runScheduled();
  assert.equal(remRetry.notificationsRetried, 1);
  assert.equal(mail.sent.filter(m => m.to === 'okcust@example.invalid' && m.subject.includes('明日のご予約のお知らせ')).length, 1);

  const list = await s.call('/api/admin/reservations?from=2026-12-10&to=2026-12-10', { headers: ADMIN_HDR });
  const rec = list.body.find(r => r.id === made.body.reservation.id);
  assert.ok(rec.reminder.sentAt, 'reminder.sentAt is recorded after retry succeeds');
  assert.equal(rec.reminder.error, undefined, 'reminder.error is cleared after retry succeeds');
});

test('reminder retry becomes obsolete if reservation start time has already passed', async t => {
  let failReminder = true;
  const mail = fakeMail({ shouldFail: m => failReminder && m.subject.includes('明日のご予約のお知らせ') });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-past-0001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '開始後客', phone: '09088880001', email: 'past@example.invalid' } }
  });
  s.setNow('2026-12-09T10:00:00Z'); // 19:00 JST -> reminder fails
  await s.runScheduled();

  // Jump past appointment start time (2026-12-10 10:35 JST = 2026-12-10T01:35:00Z)
  failReminder = false;
  s.setNow('2026-12-10T01:35:00Z');
  const out = await s.runScheduled();
  assert.equal(out.notificationsRetried, 0);
  assert.equal(mail.sent.filter(m => m.to === 'past@example.invalid' && m.subject.includes('明日のご予約のお知らせ')).length, 0);

  const all = (await s.call('/api/admin/notifications?status=all', { headers: ADMIN_HDR })).body;
  const rem = all.find(n => n.type === 'reminder');
  assert.equal(rem.status, 'obsolete');
});

test('stale sending notification: unchanged at 9 min, becomes unknown at 10 min, never auto-retried, manual resend -> sent', async t => {
  let failCust = true;
  const mail = fakeMail({ shouldFail: m => failCust && m.to === 'stale@example.invalid' });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  const made = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-stale-001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '途中停止客', phone: '09099990001', email: 'stale@example.invalid' } }
  });
  assert.equal(made.status, 200);

  // Simulate server crash while status === 'sending' at 01:05:00Z
  const orig = Object.entries(s.store.dump()).find(([k]) => k.startsWith('notifications/'))[1];
  const sendingAt = '2026-12-08T01:05:00.000Z';
  await s.store.runTransaction(async tx => {
    tx.set('notifications/' + orig.id, { ...orig, status: 'sending', attempts: 2, sendingAt, updatedAt: sendingAt });
  });

  failCust = false;
  // 9 minutes later (01:14:00Z): still 'sending', NOT unknown and NOT auto-retried
  s.setNow('2026-12-08T01:14:00Z');
  await s.runScheduled();
  assert.equal(s.store.dump()['notifications/' + orig.id].status, 'sending');
  assert.equal(mail.sent.filter(m => m.to === 'stale@example.invalid').length, 0);

  // 10 minutes later (01:15:00Z): transitions to 'unknown' with Japanese message, still NOT auto-retried
  s.setNow('2026-12-08T01:15:00Z');
  const out = await s.runScheduled();
  assert.equal(out.notificationsRetried, 0);
  const after10 = s.store.dump()['notifications/' + orig.id];
  assert.equal(after10.status, 'unknown');
  assert.equal(after10.lastError, '送信結果が分かりません（途中で止まった可能性）');
  assert.equal(mail.sent.filter(m => m.to === 'stale@example.invalid').length, 0);

  // Appears in open list
  const open = await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR });
  assert.equal(open.body.length, 1);
  assert.equal(open.body[0].id, orig.id);
  assert.equal(open.body[0].status, 'unknown');

  // Even 30 minutes later, unknown is NEVER auto-retried
  s.addMinutes(30);
  await s.runScheduled();
  assert.equal(mail.sent.filter(m => m.to === 'stale@example.invalid').length, 0);

  // Manual resend succeeds -> status becomes 'sent' and leaves open list
  const resent = await s.call(`/api/admin/notifications/${orig.id}/resend`, { method: 'POST', headers: ADMIN_HDR });
  assert.equal(resent.status, 200);
  assert.equal(resent.body.ok, true);
  assert.equal(resent.body.notification.status, 'sent');
  assert.equal(mail.sent.filter(m => m.to === 'stale@example.invalid').length, 1);
  const openAfter = await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR });
  assert.equal(openAfter.body.length, 0);
});

test('stale claimed reminder (claimedAt only, no sentAt/error) records exactly one unknown after 10 min even across repeated/concurrent runs', async t => {
  const mail = fakeMail();
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  const made = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'ret-strem-001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '中断リマインド', phone: '09099990002', email: 'strem@example.invalid' } }
  });
  assert.equal(made.status, 200);
  const resId = made.body.reservation.id;
  mail.sent.length = 0;

  // Claim reminder at 2026-12-09 19:00 JST (10:00Z) and simulate server crash before send/record
  s.setNow('2026-12-09T10:00:00Z');
  const claimed = await s.svc.claimDueReminders();
  assert.equal(claimed.length, 1);

  // 9 minutes later (10:09Z): still nothing recorded
  s.setNow('2026-12-09T10:09:00Z');
  await s.runScheduled();
  assert.equal((await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR })).body.length, 0);

  // 10 minutes later (10:10Z): runScheduled twice concurrently + once more sequentially -> exactly ONE unknown record
  s.setNow('2026-12-09T10:10:00Z');
  await Promise.all([s.runScheduled(), s.runScheduled()]);
  await s.runScheduled();

  const open = await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR });
  assert.equal(open.body.length, 1, 'exactly one unknown notification recorded');
  assert.equal(open.body[0].status, 'unknown');
  assert.equal(open.body[0].type, 'reminder');
  assert.equal(open.body[0].reservationId, resId);
  assert.equal(open.body[0].lastError, '送信結果が分かりません（途中で止まった可能性）');
  assert.equal(mail.sent.length, 0, 'not auto-retried');

  // Revision on reservation was not incremented by recovery
  const resDoc = s.store.dump()['reservations/' + resId];
  assert.equal(resDoc.revision, 1);

  // Owner can manually resend the recovered reminder -> sent and reminder.sentAt recorded
  const resent = await s.call(`/api/admin/notifications/${open.body[0].id}/resend`, { method: 'POST', headers: ADMIN_HDR });
  assert.equal(resent.status, 200);
  assert.equal(resent.body.notification.status, 'sent');
  assert.equal(mail.sent.filter(m => m.to === 'strem@example.invalid' && m.subject.includes('明日のご予約のお知らせ')).length, 1);
  assert.ok(s.store.dump()['reservations/' + resId].reminder.sentAt);
});
