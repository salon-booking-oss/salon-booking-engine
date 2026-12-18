'use strict';
// Customer notifications (LINE push / Gmail), WEB email requirement, store cancel reason,
// owner admin link, and day-before reminders (timezone-independent).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeConfig } = require('../src/index.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const BASE_ENV = {
  CANCEL_SECRET: 'c'.repeat(40),
  ADMIN_TOKEN: 'admin-token-0123456789',
  PUBLIC_URL: 'https://booking.example',
  LINE_LOGIN_CHANNEL_ID: '1000000000',
  LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access-token'
};
const MAIL_ENV = { OWNER_EMAIL: 'owner@example.invalid', GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop' };
const ADMIN_HDR = { Authorization: 'Bearer ' + BASE_ENV.ADMIN_TOKEN };
const LINE_UID = 'U' + 'a'.repeat(32);

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-cust-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeMail({ failOn = null } = {}) {
  const sent = [];
  return {
    sent,
    sendMail: async m => {
      if (failOn && failOn(m)) throw new Error('SMTP failure');
      sent.push(m);
      return { messageId: 'm-' + sent.length };
    }
  };
}

function fakeFetch({ failPush = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = url.endsWith('/verify') ? opts.body : JSON.parse(opts.body || '{}');
    calls.push({ url, body });
    if (url.endsWith('/oauth2/v2.1/verify')) {
      const p = new URLSearchParams(opts.body);
      const ok = p.get('id_token') === 'good-id-token';
      return { ok, status: ok ? 200 : 400, json: async () => ok ? { sub: LINE_UID, name: 'LINE太郎' } : { error: 'invalid' } };
    }
    if (url.endsWith('/v2/bot/message/push') && failPush) {
      return { ok: false, status: 500, json: async () => ({ message: 'internal' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}

async function start({ env = {}, config = {}, mail = null, fetchOpts = {}, nowIso = '2026-12-08T00:00:00Z' } = {}) {
  let currentNow = new Date(nowIso);
  const f = fakeFetch(fetchOpts);
  const logs = [];
  const mergedConfig = {
    ...sample,
    ...config,
    site: { ...sample.site, address: '架空県架空市1-2-3', mapUrl: 'https://maps.example/salon', ...(config.site || {}) },
    booking: { ...sample.booking, ...(config.booking || {}) },
    notify: config.notify !== undefined ? config.notify : sample.notify
  };
  const app = createApp({
    env: { ...BASE_ENV, ...env, SALON_CONFIG: tmpConfig(mergedConfig) },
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
    ...app, ...f, call, logs,
    setNow: iso => { currentNow = new Date(iso); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('config: notify.customer and notify.reminder defaults and Japanese validation errors', () => {
  const def = normalizeConfig({ ...sample, notify: undefined });
  assert.deepEqual(def.notify, {
    owner: 'email',
    customer: { line: true, email: true },
    reminder: { enabled: true, daysBefore: 1, time: '19:00', sameDayTime: null },
    reviewRequest: { links: [], delayMinutes: 180, quietHours: { start: '21:00', end: '09:00' }, intervalDays: 180, message: null, sendBy: 'line_or_email' }
  });
  assert.equal(normalizeConfig({ ...sample, notify: { reminder: { sameDayTime: '08:00' } } }).notify.reminder.sameDayTime, '08:00');
  assert.equal(normalizeConfig({ ...sample, notify: { customer: { emailInLine: true } } }).notify.customer.emailInLine, true);
  assert.throws(() => normalizeConfig({ ...sample, notify: { customer: { emailInLine: 'yes' } } }), /emailInLine は true か false/);
  const { browserConfigScript } = require('../examples/line-booking/public-api.cjs');
  const withIt = normalizeConfig({ ...sample, notify: { customer: { emailInLine: true } } });
  assert.match(browserConfigScript(withIt, { askEmail: true }), /"emailInLine":true/);
  assert.doesNotMatch(browserConfigScript(withIt, { askEmail: false }), /emailInLine/);
  assert.throws(() => normalizeConfig({ ...sample, notify: { reminder: { sameDayTime: '8時' } } }), /notify\.reminder\.sameDayTime/);
  const ok = normalizeConfig({ ...sample, notify: { owner: 'none', customer: { line: false, email: true }, reminder: { enabled: true, daysBefore: 0, time: '09:30' } } });
  assert.equal(ok.notify.reminder.daysBefore, 0);
  assert.equal(ok.notify.reminder.time, '09:30');
  const ok7 = normalizeConfig({ ...sample, notify: { reminder: { daysBefore: 7 } } });
  assert.equal(ok7.notify.reminder.daysBefore, 7);

  assert.throws(() => normalizeConfig({ ...sample, notify: { reminder: { daysBefore: 9 } } }), /notify\.reminder\.daysBefore は 0〜7/);
  assert.throws(() => normalizeConfig({ ...sample, notify: { reminder: { daysBefore: -1 } } }), /notify\.reminder\.daysBefore は 0〜7/);
  assert.throws(() => normalizeConfig({ ...sample, notify: { reminder: { time: '25:00' } } }), /notify\.reminder\.time は/);
  assert.throws(() => normalizeConfig({ ...sample, notify: { customer: { sms: true } } }), /notify\.customer\.sms は使えません/);
  assert.throws(() => normalizeConfig({ ...sample, notify: { customer: { line: 'yes' } } }), /notify\.customer\.line は true か false/);
  assert.throws(() => normalizeConfig({ ...sample, notify: { reminder: { enabled: 1 } } }), /notify\.reminder\.enabled は true か false/);
});

test('WEB booking with email: customer gets confirmation mail with cancel link, owner gets mail with admin link and no customer email', async t => {
  const mail = fakeMail();
  const s = await start({ env: MAIL_ENV, mail }); t.after(s.close);

  const cfg = await s.call('/config.js');
  assert.match(cfg.body, /"askEmail":true/);
  assert.doesNotMatch(cfg.body, new RegExp(BASE_ENV.CANCEL_SECRET));

  // Book a menu with price range (bleach: 9,000〜15,000円) on Thursday 2026-12-10
  const made = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: 'web-cust-00001',
      menuIds: ['bleach'],
      date: '2026-12-10',
      time: '10:30',
      customer: { name: '田中 花子', phone: '09011112222', email: 'hanako@example.invalid' }
    }
  });
  assert.equal(made.status, 200);
  assert.equal(mail.sent.length, 2);

  const custMail = mail.sent.find(m => m.to === 'hanako@example.invalid');
  const ownerMail = mail.sent.find(m => m.to === 'owner@example.invalid');
  assert.ok(custMail, 'customer mail sent');
  assert.ok(ownerMail, 'owner mail sent');

  // Customer mail checks
  assert.match(custMail.from, /サンプル美容室/);
  assert.match(custMail.from, /owner@example\.invalid/);
  assert.equal(custMail.replyTo, 'owner@example.invalid');
  assert.equal(custMail.subject, '【サンプル美容室】ご予約確定のお知らせ');
  assert.match(custMail.text, /12\/10\(木\) 10:30〜12:30/);
  assert.match(custMail.text, /ブリーチ/);
  assert.match(custMail.text, /9,000〜15,000円（目安）/);
  assert.match(custMail.text, /架空県架空市1-2-3/);
  assert.match(custMail.text, /https:\/\/maps\.example\/salon/);
  assert.match(custMail.text, /https:\/\/booking\.example\/cancel\.html#id=[^&\s]+&token=/);
  assert.match(custMail.text, /1日前の同じ時刻まで/);
  assert.doesNotMatch(custMail.text, new RegExp(BASE_ENV.CANCEL_SECRET));

  // Owner mail checks
  assert.match(ownerMail.text, /9,000〜15,000円（目安）/);
  assert.match(ownerMail.text, new RegExp(`https://booking\\.example/admin\\.html#r=${made.body.reservation.id}&d=2026-12-10`));
  assert.doesNotMatch(ownerMail.text, /hanako@example\.invalid/);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 0);
});

test('askEmail: WEB booking without email returns 400 email_required; LINE booking without email succeeds and sends LINE push only', async t => {
  const mail = fakeMail();
  const s = await start({ env: MAIL_ENV, mail }); t.after(s.close);

  const noEmail = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'no-email-00001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '山田', phone: '09000000000' } }
  });
  assert.equal(noEmail.status, 400);
  assert.equal(noEmail.body.code, 'email_required');
  assert.equal(mail.sent.length, 0);

  const lineOk = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'line-ok-000001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: 'LINE太郎', phone: '09000000001' }, lineIdToken: 'good-id-token' }
  });
  assert.equal(lineOk.status, 200);
  const pushes = s.calls.filter(c => c.url.endsWith('/push'));
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].body.to, LINE_UID);
  assert.match(pushes[0].body.messages[0].text, /ご予約が確定しました/);
  assert.match(pushes[0].body.messages[0].text, /12\/10\(木\) 10:30〜11:30/);
  assert.match(pushes[0].body.messages[0].text, /https:\/\/booking\.example\/cancel\.html#id=/);
  // Only owner email is sent; no customer email
  assert.equal(mail.sent.length, 1);
  assert.equal(mail.sent[0].to, 'owner@example.invalid');
});

test('store-created booking sends nothing to customer or owner', async t => {
  const mail = fakeMail();
  const s = await start({ env: MAIL_ENV, mail }); t.after(s.close);

  const made = await s.call('/api/admin/reservations', {
    method: 'POST',
    headers: ADMIN_HDR,
    body: {
      requestId: 'store-book-001',
      menuIds: ['cut'],
      date: '2026-12-10',
      time: '13:00',
      customer: { name: '店頭客', phone: '09022223333', email: 'walkin@example.invalid', lineUserId: LINE_UID }
    }
  });
  assert.equal(made.status, 200);
  assert.equal(mail.sent.length, 0);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 0);
});

test('store cancel reason (store vs customer_request) changes customer message; reschedule notifies with new details', async t => {
  const mail = fakeMail();
  const s = await start({ env: MAIL_ENV, mail }); t.after(s.close);

  const r1 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'res-reason-001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '佐藤', phone: '09011110001', email: 'sato@example.invalid' } }
  });
  const r2 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'res-reason-002', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: '鈴木', phone: '09011110002', email: 'suzuki@example.invalid' } }
  });
  mail.sent.length = 0;

  // Store reschedule r1
  const moved = await s.call(`/api/admin/reservations/${r1.body.reservation.id}/reschedule`, {
    method: 'POST',
    headers: ADMIN_HDR,
    body: { requestId: 'res-move-00001', expectedRevision: 1, date: '2026-12-11', time: '14:00', menuIds: ['cut', 'head_spa'] }
  });
  assert.equal(moved.status, 200);
  assert.equal(mail.sent.length, 1);
  assert.equal(mail.sent[0].to, 'sato@example.invalid');
  assert.equal(mail.sent[0].subject, '【サンプル美容室】ご予約内容変更のお知らせ');
  assert.match(mail.sent[0].text, /ご予約の内容を変更しました/);
  assert.match(mail.sent[0].text, /12\/11\(金\) 14:00〜15:30/);
  assert.match(mail.sent[0].text, /ヘッドスパ/);
  assert.match(mail.sent[0].text, /cancel\.html#id=/);

  // Invalid cancel reason rejected
  const badReason = await s.call(`/api/admin/reservations/${r1.body.reservation.id}/cancel`, {
    method: 'POST',
    headers: ADMIN_HDR,
    body: { requestId: 'res-bad-reason1', expectedRevision: 2, reason: 'unknown_reason' }
  });
  assert.equal(badReason.status, 400);
  assert.equal(badReason.body.code, 'invalid_cancel_reason');

  // Store cancel with reason='store'
  mail.sent.length = 0;
  const cStore = await s.call(`/api/admin/reservations/${r1.body.reservation.id}/cancel`, {
    method: 'POST',
    headers: ADMIN_HDR,
    body: { requestId: 'res-c-store-01', expectedRevision: 2, reason: 'store' }
  });
  assert.equal(cStore.status, 200);
  assert.equal(cStore.body.reservation.cancelReason, 'store');
  assert.equal(mail.sent.length, 1);
  assert.match(mail.sent[0].text, /店舗都合により、ご予約を取り消しました。ご迷惑をおかけし申し訳ありません。/);

  // Store cancel with reason='customer_request'
  mail.sent.length = 0;
  const cCust = await s.call(`/api/admin/reservations/${r2.body.reservation.id}/cancel`, {
    method: 'POST',
    headers: ADMIN_HDR,
    body: { requestId: 'res-c-cust-001', expectedRevision: 1, reason: 'customer_request' }
  });
  assert.equal(cCust.status, 200);
  assert.equal(cCust.body.reservation.cancelReason, 'customer_request');
  assert.equal(mail.sent.length, 1);
  assert.match(mail.sent[0].text, /ご予約のキャンセルを承りました。/);

  // Store cancel with omitted reason defaults to 'customer_request'
  const r3 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'res-reason-003', menuIds: ['cut'], date: '2026-12-10', time: '14:00', customer: { name: '高橋', phone: '09011110003', email: 'takahashi@example.invalid' } }
  });
  mail.sent.length = 0;
  const cDefault = await s.call(`/api/admin/reservations/${r3.body.reservation.id}/cancel`, {
    method: 'POST',
    headers: ADMIN_HDR,
    body: { requestId: 'res-c-def-0001', expectedRevision: 1 }
  });
  assert.equal(cDefault.status, 200);
  assert.equal(cDefault.body.reservation.cancelReason, 'customer_request');
  assert.equal(mail.sent.length, 1);
  assert.match(mail.sent[0].text, /ご予約のキャンセルを承りました。/);
});

test('notify.customer flags: email=false turns off askEmail and customer mail; line=false turns off LINE push', async t => {
  const mail = fakeMail();
  const s = await start({
    env: MAIL_ENV,
    mail,
    config: { notify: { owner: 'none', customer: { line: false, email: false }, reminder: { enabled: false } } }
  }); t.after(s.close);

  const cfg = await s.call('/config.js');
  assert.match(cfg.body, /"askEmail":false/);

  const web = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'flag-web-00001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '山田', phone: '09044440001' } }
  });
  assert.equal(web.status, 200);
  const lineRes = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'flag-line-0001', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: 'LINE', phone: '09044440002' }, lineIdToken: 'good-id-token' }
  });
  assert.equal(lineRes.status, 200);
  assert.equal(mail.sent.length, 0);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 0);
});

test('approval flow: pending request, approve, reject, and auto_confirmed notify customer', async t => {
  const mail = fakeMail();
  const s = await start({
    env: MAIL_ENV,
    mail,
    config: { booking: { approval: { enabled: true, autoConfirmMinutesBefore: 60 } } },
    nowIso: '2026-12-08T01:00:00Z'
  }); t.after(s.close);

  const p1 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'app-req-000001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '承認A', phone: '09011111111', email: 'a@example.invalid' } }
  });
  assert.equal(p1.body.reservation.status, 'pending');
  assert.equal(mail.sent.find(m => m.to === 'a@example.invalid').subject, '【サンプル美容室】ご予約リクエストを受け付けました');

  const p2 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'app-req-000002', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: '却下B', phone: '09011111112', email: 'b@example.invalid' } }
  });
  const p3 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'app-req-000003', menuIds: ['cut'], date: '2026-12-10', time: '14:00', customer: { name: '自動C', phone: '09011111113', email: 'c@example.invalid' } }
  });
  mail.sent.length = 0;

  await s.call(`/api/admin/reservations/${p1.body.reservation.id}/approve`, { method: 'POST', headers: ADMIN_HDR, body: { requestId: 'app-ok-0000001', expectedRevision: 1 } });
  await s.call(`/api/admin/reservations/${p2.body.reservation.id}/reject`, { method: 'POST', headers: ADMIN_HDR, body: { requestId: 'app-ng-0000001', expectedRevision: 1 } });
  assert.equal(mail.sent.find(m => m.to === 'a@example.invalid').subject, '【サンプル美容室】ご予約確定のお知らせ');
  assert.equal(mail.sent.find(m => m.to === 'b@example.invalid').subject, '【サンプル美容室】ご予約についてのお知らせ');

  // Advance to 2026-12-10 13:15 JST (2026-12-10T04:15:00Z) so p3 (14:00) auto-confirms
  mail.sent.length = 0;
  s.setNow('2026-12-10T04:15:00Z');
  const run = await s.call('/api/admin/run-scheduled', { method: 'POST', headers: ADMIN_HDR });
  assert.equal(run.status, 200);
  assert.deepEqual(run.body.confirmed, [p3.body.reservation.id]);
  assert.equal(mail.sent.find(m => m.to === 'c@example.invalid').subject, '【サンプル美容室】ご予約確定のお知らせ');
});

test('missing PUBLIC_URL logs Japanese warning and omits links without failing bookings', async t => {
  const mail = fakeMail();
  const s = await start({ env: { ...MAIL_ENV, PUBLIC_URL: '' }, mail }); t.after(s.close);
  assert.match(s.logs.join('\n'), /PUBLIC_URL/);
  const made = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'nopub-req-0001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '佐藤', phone: '09011112222', email: 'sato@example.invalid' } }
  });
  assert.equal(made.status, 200);
  const custMail = mail.sent.find(m => m.to === 'sato@example.invalid');
  const ownerMail = mail.sent.find(m => m.to === 'owner@example.invalid');
  assert.doesNotMatch(custMail.text, /cancel\.html/);
  assert.doesNotMatch(ownerMail.text, /admin\.html/);
});

test('reminders: before 19:00 none, after 19:00 once only, skips late/pending/cancelled, resends after reschedule, revision unchanged', async t => {
  const mail = fakeMail();
  // Start on 2026-12-08 10:00 JST (2026-12-08T01:00:00Z)
  const s = await start({ env: MAIL_ENV, mail, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);

  // Auth check on /api/admin/run-scheduled
  assert.equal((await s.call('/api/admin/run-scheduled', { method: 'POST' })).status, 401);

  // 1. Confirmed WEB booking for 2026-12-10 10:30
  const bWeb = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'rem-web-000001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: 'WEB客', phone: '09010000001', email: 'web@example.invalid' } }
  });
  // 2. Confirmed LINE booking for 2026-12-10 12:00
  const bLine = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'rem-line-00001', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: 'LINE客', phone: '09010000002' }, lineIdToken: 'good-id-token' }
  });
  // 3. Cancelled booking for 2026-12-10 14:00
  const bCancel = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'rem-canc-00001', menuIds: ['cut'], date: '2026-12-10', time: '14:00', customer: { name: '取消客', phone: '09010000003', email: 'canc@example.invalid' } }
  });
  await s.call(`/api/admin/reservations/${bCancel.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR, body: { requestId: 'rem-canc-do-01', expectedRevision: 1 }
  });
  // 4. Store block for 2026-12-10 15:00-16:00
  await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR, body: { requestId: 'rem-blk-000001', kind: 'block', date: '2026-12-10', time: '15:00', endTime: '16:00', title: '会議' }
  });
  mail.sent.length = 0;
  s.calls.length = 0;

  // Before 19:00 on day before: 2026-12-09 18:59 JST = 2026-12-09T09:59:00Z
  s.setNow('2026-12-09T09:59:00Z');
  const before = await s.call('/api/admin/run-scheduled', { method: 'POST', headers: ADMIN_HDR });
  assert.equal(before.status, 200);
  assert.deepEqual(before.body.reminded, []);
  assert.equal(mail.sent.length, 0);
  assert.equal(s.calls.length, 0);

  // At 19:00 JST (2026-12-09T10:00:00Z): sends once for WEB and LINE
  s.setNow('2026-12-09T10:00:00Z');
  const first = await s.call('/api/admin/run-scheduled', { method: 'POST', headers: ADMIN_HDR });
  assert.equal(first.status, 200);
  assert.equal(first.body.reminded.length, 2);
  assert.equal(mail.sent.length, 1);
  assert.equal(mail.sent[0].to, 'web@example.invalid');
  assert.equal(mail.sent[0].subject, '【サンプル美容室】明日のご予約のお知らせ');
  assert.match(mail.sent[0].text, /12\/10\(木\) 10:30〜11:30/);
  assert.match(mail.sent[0].text, /4,000円/);
  assert.match(mail.sent[0].text, /架空県架空市1-2-3/);
  assert.match(mail.sent[0].text, /https:\/\/maps\.example\/salon/);
  assert.match(mail.sent[0].text, /cancel\.html#id=/);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 1);

  // Calling again at 19:05 JST sends nothing more
  s.setNow('2026-12-09T10:05:00Z');
  const second = await s.call('/api/admin/run-scheduled', { method: 'POST', headers: ADMIN_HDR });
  assert.deepEqual(second.body.reminded, []);
  assert.equal(mail.sent.length, 1);
  assert.equal(s.calls.filter(c => c.url.endsWith('/push')).length, 1);

  // Booking made AFTER 19:00 JST (at 19:05 JST) for tomorrow (2026-12-10) must NOT be reminded
  const bLate = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'rem-late-00001', menuIds: ['cut'], date: '2026-12-10', time: '16:30', customer: { name: '直前客', phone: '09010000004', email: 'late@example.invalid' } }
  });
  assert.equal(bLate.status, 200);
  mail.sent.length = 0;
  s.setNow('2026-12-09T10:10:00Z'); // 19:10 JST
  const afterLate = await s.call('/api/admin/run-scheduled', { method: 'POST', headers: ADMIN_HDR });
  assert.deepEqual(afterLate.body.reminded, []);
  assert.equal(mail.sent.length, 0);

  // Verify revision was NOT bumped by reminder: store can reschedule bWeb with expectedRevision: 1
  const resched = await s.call(`/api/admin/reservations/${bWeb.body.reservation.id}/reschedule`, {
    method: 'POST',
    headers: ADMIN_HDR,
    body: { requestId: 'rem-move-00001', expectedRevision: 1, date: '2026-12-12', time: '11:00' }
  });
  assert.equal(resched.status, 200, 'revision was not incremented by reminder');
  mail.sent.length = 0;

  // On 2026-12-11 19:00 JST (2026-12-11T10:00:00Z): rescheduled booking gets a new reminder for 2026-12-12!
  s.setNow('2026-12-11T10:00:00Z');
  const nextRem = await s.call('/api/admin/run-scheduled', { method: 'POST', headers: ADMIN_HDR });
  assert.deepEqual(nextRem.body.reminded, [bWeb.body.reservation.id]);
  assert.equal(mail.sent.length, 1);
  assert.match(mail.sent[0].text, /12\/12\(土\) 11:00〜12:00/);
});

test('reminders: skips pending bookings, supports daysBefore != 1 subject, and records error without crashing on failure', async t => {
  let shouldFail = false;
  const mail = fakeMail({ failOn: m => shouldFail && m.to === 'fail@example.invalid' });
  const s = await start({
    env: MAIL_ENV,
    mail,
    config: {
      booking: { approval: { enabled: true, autoConfirmMinutesBefore: 60 } },
      notify: { owner: 'email', customer: { line: true, email: true }, reminder: { enabled: true, daysBefore: 2, time: '19:00' } }
    },
    nowIso: '2026-12-07T01:00:00Z'
  }); t.after(s.close);

  // Pending booking for 2026-12-10
  await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'rem-pend-00001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '承認待', phone: '09030000001', email: 'pend@example.invalid' } }
  });
  // Confirmed booking (approved) for 2026-12-10
  const okRes = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'rem-days2-0001', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: '二日前', phone: '09030000002', email: 'days2@example.invalid' } }
  });
  await s.call(`/api/admin/reservations/${okRes.body.reservation.id}/approve`, {
    method: 'POST', headers: ADMIN_HDR, body: { requestId: 'rem-days2-app1', expectedRevision: 1 }
  });
  // Confirmed booking whose reminder email will fail
  const failRes = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'rem-fail-00001', menuIds: ['cut'], date: '2026-12-10', time: '14:00', customer: { name: '失敗客', phone: '09030000003', email: 'fail@example.invalid' } }
  });
  await s.call(`/api/admin/reservations/${failRes.body.reservation.id}/approve`, {
    method: 'POST', headers: ADMIN_HDR, body: { requestId: 'rem-fail-app01', expectedRevision: 1 }
  });

  mail.sent.length = 0;
  shouldFail = true;
  // 2 days before 2026-12-10 is 2026-12-08; 19:00 JST = 2026-12-08T10:00:00Z
  s.setNow('2026-12-08T10:00:00Z');
  const run = await s.call('/api/admin/run-scheduled', { method: 'POST', headers: ADMIN_HDR });
  assert.equal(run.status, 200);
  assert.deepEqual(run.body.reminded, [okRes.body.reservation.id]);
  assert.deepEqual(run.body.failed, [failRes.body.reservation.id]);

  // Subject for daysBefore != 1 says "12月10日のご予約のお知らせ"
  assert.equal(mail.sent.length, 1);
  assert.equal(mail.sent[0].to, 'days2@example.invalid');
  assert.equal(mail.sent[0].subject, '【サンプル美容室】12月10日のご予約のお知らせ');

  // Error is recorded on reservation and not retried automatically
  const list = await s.call('/api/admin/reservations?from=2026-12-10&to=2026-12-10', { headers: ADMIN_HDR });
  const failedItem = list.body.find(r => r.id === failRes.body.reservation.id);
  assert.equal(failedItem.reminder.error, 'SMTP failure');
  assert.equal(failedItem.revision, 2, 'revision unchanged after failed reminder');

  shouldFail = false;
  const run2 = await s.call('/api/admin/run-scheduled', { method: 'POST', headers: ADMIN_HDR });
  assert.deepEqual(run2.body.reminded, []);
  assert.deepEqual(run2.body.failed, []);
});

test('POST /api/cron/run-scheduled: requires SCHEDULER_TOKEN (32+ chars, separate from ADMIN_TOKEN) and returns counts', async t => {
  // 1. Unset SCHEDULER_TOKEN -> always 401
  const sUnset = await start({ env: MAIL_ENV, mail: fakeMail() }); t.after(sUnset.close);
  assert.equal((await sUnset.call('/api/cron/run-scheduled', { method: 'POST' })).status, 401);
  assert.equal((await sUnset.call('/api/cron/run-scheduled', { method: 'POST', headers: ADMIN_HDR })).status, 401);
  assert.equal((await sUnset.call('/api/cron/run-scheduled', { method: 'POST', headers: { Authorization: 'Bearer ' + 's'.repeat(40) } })).status, 401);

  // 2. Too short SCHEDULER_TOKEN (< 32 chars) -> 401 even if matched
  const shortTok = 'short-token-12345';
  const sShort = await start({ env: { ...MAIL_ENV, SCHEDULER_TOKEN: shortTok }, mail: fakeMail() }); t.after(sShort.close);
  assert.equal((await sShort.call('/api/cron/run-scheduled', { method: 'POST', headers: { Authorization: 'Bearer ' + shortTok } })).status, 401);

  // 3. Valid SCHEDULER_TOKEN (32+ chars)
  const schedTok = 'sched-' + 'x'.repeat(34);
  const schedHdr = { Authorization: 'Bearer ' + schedTok };
  let failTarget = null;
  const mail = fakeMail({ failOn: m => failTarget && m.to === failTarget });
  const s = await start({
    env: { ...MAIL_ENV, SCHEDULER_TOKEN: schedTok },
    mail,
    config: { booking: { approval: { enabled: true, autoConfirmMinutesBefore: 60 } } },
    nowIso: '2026-12-08T01:00:00Z'
  }); t.after(s.close);

  // Wrong / missing / ADMIN_TOKEN -> 401
  assert.equal((await s.call('/api/cron/run-scheduled', { method: 'POST' })).status, 401);
  assert.equal((await s.call('/api/cron/run-scheduled', { method: 'POST', headers: { Authorization: 'Bearer wrong-token' } })).status, 401);
  assert.equal((await s.call('/api/cron/run-scheduled', { method: 'POST', headers: ADMIN_HDR })).status, 401);
  assert.equal((await s.call('/api/cron/run-scheduled', { method: 'POST', headers: { Authorization: schedTok } })).status, 401);

  // Prepare: 1 pending booking for 2026-12-09 19:30 JST (auto-confirms at 18:30 JST),
  // plus 2 confirmed bookings for 2026-12-10 (one succeeds, one fails reminder).
  const bAuto = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'cron-auto-0001', menuIds: ['cut'], date: '2026-12-09', time: '18:00', customer: { name: '自動客', phone: '09050000001', email: 'auto@example.invalid' } }
  });
  assert.equal(bAuto.body.reservation.status, 'pending');

  const bOk = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'cron-rem-00001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '成功客', phone: '09050000002', email: 'ok@example.invalid' } }
  });
  await s.call(`/api/admin/reservations/${bOk.body.reservation.id}/approve`, { method: 'POST', headers: ADMIN_HDR, body: { requestId: 'cron-app-00001', expectedRevision: 1 } });

  const bNg = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'cron-rem-00002', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: '失敗客', phone: '09050000003', email: 'ng@example.invalid' } }
  });
  await s.call(`/api/admin/reservations/${bNg.body.reservation.id}/approve`, { method: 'POST', headers: ADMIN_HDR, body: { requestId: 'cron-app-00002', expectedRevision: 1 } });

  mail.sent.length = 0;
  failTarget = 'ng@example.invalid';
  // 2026-12-09 19:00 JST (2026-12-09T10:00:00Z): bAuto's deadline (17:00) passed, and 2026-12-10 reminders are due
  s.setNow('2026-12-09T10:00:00Z');
  const res = await s.call('/api/cron/run-scheduled', { method: 'POST', headers: schedHdr });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    autoConfirmed: 1,
    remindersSent: 1,
    remindersFailed: 1,
    reviewRequestsSent: 0,
    reviewRequestsFailed: 0,
    notificationsRetried: 0,
    notificationsUnresolved: 0,
    errors: 0,
    errorsByStep: { autoConfirm: 0, reminder: 0, reviewRequest: 0, retry: 0 }
  });

  // Successful booking received reminder; failed booking has reminder.error stored
  assert.ok(mail.sent.some(m => m.to === 'ok@example.invalid' && m.subject.includes('明日のご予約のお知らせ')));
  const list = await s.call('/api/admin/reservations?from=2026-12-10&to=2026-12-10', { headers: ADMIN_HDR });
  const ngRec = list.body.find(r => r.id === bNg.body.reservation.id);
  const okRec = list.body.find(r => r.id === bOk.body.reservation.id);
  assert.equal(ngRec.reminder.error, 'SMTP failure');
  assert.ok(okRec.reminder.sentAt);
});

test('concurrent runScheduled (Promise.all) sends each reminder strictly once', async t => {
  const sent = [];
  const slowMail = {
    sent,
    sendMail: async m => {
      await new Promise(r => setTimeout(r, 15));
      sent.push(m);
      return { messageId: 'm-' + sent.length };
    }
  };
  const schedTok = 'sched-' + 'y'.repeat(34);
  const s = await start({ env: { ...MAIL_ENV, SCHEDULER_TOKEN: schedTok }, mail: slowMail, nowIso: '2026-12-08T01:00:00Z' });
  t.after(s.close);

  const b1 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'conc-rem-00001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '同時1', phone: '09060000001', email: 'c1@example.invalid' } }
  });
  const b2 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'conc-rem-00002', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: '同時2', phone: '09060000002', email: 'c2@example.invalid' } }
  });
  assert.equal(b1.status, 200);
  assert.equal(b2.status, 200);
  sent.length = 0;

  // Trigger two concurrent runScheduled() calls at 2026-12-09 19:00 JST
  s.setNow('2026-12-09T10:00:00Z');
  const [r1, r2] = await Promise.all([s.runScheduled(), s.runScheduled()]);
  assert.equal(r1.reminded.length + r2.reminded.length, 2, 'each of the 2 bookings is reminded once across both concurrent runs');
  assert.equal(sent.filter(m => m.to === 'c1@example.invalid').length, 1);
  assert.equal(sent.filter(m => m.to === 'c2@example.invalid').length, 1);

  // Also test two concurrent HTTP POST /api/cron/run-scheduled calls for a third booking on 2026-12-11
  const b3 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'conc-rem-00003', menuIds: ['cut'], date: '2026-12-11', time: '11:00', customer: { name: '同時3', phone: '09060000003', email: 'c3@example.invalid' } }
  });
  assert.equal(b3.status, 200);
  sent.length = 0;
  s.setNow('2026-12-10T10:00:00Z'); // 2026-12-10 19:00 JST
  const hdr = { Authorization: 'Bearer ' + schedTok };
  const [h1, h2] = await Promise.all([
    s.call('/api/cron/run-scheduled', { method: 'POST', headers: hdr }),
    s.call('/api/cron/run-scheduled', { method: 'POST', headers: hdr })
  ]);
  assert.equal(h1.status, 200);
  assert.equal(h2.status, 200);
  assert.equal(h1.body.remindersSent + h2.body.remindersSent, 1);
  assert.equal(sent.filter(m => m.to === 'c3@example.invalid').length, 1);
});

test('reminders: a run that stops partway leaves the unsent reminders for the next run', async t => {
  // A reminder is claimed right before it is sent, not all at the start of the run.
  // If the run stops on one send (instance stopped, request timed out), only that one is left 'unknown';
  // the reminders after it (in id order) are still sent by the next run.
  let hangNext = false;
  const sent = [];
  const mail = {
    sent,
    sendMail: async m => {
      if (hangNext) { hangNext = false; return new Promise(() => {}); } // this send never finishes
      sent.push(m);
      return { messageId: 'm-' + sent.length };
    }
  };
  const s = await start({ env: MAIL_ENV, mail, nowIso: '2026-12-08T01:00:00Z' }); t.after(s.close);
  const emails = [];
  for (let i = 1; i <= 4; i++) {
    const email = `stop${i}@example.invalid`;
    emails.push(email);
    const b = await s.call('/api/reservations', {
      method: 'POST',
      body: { requestId: 'stop-rem-0000' + i, menuIds: ['cut'], date: '2026-12-10', time: `1${i}:00`, customer: { name: '途中' + i, phone: '0906000010' + i, email } }
    });
    assert.equal(b.status, 200);
  }
  sent.length = 0;

  // 2026-12-09 19:00 JST: the first reminder's send hangs, so this run never finishes.
  s.setNow('2026-12-09T10:00:00Z');
  hangNext = true;
  s.runScheduled();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(sent.length, 0);

  // Next scheduled run 5 minutes later sends the three reminders that were never attempted.
  s.setNow('2026-12-09T10:05:00Z');
  const next = await s.runScheduled();
  assert.equal(next.reminded.length, 3);
  const reached = emails.filter(e => sent.some(m => m.to === e));
  assert.equal(reached.length, 3, 'every reminder except the stuck one is sent');

  // The stuck one is reported once as 'unknown' after 10 minutes, and nothing is sent twice.
  s.setNow('2026-12-09T10:15:00Z');
  await s.runScheduled();
  const open = (await s.call('/api/admin/notifications?status=open', { headers: ADMIN_HDR })).body;
  const list = Array.isArray(open) ? open : open.notifications;
  assert.equal(list.filter(n => n.type === 'reminder' && n.status === 'unknown').length, 1);
  for (const e of emails) assert.ok(sent.filter(m => m.to === e).length <= 1);
});
