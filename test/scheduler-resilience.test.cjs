'use strict';
// Tests for Fix C: step isolation in runScheduled (autoConfirm / reminder / retry),
// per-item isolation in reminders and notification retryDue, recoverStale failure isolation,
// LINE fetch timeout with AbortController + notification queue retry with X-Line-Retry-Key,
// and /api/cron/run-scheduled error counts.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../examples/line-booking/server.cjs');
const { createLine } = require('../examples/line-booking/line.cjs');
const sample = require('../examples/sample-salon/config.json');

const BASE_ENV = {
  CANCEL_SECRET: 'c'.repeat(40),
  ADMIN_TOKEN: 'admin-token-0123456789',
  SCHEDULER_TOKEN: 'sched-' + 's'.repeat(34),
  PUBLIC_URL: 'https://booking.example',
  LINE_LOGIN_CHANNEL_ID: '1000000000',
  LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access-token'
};
const MAIL_ENV = { OWNER_EMAIL: 'owner@example.invalid', GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop' };
const ADMIN_HDR = { Authorization: 'Bearer ' + BASE_ENV.ADMIN_TOKEN };
const SCHED_HDR = { Authorization: 'Bearer ' + BASE_ENV.SCHEDULER_TOKEN };
const UID_1 = 'U' + '1'.repeat(32);
const UID_2 = 'U' + '2'.repeat(32);

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-sched-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeMail({ shouldFail = () => false } = {}) {
  const sent = [];
  return {
    sent,
    sendMail: async m => {
      if (shouldFail(m)) throw new Error('SMTP fail');
      sent.push(m);
      return { messageId: 'm-' + sent.length };
    }
  };
}

function fakeFetch({ pushHandler = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: opts.headers || {}, body: opts.body });
    if (u.endsWith('/oauth2/v2.1/verify')) {
      const p = new URLSearchParams(opts.body);
      const tok = p.get('id_token');
      const sub = tok === 'tok-1' ? UID_1 : tok === 'tok-2' ? UID_2 : null;
      return { ok: !!sub, status: sub ? 200 : 400, json: async () => sub ? { sub, name: 'LINE客' } : { error: 'bad' } };
    }
    if (u.includes('/v2/bot/profile/')) {
      return { ok: true, status: 200, json: async () => ({ userId: UID_1 }) };
    }
    if (u.endsWith('/v2/bot/message/push') && pushHandler) {
      return pushHandler(u, opts);
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}

async function start({ env = MAIL_ENV, config = {}, mail = fakeMail(), fetchOpts = {}, nowIso = '2026-12-08T01:00:00Z', lineTimeoutMs = 50 } = {}) {
  let currentNow = new Date(nowIso);
  const f = fakeFetch(fetchOpts);
  const logs = [];
  const app = createApp({
    env: { ...BASE_ENV, ...env, SALON_CONFIG: tmpConfig({ ...sample, ...config }) },
    fetchImpl: f.fetchImpl,
    mailTransport: mail,
    now: () => new Date(currentNow.getTime()),
    log: { error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) },
    lineTimeoutMs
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
  return {
    ...app, ...f, mail, call, logs,
    setNow: iso => { currentNow = new Date(iso); },
    addMinutes: mins => { currentNow = new Date(currentNow.getTime() + mins * 60 * 1000); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('autoConfirmDue throwing does not stop reminders or retryDue; errors records step autoConfirm and /api/cron/run-scheduled reports error count', async t => {
  let failCust = true;
  const mail = fakeMail({ shouldFail: m => failCust && m.to === 'retry@example.invalid' });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' });
  t.after(s.close);

  // Booking 1: fails initial confirmation mail -> queued for retry
  const b1 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'c1-retry-0001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '再送客', phone: '09010000001', email: 'retry@example.invalid' } }
  });
  assert.equal(b1.status, 200);
  // Booking 2: succeeds initial confirmation mail -> due for reminder on 2026-12-09 19:00 JST
  const b2 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'c1-rem-000001', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: 'リマインド客', phone: '09010000002', email: 'rem@example.invalid' } }
  });
  assert.equal(b2.status, 200);

  failCust = false;
  mail.sent.length = 0;
  s.setNow('2026-12-09T10:00:00Z'); // 2026-12-09 19:00 JST (both retry and reminder due)

  // Make the very first days read (autoConfirmDue runs first and reads the days around now) throw
  const origGet = s.store.get;
  let threwAutoConfirm = false;
  s.store.get = async path => {
    if (path.startsWith('days/') && !threwAutoConfirm) {
      threwAutoConfirm = true;
      throw new Error('autoConfirm DB outage');
    }
    return origGet.call(s.store, path);
  };

  const cronRes = await s.call('/api/cron/run-scheduled', { method: 'POST', headers: SCHED_HDR });
  s.store.get = origGet;

  assert.equal(cronRes.status, 200);
  assert.equal(cronRes.body.autoConfirmed, 0);
  assert.equal(cronRes.body.remindersSent, 2, 'reminders still ran after autoConfirm error');
  assert.equal(cronRes.body.notificationsRetried, 1, 'retryDue still ran after autoConfirm error');
  assert.equal(cronRes.body.errors, 1);
  assert.deepEqual(cronRes.body.errorsByStep, { autoConfirm: 1, reminder: 0, reviewRequest: 0, retry: 0 });
  assert.ok(s.logs.some(l => l.includes('定期処理でエラー（工程：自動確定）') && l.includes('autoConfirm DB outage')));
});

test('reminder loop: 2nd of 3 fails inside recordReminderResult -> 1st and 3rd still send and retryDue still runs', async t => {
  let failInitial = true;
  const mail = fakeMail({ shouldFail: m => failInitial && m.to === 'ret@example.invalid' });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' });
  t.after(s.close);

  // Create 3 bookings for 2026-12-10 plus 1 queued retry
  const ids = [];
  for (let i = 1; i <= 3; i++) {
    const r = await s.call('/api/reservations', {
      method: 'POST',
      body: { requestId: 'c2-rem-0000' + i, menuIds: ['cut'], date: '2026-12-10', time: `1${i}:00`, customer: { name: '客' + i, phone: '0902000000' + i, email: `c${i}@example.invalid` } }
    });
    assert.equal(r.status, 200);
    ids.push(r.body.reservation.id);
  }
  const retRes = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'c2-ret-000001', menuIds: ['cut'], date: '2026-12-11', time: '11:00', customer: { name: '再送', phone: '09020000099', email: 'ret@example.invalid' } }
  });
  assert.equal(retRes.status, 200);

  failInitial = false;
  mail.sent.length = 0;
  s.setNow('2026-12-09T10:00:00Z'); // 19:00 JST

  // Determine exact order dueIds will be processed
  const dueOrder = await s.svc.listDueReminders();
  assert.equal(dueOrder.length, 3);
  const secondId = dueOrder[1];

  // Make recordReminderResult fail specifically for the 2nd reminder (when writing sentAt)
  const origTx = s.store.runTransaction;
  let failedSecond = false;
  s.store.runTransaction = async fn => {
    return origTx.call(s.store, async tx => {
      const wrappedTx = {
        get: p => tx.get(p),
        getAll: ps => tx.getAll(ps),
        delete: p => tx.delete(p),
        set: (p, val) => {
          if (p === 'reservations/' + secondId && val?.reminder?.sentAt && !failedSecond) {
            failedSecond = true;
            throw new Error('recordReminderResult write error');
          }
          return tx.set(p, val);
        }
      };
      return fn(wrappedTx);
    });
  };

  const out = await s.runScheduled();
  s.store.runTransaction = origTx;

  assert.equal(out.reminded.length, 2, '1st and 3rd reminders succeeded');
  assert.ok(out.reminded.includes(dueOrder[0]));
  assert.ok(out.reminded.includes(dueOrder[2]));
  assert.equal(out.notificationsRetried, 1, 'retryDue still ran');
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].step, 'reminder');
  assert.equal(out.errors[0].id, secondId);
  assert.match(out.errors[0].message, /recordReminderResult write error/);
  assert.ok(s.logs.some(l => l.includes(`定期処理でエラー（工程：リマインド、予約ID：${secondId}）`)));
});

test('retryDue: store.get failure on one notification does not block later retries; stuck sending item is recovered by recoverStale after 10 min', async t => {
  let failCust = true;
  const mail = fakeMail({ shouldFail: m => failCust && m.to !== 'owner@example.invalid' });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' });
  t.after(s.close);

  const b1 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'c3-ret-000001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '再送1', phone: '09030000001', email: 'r1@example.invalid' } }
  });
  const b2 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'c3-ret-000002', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: '再送2', phone: '09030000002', email: 'r2@example.invalid' } }
  });
  assert.equal(b1.status, 200);
  assert.equal(b2.status, 200);

  const notifs = Object.entries(s.store.dump()).filter(([k]) => k.startsWith('notifications/')).map(([, v]) => v);
  assert.equal(notifs.length, 2);
  const firstResId = notifs[0].reservationId;
  const firstNotifId = notifs[0].id;
  const secondNotifId = notifs[1].id;

  failCust = false;
  mail.sent.length = 0;
  s.addMinutes(5);

  // Throw on store.get for firstResId inside retryDue (after claim transitioned it to 'sending')
  const origGet = s.store.get;
  s.store.get = async p => {
    // Only the retry's own read fails (the scan of upcoming bookings reads the same document first).
    if (p === 'reservations/' + firstResId && !new Error().stack.includes('activeReservationsBetween')) throw new Error('transient store.get error');
    return origGet.call(s.store, p);
  };

  const out = await s.runScheduled();
  s.store.get = origGet;

  assert.equal(out.notificationsRetried, 1, 'second notification was still retried');
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].step, 'retry');
  assert.equal(out.errors[0].id, firstResId);
  assert.equal(s.store.dump()['notifications/' + secondNotifId].status, 'sent');
  assert.equal(s.store.dump()['notifications/' + firstNotifId].status, 'sending', 'first item remains in sending state');

  // 10 minutes later, recoverStale picks up the stuck 'sending' item as 'unknown'
  s.addMinutes(10);
  await s.runScheduled();
  assert.equal(s.store.dump()['notifications/' + firstNotifId].status, 'unknown');
});

test('LINE fetch hanging (unresolved Promise) times out at timeoutMs, queues for retry with same X-Line-Retry-Key, and does not block subsequent items', async t => {
  let pushCount = 0;
  let hangFirst = true;
  const s = await start({
    lineTimeoutMs: 40,
    nowIso: '2026-12-08T01:00:00Z',
    fetchOpts: {
      pushHandler: async () => {
        pushCount++;
        if (hangFirst && pushCount === 1) return new Promise(() => {}); // never resolves!
        return { ok: true, status: 200, json: async () => ({}) };
      }
    }
  });
  t.after(s.close);

  // Booking 1: LINE push hangs -> times out in ~40ms, queued for retry
  const b1 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'c4-to-000001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: 'タイムアウト1', phone: '09040000001' }, lineIdToken: 'tok-1' }
  });
  assert.equal(b1.status, 200);

  // Booking 2: next LINE push succeeds immediately
  const b2 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'c4-to-000002', menuIds: ['cut'], date: '2026-12-10', time: '12:00', customer: { name: 'タイムアウト2', phone: '09040000002' }, lineIdToken: 'tok-2' }
  });
  assert.equal(b2.status, 200);

  const notifs = Object.entries(s.store.dump()).filter(([k]) => k.startsWith('notifications/')).map(([, v]) => v);
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].reservationId, b1.body.reservation.id);
  assert.equal(notifs[0].status, 'retrying');
  assert.equal(notifs[0].lastError, 'LINE push timeout');

  // 5 minutes later: retry succeeds with the EXACT same X-Line-Retry-Key
  hangFirst = false;
  s.addMinutes(5);
  const ret = await s.runScheduled();
  assert.equal(ret.notificationsRetried, 1);
  assert.equal(s.store.dump()['notifications/' + notifs[0].id].status, 'sent');

  const b1Pushes = s.calls.filter(c => c.url.endsWith('/push') && JSON.parse(c.body).to === UID_1);
  assert.equal(b1Pushes.length, 2);
  assert.equal(b1Pushes[0].headers['X-Line-Retry-Key'], b1Pushes[1].headers['X-Line-Retry-Key']);
});

test('createLine timeouts cover push, reply, verifyIdToken, and isFriend', async () => {
  const hangingFetch = () => new Promise(() => {});
  const line = createLine({ loginChannelId: '123', channelAccessToken: 'tok', fetchImpl: hangingFetch, timeoutMs: 30, log: { error() {} } });

  const pushRes = await line.push(UID_1, 'hello');
  assert.deepEqual(pushRes, { ok: false, error: 'LINE push timeout' });

  const replyRes = await line.reply('rt-1', 'hello');
  assert.equal(replyRes, false);

  const friendRes = await line.isFriend(UID_1);
  assert.equal(friendRes, null);

  await assert.rejects(() => line.verifyIdToken('tok'), /timeout/i);
});

test('retryDue still retries pending notifications even if recoverStale throws', async t => {
  let failCust = true;
  const mail = fakeMail({ shouldFail: m => failCust && m.to === 'rec@example.invalid' });
  const s = await start({ mail, nowIso: '2026-12-08T01:00:00Z' });
  t.after(s.close);

  const b = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'c5-rec-000001', menuIds: ['cut'], date: '2026-12-10', time: '10:30', customer: { name: '復旧客', phone: '09050000001', email: 'rec@example.invalid' } }
  });
  assert.equal(b.status, 200);

  failCust = false;
  mail.sent.length = 0;
  s.addMinutes(5);

  // Throw on the first store.list('notifications/') inside recoverStale, succeed on the second inside retryDue
  const origList = s.store.list;
  let notifListCount = 0;
  s.store.list = async prefix => {
    if (prefix === 'notifications/') {
      notifListCount++;
      if (notifListCount === 1) throw new Error('recoverStale list failed');
    }
    return origList.call(s.store, prefix);
  };

  const out = await s.runScheduled();
  s.store.list = origList;

  assert.equal(out.notificationsRetried, 1, 'retryDue still processed notifications after recoverStale failure');
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].step, 'retry');
  assert.match(out.errors[0].message, /recoverStale list failed/);
});
