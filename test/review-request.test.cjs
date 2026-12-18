'use strict';
// 口コミ案内 (notify.reviewRequest): one message after a visit with the links the owner registered.
// Times are salon time (Asia/Tokyo, UTC+9); the suite also runs under other host time zones (npm run test:tz).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeConfig, createBookingService, createMemoryStore } = require('../src/index.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const { reviewRequestNoticeFor } = require('../examples/line-booking/customer-notify.cjs');
const sample = require('../examples/sample-salon/config.json');

const BASE_ENV = {
  CANCEL_SECRET: 'v'.repeat(40),
  ADMIN_TOKEN: 'admin-token-review-0123456789',
  SCHEDULER_TOKEN: 's'.repeat(40),
  PUBLIC_URL: 'https://booking.example',
  LINE_LOGIN_CHANNEL_ID: '1000000000',
  LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access-token',
  OWNER_EMAIL: 'owner@example.invalid',
  GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop'
};
const ADMIN_HDR = { Authorization: 'Bearer ' + BASE_ENV.ADMIN_TOKEN };
const LINE_UID = 'U' + 'b'.repeat(32);
const LINKS = [{ label: 'Googleマップ', url: 'https://maps.example/review?id=1' }, { label: 'ホットペッパー', url: 'https://hp.example/salon/review' }];
const STAFF = { kind: 'store', staffId: 'owner-1' };
const CUSTOMER = { kind: 'customer' };

let seq = 0;
const rid = () => 'rv-req-' + String(++seq).padStart(6, '0');

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-review-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeMail() {
  const sent = [];
  return { sent, sendMail: async m => { sent.push(m); return { messageId: 'm-' + sent.length }; } };
}

async function start({ reviewRequest, failPush = () => false, nowIso = '2026-12-08T00:00:00Z' } = {}) {
  let currentNow = new Date(nowIso);
  const pushes = [];
  const fetchImpl = async (url, opts) => {
    if (url.endsWith('/oauth2/v2.1/verify')) {
      const ok = new URLSearchParams(opts.body).get('id_token') === 'good-id-token';
      return { ok, status: ok ? 200 : 400, json: async () => ok ? { sub: LINE_UID, name: 'LINE客' } : { error: 'invalid' } };
    }
    if (url.endsWith('/v2/bot/message/push')) {
      const body = JSON.parse(opts.body);
      if (failPush(body)) return { ok: false, status: 500, json: async () => ({ message: 'internal' }) };
      pushes.push(body);
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const mail = fakeMail();
  const config = { ...sample, notify: { ...(sample.notify || {}), ...(reviewRequest ? { reviewRequest } : {}) } };
  const app = createApp({
    env: { ...BASE_ENV, SALON_CONFIG: tmpConfig(config) },
    fetchImpl, mailTransport: mail, now: () => currentNow,
    log: { error: () => {}, warn: () => {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, body: ct.includes('json') ? await res.json() : await res.text() };
  };
  const reviewMails = () => mail.sent.filter(m => /ご来店ありがとうございました/.test(m.subject));
  const reviewPushes = () => pushes.filter(p => /ご感想/.test(p.messages[0].text));
  return {
    ...app, call, pushes, mail, reviewMails, reviewPushes,
    setNow: iso => { currentNow = new Date(iso); },
    close: () => new Promise(r => app.server.close(r))
  };
}

const webBooking = (s, { time = '10:30', date = '2026-12-10', name = '口コミ 花子', phone = '09011112222', email = 'hanako@example.invalid' } = {}) =>
  s.call('/api/reservations', { method: 'POST', body: { requestId: rid(), menuIds: ['cut'], date, time, customer: { name, phone, email } } });
const lineBooking = (s, { time = '10:30', date = '2026-12-10' } = {}) =>
  s.call('/api/reservations', { method: 'POST', body: { requestId: rid(), menuIds: ['cut'], date, time, customer: { name: 'LINE客', phone: '09033334444' }, lineIdToken: 'good-id-token' } });

async function saveLinks(s, links) {
  const cur = await s.call('/api/admin/settings', { headers: ADMIN_HDR });
  return s.call('/api/admin/settings', { method: 'POST', headers: ADMIN_HDR, body: { patch: { notify: { reviewRequest: { links } } }, expectedRevision: cur.body.revision } });
}

// ------------------------------------------------------------------ config

test('config: defaults, https-only links (max 3, label up to 20) and Japanese errors', () => {
  const def = normalizeConfig(sample).notify.reviewRequest;
  assert.deepEqual(JSON.parse(JSON.stringify(def)), {
    links: [], delayMinutes: 180, quietHours: { start: '21:00', end: '09:00' }, intervalDays: 180, message: null, sendBy: 'line_or_email'
  });
  const withLinks = rr => normalizeConfig({ ...sample, notify: { reviewRequest: rr } });
  assert.equal(withLinks({ links: LINKS }).notify.reviewRequest.links.length, 2);
  assert.equal(withLinks({ links: LINKS, sendBy: 'line', quietHours: null }).notify.reviewRequest.sendBy, 'line');
  assert.throws(() => withLinks({ links: [{ label: 'G', url: 'http://maps.example/x' }] }), /https:\/\/ から始まるものだけ/);
  assert.throws(() => withLinks({ links: [{ label: 'G', url: 'javascript:alert(1)' }] }), /https:\/\/ から始まるものだけ/);
  assert.throws(() => withLinks({ links: [{ label: 'G', url: 'https://maps.example/a b' }] }), /使えない文字/);
  assert.throws(() => withLinks({ links: [{ label: 'G', url: 'https://maps.example/"><x' }] }), /使えない文字/);
  assert.throws(() => withLinks({ links: [{ label: 'G', url: 'https://例え.jp/' }] }), /使えない文字/);
  assert.throws(() => withLinks({ links: [{ label: 'G', url: 'https://user:pw@maps.example/' }] }), /URLの形が正しくありません/);
  assert.throws(() => withLinks({ links: [{ label: '', url: 'https://maps.example/' }] }), /名前.*入れてください/);
  assert.throws(() => withLinks({ links: [{ label: 'あ'.repeat(21), url: 'https://maps.example/' }] }), /20文字まで/);
  assert.throws(() => withLinks({ links: [1, 2, 3, 4].map(i => ({ label: 'L' + i, url: 'https://maps.example/' + i })) }), /3件まで/);
  assert.throws(() => withLinks({ links: LINKS, sendBy: 'email' }), /sendBy/);
  assert.throws(() => withLinks({ links: LINKS, delayMinutes: -1 }), /delayMinutes/);
  assert.throws(() => withLinks({ links: LINKS, extra: 1 }), /notify\.reviewRequest\.extra は使えません/);
});

test('message: links with labels, stop link only in the e-mail, 「このたびは」 when sent on a later day', () => {
  const cfg = normalizeConfig({ ...sample, notify: { reviewRequest: { links: LINKS } } });
  const r = { id: 'x', kind: 'reservation', customer: { name: '花子' }, start: { date: '2026-12-10', time: '10:30' }, end: { date: '2026-12-10', time: '11:30' } };
  const n = reviewRequestNoticeFor(r, cfg, { stopUrl: 'https://booking.example/review-stop.html#k=c1&s=x' });
  assert.match(n.text, /^花子 様\n\n本日はご来店ありがとうございました。よろしければ、ご感想をお聞かせください。/);
  assert.match(n.text, /▼Googleマップ\nhttps:\/\/maps\.example\/review\?id=1/);
  assert.match(n.text, /今後この案内が不要な方はこちら：\nhttps:\/\/booking\.example\/review-stop\.html/);
  assert.doesNotMatch(n.lineText, /review-stop/);
  assert.match(n.lineText, /▼ホットペッパー\nhttps:\/\/hp\.example\/salon\/review/);
  assert.match(reviewRequestNoticeFor(r, cfg, { sentOnVisitDay: false }).text, /このたびはご来店ありがとうございました/);
  assert.equal(reviewRequestNoticeFor(r, normalizeConfig(sample)), null);
});

// ------------------------------------------------------------------ server: timing, once, registration time

test('no links: nothing is sent; links saved after a visit ended: that visit gets nothing, later visits do', async t => {
  const s = await start(); t.after(s.close);
  const early = await webBooking(s, { time: '10:30' }); // ends 11:30
  const late = await webBooking(s, { time: '14:00', phone: '09055556666', name: '後藤 次郎', email: 'jiro@example.invalid' }); // ends 15:00
  assert.equal(early.status, 200); assert.equal(late.status, 200);

  s.setNow('2026-12-10T05:40:00Z'); // 14:40, the early visit is due if links existed
  await s.runScheduled();
  assert.equal(s.reviewMails().length, 0);

  const bad = await saveLinks(s, [{ label: 'G', url: 'http://maps.example/' }]);
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /https:\/\/ から始まるものだけ/);
  const ok = await saveLinks(s, LINKS);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.settings.effective.notify.reviewRequest.links, LINKS);

  await s.runScheduled();
  assert.equal(s.reviewMails().length, 0, 'a visit that ended before the links were registered gets nothing');

  s.setNow('2026-12-10T08:59:00Z'); // 17:59, late visit due at 18:00
  await s.runScheduled();
  assert.equal(s.reviewMails().length, 0);
  s.setNow('2026-12-10T09:00:00Z'); // 18:00
  const out = await s.runScheduled();
  assert.equal(out.reviewed.length, 1);
  const mails = s.reviewMails();
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'jiro@example.invalid');
  assert.match(mails[0].text, /本日はご来店ありがとうございました/);
  assert.match(mails[0].text, /https:\/\/maps\.example\/review\?id=1/);

  // Once only.
  s.setNow('2026-12-10T10:00:00Z');
  await s.runScheduled();
  assert.equal(s.reviewMails().length, 1);

  // Store screen: sent (time) on the booking; customers never see the record.
  const list = await s.call('/api/admin/reservations?from=2026-12-10&to=2026-12-10&includeInactive=1', { headers: ADMIN_HDR });
  const rec = list.body.find(r => r.id === late.body.reservation.id);
  assert.ok(rec.reviewRequest.sentAt);
  const cust = await s.call('/api/reservations/' + late.body.reservation.id, { headers: { 'x-cancel-token': new URL(late.body.cancelUrl).hash.match(/token=([^&]+)/)[1] } });
  assert.equal(cust.status, 200);
  assert.equal(cust.body.reviewRequest, undefined);
  const biz = await s.call('/api/admin/business-days?from=2026-12-10&to=2026-12-10', { headers: ADMIN_HDR });
  assert.equal(biz.body.reviewRequestOn, true);
});

test('3 hours after the end; a send time in the night (21:00-09:00) moves to 09:00 and says 「このたびは」', async t => {
  const s = await start({ reviewRequest: { links: LINKS } }); t.after(s.close);
  s.setNow('2026-12-08T00:00:00Z');
  await s.runScheduled(); // links from config.json count from the first run
  const day = await webBooking(s, { time: '10:30' }); // ends 11:30 → 14:30
  const night = await lineBooking(s, { time: '18:00' }); // ends 19:00 → 22:00 → next day 09:00
  assert.equal(day.status, 200); assert.equal(night.status, 200);

  s.setNow('2026-12-10T05:29:00Z'); // 14:29
  await s.runScheduled();
  assert.equal(s.reviewMails().length, 0);
  s.setNow('2026-12-10T05:30:00Z'); // 14:30
  await s.runScheduled();
  assert.equal(s.reviewMails().length, 1);

  s.setNow('2026-12-10T13:00:00Z'); // 22:00
  await s.runScheduled();
  s.setNow('2026-12-10T23:59:00Z'); // 08:59 next day
  await s.runScheduled();
  assert.equal(s.reviewPushes().length, 0);
  s.setNow('2026-12-11T00:00:00Z'); // 09:00
  await s.runScheduled();
  const pushes = s.reviewPushes();
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].to, LINE_UID);
  assert.match(pushes[0].messages[0].text, /このたびはご来店ありがとうございました/);
  assert.doesNotMatch(pushes[0].messages[0].text, /review-stop/);
});

test('two scheduled runs at the same time send one message', async t => {
  const s = await start({ reviewRequest: { links: LINKS } }); t.after(s.close);
  await s.runScheduled();
  await webBooking(s);
  s.setNow('2026-12-10T06:00:00Z');
  const [a, b] = await Promise.all([s.runScheduled(), s.runScheduled()]);
  assert.equal(a.reviewed.length + b.reviewed.length, 1);
  assert.equal(s.reviewMails().length, 1);
  const cron = await s.call('/api/cron/run-scheduled', { method: 'POST', headers: { Authorization: 'Bearer ' + BASE_ENV.SCHEDULER_TOKEN } });
  assert.equal(cron.status, 200);
  assert.equal(cron.body.reviewRequestsSent, 0);
  assert.equal(s.reviewMails().length, 1);
});

test('a failed send is retried by the notification queue and listed as unresolved after 3 attempts', async t => {
  const s = await start({ reviewRequest: { links: LINKS }, failPush: body => /ご感想/.test(body.messages[0].text) }); t.after(s.close);
  await s.runScheduled();
  await lineBooking(s);
  s.setNow('2026-12-10T06:00:00Z');
  const out = await s.runScheduled();
  assert.equal(out.reviewFailed.length, 1);
  let open = await s.call('/api/admin/notifications', { headers: ADMIN_HDR });
  const item = open.body.find(n => n.type === 'review_request');
  assert.ok(item, JSON.stringify(open.body));
  assert.equal(item.status, 'retrying');
  s.setNow('2026-12-10T06:06:00Z'); await s.runScheduled(); // attempt 2
  s.setNow('2026-12-10T06:22:00Z'); await s.runScheduled(); // attempt 3
  open = await s.call('/api/admin/notifications', { headers: ADMIN_HDR });
  assert.equal(open.body.find(n => n.type === 'review_request').status, 'unresolved');
  // Not claimed again by the scheduled run (one per booking).
  s.setNow('2026-12-10T08:00:00Z'); await s.runScheduled();
  assert.equal(s.reviewPushes().length, 0);
});

test('stop link: a wrong signature does nothing; the right one stops later requests for that customer', async t => {
  const s = await start({ reviewRequest: { links: LINKS } }); t.after(s.close);
  await s.runScheduled();
  await webBooking(s, { date: '2026-12-10' });
  await webBooking(s, { date: '2026-12-11' });
  s.setNow('2026-12-10T06:00:00Z');
  await s.runScheduled();
  const mail = s.reviewMails()[0];
  const m = mail.text.match(/review-stop\.html#k=([^&\s]+)&s=([^\s]+)/);
  assert.ok(m, mail.text);
  const k = decodeURIComponent(m[1]), sig = decodeURIComponent(m[2]);
  const page = await s.call('/review-stop.html');
  assert.equal(page.status, 200);
  assert.match(page.body, /今後は受け取らない/);
  const wrong = await s.call('/api/review-request/stop', { method: 'POST', body: { k, s: sig.slice(0, -2) + 'xx' } });
  assert.equal(wrong.status, 400);
  const other = await s.call('/api/review-request/stop', { method: 'POST', body: { k: 'c' + '0'.repeat(24), s: sig } });
  assert.equal(other.status, 400);
  const right = await s.call('/api/review-request/stop', { method: 'POST', body: { k, s: sig } });
  assert.equal(right.status, 200);
  // intervalDays aside, the next visit is not asked because the customer stopped it.
  s.setNow('2026-12-11T06:00:00Z');
  await s.runScheduled();
  assert.equal(s.reviewMails().length, 1);
  const list = await s.call('/api/admin/reservations?from=2026-12-11&to=2026-12-11', { headers: ADMIN_HDR });
  assert.equal(list.body[0].reviewRequest.reason, 'stopped');
});

test('sendBy "line": LINE customers only, never e-mail', async t => {
  const s = await start({ reviewRequest: { links: LINKS, sendBy: 'line' } }); t.after(s.close);
  await s.runScheduled();
  await webBooking(s, { time: '10:30' });
  await lineBooking(s, { time: '12:00' });
  s.setNow('2026-12-10T08:00:00Z'); // 17:00, both due
  await s.runScheduled();
  assert.equal(s.reviewMails().length, 0);
  assert.equal(s.reviewPushes().length, 1);
});

// ------------------------------------------------------------------ service: who gets one

function svcWith({ rr = { links: LINKS }, approval = false } = {}) {
  let cur = new Date('2026-12-08T00:00:00Z');
  const store = createMemoryStore();
  const svc = createBookingService({
    config: { ...sample, booking: { ...sample.booking, approval: { ...sample.booking.approval, enabled: approval } }, notify: { ...(sample.notify || {}), reviewRequest: rr } },
    store, cancelSecret: 'k'.repeat(40), now: () => cur
  });
  return { svc, store, setNow: iso => { cur = new Date(iso); } };
}
const cust = (n, extra = {}) => ({ name: '客' + n, phone: '0901000' + String(n).padStart(4, '0'), email: `c${n}@example.invalid`, ...extra });
const book = (svc, n, time, actor = CUSTOMER, extra = {}) => svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time, customer: cust(n, extra) }, actor);

test('service: due list, exclusions, interval and one claim under concurrency', async () => {
  const env = svcWith({ rr: { links: LINKS, intervalDays: 5 } });
  const { svc, setNow } = env;
  await svc.scanReviewRequests();
  const ok = await book(svc, 1, '10:30');
  const cancelled = await book(svc, 2, '11:30');
  const noShow = await book(svc, 3, '12:30');
  const storeMade = await book(svc, 4, '13:30', STAFF);
  const deleted = await book(svc, 5, '14:30');
  const noContact = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '15:30', customer: { name: '連絡先なし', phone: '09099990000' } }, CUSTOMER);
  const again = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-12', time: '10:30', customer: cust(1) }, CUSTOMER);
  const later = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-17', time: '10:30', customer: cust(1) }, CUSTOMER);
  await svc.create({ requestId: rid(), kind: 'block', date: '2026-12-10', time: '16:30', endTime: '17:00', title: '休憩' }, STAFF);
  for (const r of [ok, cancelled, noShow, storeMade, deleted, noContact, again, later]) assert.ok(r.ok, JSON.stringify(r));
  await svc.cancel({ requestId: rid(), reservationId: cancelled.reservation.id, cancelToken: cancelled.cancelToken }, CUSTOMER);
  const ns = await svc.cancel({ requestId: rid(), reservationId: noShow.reservation.id, reason: 'no_show', expectedRevision: noShow.reservation.revision }, STAFF);
  assert.ok(ns.ok, JSON.stringify(ns));

  setNow('2026-12-10T09:00:00Z'); // 18:00: ok/storeMade/deleted/noContact ended 3h+ ago
  const del = await svc.deleteCustomerData({ requestId: rid(), reservationIds: [deleted.reservation.id] }, STAFF);
  assert.ok(del.ok, JSON.stringify(del));

  const scan = await svc.scanReviewRequests();
  assert.deepEqual(scan.due, [ok.reservation.id]);

  // Two claims at once: one wins.
  const [c1, c2] = await Promise.all([svc.claimReviewRequest(ok.reservation.id), svc.claimReviewRequest(ok.reservation.id)]);
  assert.equal([c1, c2].filter(Boolean).length, 1);
  await svc.recordReviewRequestResult(ok.reservation.id, { sent: true });
  assert.deepEqual((await svc.scanReviewRequests()).due, []);

  // Same customer 2 days later: inside intervalDays (5) → skipped as recent. 7 days later: sent.
  setNow('2026-12-12T06:00:00Z');
  assert.deepEqual((await svc.scanReviewRequests()).due, [again.reservation.id]);
  const skipped = await svc.claimReviewRequest(again.reservation.id);
  assert.equal(skipped.reviewRequest.reason, 'recent');
  assert.ok(skipped.reviewRequest.skippedAt);
  setNow('2026-12-17T06:00:00Z');
  const sent = await svc.claimReviewRequest(later.reservation.id);
  assert.ok(sent && !sent.reviewRequest.skippedAt);
});

test('service: pending (approval) bookings get nothing; rejected and withdrawn neither', async () => {
  const { svc, setNow } = svcWith({ approval: true });
  await svc.scanReviewRequests();
  const pending = await book(svc, 11, '10:30');
  const rejected = await book(svc, 12, '11:30');
  const withdrawn = await book(svc, 13, '12:30');
  for (const r of [pending, rejected, withdrawn]) assert.equal(r.reservation.status, 'pending');
  await svc.reject({ requestId: rid(), reservationId: rejected.reservation.id, expectedRevision: rejected.reservation.revision }, STAFF);
  const w = await svc.cancel({ requestId: rid(), reservationId: withdrawn.reservation.id, cancelToken: withdrawn.cancelToken, expectedStatus: 'pending' }, CUSTOMER);
  assert.ok(w.ok, JSON.stringify(w));
  setNow('2026-12-10T09:00:00Z');
  assert.deepEqual((await svc.scanReviewRequests()).due, []);
});

test('service: more than 2 days late is not sent (a stopped scheduler does not send stale thanks)', async () => {
  const { svc, setNow } = svcWith();
  await svc.scanReviewRequests();
  const r = await book(svc, 21, '10:30');
  setNow('2026-12-12T05:30:00Z'); // exactly 2 days after 14:30
  assert.deepEqual((await svc.scanReviewRequests()).due, [r.reservation.id]);
  setNow('2026-12-12T05:31:00Z');
  assert.deepEqual((await svc.scanReviewRequests()).due, []);
});

test('admin.html: 口コミ案内 settings (links only, LINE message note), booking detail row, safety rules', () => {
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/admin.html'), 'utf8');
  assert.match(html, /口コミ案内/);
  assert.match(html, /LINEで送ると、無料プランの月の通数を使います/);
  assert.match(html, /reviewRequest: \{ links \}/);
  assert.match(html, /送信済み（/);
  assert.match(html, /'未送信'/);
  assert.match(html, /review_request: '口コミ案内'/);
  assert.doesNotMatch(html, /\binnerHTML\b/);
  const stop = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/review-stop.html'), 'utf8');
  assert.doesNotMatch(stop, /\binnerHTML\b|\b(window\.)?(confirm|alert)\s*\(/);
  assert.match(stop, /\/api\/review-request\/stop/);
});
