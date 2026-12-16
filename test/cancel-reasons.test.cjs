'use strict';
// Tests for Phase 4-3:
// A. Custom cancel reasons (booking.cancelReasons) with per-reason customer messages & notifyCustomer toggle
// B. Customer withdrawal of pending requests (customer_withdrawn): deadline bypass, atomic races with approve
//    and autoConfirmDue, customer/owner notifications, cancel.html / mypage.html / AI reception / admin.html

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {
  normalizeConfig,
  normalizeCancelReasons,
  DEFAULT_CANCEL_REASONS,
  createBookingService,
  createMemoryStore
} = require('../src/index.cjs');
const { createReception, BUTTONS, WITHDRAW_YES, CANCEL_YES } = require('../src/ai/reception.cjs');
const { customerNoticeFor } = require('../examples/line-booking/customer-notify.cjs');
const { ownerNoticeFor } = require('../examples/line-booking/line.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const SECRET = 'r'.repeat(40);
const ADMIN_TOKEN = 'admin-token-reasons-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const STAFF = { kind: 'store', staffId: 'owner-1' };
const CUSTOMER = { kind: 'customer' };
const USER_A = 'U' + 'a'.repeat(32);
const TOKENS = { 'token-a': USER_A };

let seq = 0;
const rid = () => 'cr-req-' + String(++seq).padStart(6, '0');

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-cr-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeLineFetch(pushes) {
  return async (url, opts) => {
    const u = String(url);
    if (u.includes('/oauth2/v2.1/verify')) {
      const tok = new URLSearchParams(opts.body).get('id_token');
      if (tok && TOKENS[tok]) return { ok: true, status: 200, json: async () => ({ sub: TOKENS[tok], name: 'LINE' }) };
      return { ok: false, status: 400, json: async () => ({ error: 'invalid_token' }) };
    }
    if (u.includes('/bot/message/push')) {
      pushes.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

async function startServer({
  nowIso = '2026-12-01T00:00:00.000Z',
  extraConfig = {},
  failOwnerMail = false,
  failCustomerMail = false
} = {}) {
  let currentNow = new Date(nowIso);
  const pushes = [];
  const mails = [];
  const mailTransport = {
    async sendMail(msg) {
      if (msg.to === 'owner@example.invalid' && failOwnerMail) throw new Error('owner smtp down');
      if (msg.to !== 'owner@example.invalid' && failCustomerMail) throw new Error('customer smtp down');
      mails.push(msg);
      return { messageId: 'm-' + mails.length };
    }
  };
  const cfg = {
    ...sample,
    ...extraConfig,
    booking: { ...sample.booking, ...(extraConfig.booking || {}) },
    notify: {
      owner: 'email',
      customer: { line: true, email: true },
      reminder: { enabled: false, daysBefore: 1, time: '19:00' },
      ...(extraConfig.notify || {})
    }
  };
  const app = createApp({
    env: {
      CANCEL_SECRET: SECRET,
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      LINE_LOGIN_CHANNEL_ID: '1000000000',
      LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access',
      OWNER_EMAIL: 'owner@example.invalid',
      GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop',
      SALON_CONFIG: tmpConfig(cfg)
    },
    fetchImpl: fakeLineFetch(pushes),
    mailTransport,
    now: () => new Date(currentNow.getTime()),
    log: { error() {}, warn() {}, info() {} }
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
    ...app,
    pushes,
    mails,
    call,
    setNow: iso => { currentNow = new Date(iso); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('booking.cancelReasons validation: defaults, Japanese errors for bad id/duplicate/>10/missing required/length, and settings override + reset', async t => {
  // Defaults include 3 standard reasons (weather is no longer included by default)
  const defCfg = normalizeConfig(sample);
  assert.deepEqual(defCfg.booking.cancelReasons.map(x => x.id), ['customer_request', 'store', 'no_show']);
  assert.equal(defCfg.booking.cancelReasons.find(x => x.id === 'no_show').notifyCustomer, false);

  const reqPair = [
    { id: 'customer_request', label: 'お客様のご都合', customerMessage: 'キャンセルを承りました。', notifyCustomer: true },
    { id: 'store', label: '店舗都合', customerMessage: '店舗都合で取り消しました。', notifyCustomer: true }
  ];

  // Bad id formats (uppercase, hyphen, empty, >30 chars, reserved customer_withdrawn)
  for (const badId of ['BadId', 'bad-id', '', 'a'.repeat(31), 'customer_withdrawn']) {
    assert.throws(
      () => normalizeCancelReasons([...reqPair, { id: badId, label: 'テスト', customerMessage: '文面', notifyCustomer: true }]),
      err => err.code === 'invalid_config' && /id|customer_withdrawn/.test(err.details)
    );
  }

  // Duplicate id
  assert.throws(
    () => normalizeCancelReasons([...reqPair, { id: 'store', label: '重複', customerMessage: '文面', notifyCustomer: true }]),
    err => err.code === 'invalid_config' && /重複/.test(err.details)
  );

  // > 10 items
  const eleven = [
    ...reqPair,
    ...Array.from({ length: 9 }, (_, i) => ({ id: 'extra_' + i, label: '理由' + i, customerMessage: '文面', notifyCustomer: true }))
  ];
  assert.throws(
    () => normalizeCancelReasons(eleven),
    err => err.code === 'invalid_config' && /最大10件/.test(err.details)
  );

  // Removing required customer_request or store
  assert.throws(
    () => normalizeCancelReasons([reqPair[0]]),
    err => err.code === 'invalid_config' && /必須の理由/.test(err.details)
  );
  assert.throws(
    () => normalizeCancelReasons([reqPair[1]]),
    err => err.code === 'invalid_config' && /必須の理由/.test(err.details)
  );

  // > 200 chars message rejected; newlines within 200 chars allowed
  assert.throws(
    () => normalizeCancelReasons([
      { ...reqPair[0], customerMessage: 'あ'.repeat(201) },
      reqPair[1]
    ]),
    err => err.code === 'invalid_config' && /200文字以内/.test(err.details)
  );
  const withNewline = normalizeCancelReasons([
    { ...reqPair[0], customerMessage: 'キャンセルを承りました。\nまたお待ちしております。' },
    reqPair[1]
  ]);
  assert.equal(withNewline[0].customerMessage, 'キャンセルを承りました。\nまたお待ちしております。');

  // Settings API: override cancelReasons, verify changedKeys, then reset to defaults
  const s = await startServer();
  t.after(s.close);
  const st0 = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
  assert.deepEqual(st0.effective.booking.cancelReasons.map(x => x.id), ['customer_request', 'store', 'no_show']);
  const biz0 = (await s.call('/api/admin/business-days?from=2026-12-01&to=2026-12-07', { headers: ADMIN_HDR })).body;
  assert.deepEqual(biz0.cancelReasons.map(x => x.id), ['customer_request', 'store', 'no_show']);

  const customList = [
    ...DEFAULT_CANCEL_REASONS.map(x => ({ ...x })),
    { id: 'sick_leave', label: '体調不良', customerMessage: '担当者体調不良のため取り消しました。\n大変申し訳ありません。', notifyCustomer: true }
  ];
  const saved = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { booking: { cancelReasons: customList } } }
  });
  assert.equal(saved.status, 200);
  assert.ok(saved.body.settings.changedKeys.includes('booking.cancelReasons'));
  assert.equal(saved.body.settings.effective.booking.cancelReasons.length, 4);

  const reset = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: saved.body.revision, resetKeys: ['booking.cancelReasons'] }
  });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.settings.changedKeys.includes('booking.cancelReasons'), false);
  assert.equal(reset.body.settings.effective.booking.cancelReasons.length, 3);
});

test('saved shop overrides containing weather are preserved and remain selectable when cancelling', async t => {
  const s = await startServer();
  t.after(s.close);

  // Pre-seed settings/overrides with the legacy 4-item list containing weather (as if saved before default removal)
  const legacyList = [
    ...DEFAULT_CANCEL_REASONS.slice(0, 2).map(x => ({ ...x })),
    {
      id: 'weather',
      label: '天候・災害',
      customerMessage: '天候・災害のため、ご予約を取り消しました。改めてのご予約をお待ちしております。',
      notifyCustomer: true
    },
    { ...DEFAULT_CANCEL_REASONS[2] }
  ];
  await s.store.runTransaction(async tx => {
    tx.set('settings/overrides', {
      revision: 1,
      updatedAt: '2026-11-01T00:00:00.000Z',
      values: { booking: { cancelReasons: legacyList } }
    });
  });

  // Both settings API and business-days (used for cancel radio buttons) expose weather
  const st = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
  assert.deepEqual(st.effective.booking.cancelReasons.map(x => x.id), ['customer_request', 'store', 'weather', 'no_show']);
  assert.ok(st.changedKeys.includes('booking.cancelReasons'));
  const biz = (await s.call('/api/admin/business-days?from=2026-12-01&to=2026-12-07', { headers: ADMIN_HDR })).body;
  assert.deepEqual(biz.cancelReasons.map(x => x.id), ['customer_request', 'store', 'weather', 'no_show']);

  // Updating another setting preserves saved cancelReasons (pruneMatchingDefaults compares against the new 3-item default)
  const upd = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st.revision, patch: { booking: { maxDaysAhead: 45 } } }
  });
  assert.equal(upd.status, 200);
  assert.deepEqual(upd.body.settings.effective.booking.cancelReasons.map(x => x.id), ['customer_request', 'store', 'weather', 'no_show']);

  // Store can still cancel with reason 'weather'
  const b = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '10:30', customer: { name: '保存済 天候', phone: '09011110099' } }
  });
  const c = await s.call(`/api/admin/reservations/${b.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: b.body.reservation.revision, reason: 'weather' }
  });
  assert.equal(c.status, 200);
  assert.equal(c.body.reservation.cancelReason, 'weather');
});

test('per-reason customer messages, notifyCustomer:false skips customer notice & queue while keeping owner notice, and legacy/deleted reason IDs stay safe', async t => {
  const s = await startServer({ failOwnerMail: true, failCustomerMail: true });
  t.after(s.close);

  // 1) Add 'weather' in shop settings, then cancel with weather -> customer notice uses weather message (queued on failure)
  const stInit = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
  const withWeather = [
    ...stInit.effective.booking.cancelReasons.map(x => ({ ...x })),
    {
      id: 'weather',
      label: '天候・災害',
      customerMessage: '天候・災害のため、ご予約を取り消しました。改めてのご予約をお待ちしております。',
      notifyCustomer: true
    }
  ];
  const addWeatherRes = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: stInit.revision, patch: { booking: { cancelReasons: withWeather } } }
  });
  assert.equal(addWeatherRes.status, 200);

  const b1 = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name: '天候 花子', phone: '09011110001', email: 'w@example.invalid' } }
  });
  const c1 = await s.call(`/api/admin/reservations/${b1.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: b1.body.reservation.revision, reason: 'weather' }
  });
  assert.equal(c1.status, 200);
  assert.equal(c1.body.reservation.cancelReason, 'weather');
  const weatherNotice = customerNoticeFor(
    { type: 'cancelled', reservation: c1.body.reservation, actor: STAFF, cancelReason: 'weather' },
    await s.svc.getEffectiveConfig()
  );
  assert.match(weatherNotice.text, /天候・災害のため、ご予約を取り消しました/);
  assert.match(weatherNotice.lineText, /天候・災害のため、ご予約を取り消しました/);

  // 2) Store cancels with no_show (notifyCustomer: false) -> NO customer email, NO customer queue entry!
  const b2 = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '11:00', customer: { name: '無断 太郎', phone: '09011110002', email: 'ns@example.invalid' } }
  });
  const notifsBeforeNoShow = (await s.store.list('notifications/')).length;
  const c2 = await s.call(`/api/admin/reservations/${b2.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: b2.body.reservation.revision, reason: 'no_show' }
  });
  assert.equal(c2.status, 200);
  assert.equal(c2.body.reservation.cancelReason, 'no_show');
  const notifsAfterNoShow = (await s.store.list('notifications/')).length;
  assert.equal(notifsAfterNoShow, notifsBeforeNoShow, 'notifyCustomer:false must NOT enqueue any customer notification');

  // 3) Edit customer_request to notifyCustomer:false -> customer self-cancel skips customer queue, BUT owner queue IS created!
  const st = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
  const mutedCustReasons = st.effective.booking.cancelReasons.map(x =>
    x.id === 'customer_request' ? { ...x, notifyCustomer: false } : x
  );
  await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st.revision, patch: { booking: { cancelReasons: mutedCustReasons } } }
  });

  const b3 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-04', time: '11:00', customer: { name: '自己取消 次郎', phone: '09011110003', email: 'self@example.invalid' } }
  });
  assert.equal(b3.status, 200);
  const tok3 = new URLSearchParams(b3.body.cancelUrl.split('#')[1]).get('token');
  const c3 = await s.call(`/api/reservations/${b3.body.reservation.id}/cancel`, {
    method: 'POST',
    body: { requestId: rid(), cancelToken: tok3 }
  });
  assert.equal(c3.status, 200);
  const cancelNotifsForB3 = (await s.store.list('notifications/'))
    .map(x => x.data)
    .filter(n => n.reservationId === b3.body.reservation.id && n.type === 'cancelled');
  assert.equal(cancelNotifsForB3.filter(n => n.target === 'customer').length, 0, 'no customer notification queued when notifyCustomer=false');
  assert.equal(cancelNotifsForB3.filter(n => n.target === 'owner').length, 1, 'owner notification IS still queued');

  // 4) Legacy / deleted reason ID does not break customerNoticeFor or admin display helper
  const deletedReasonNotice = customerNoticeFor(
    { type: 'cancelled', reservation: { ...b1.body.reservation, cancelReason: 'deleted_old_reason' }, actor: STAFF, cancelReason: 'deleted_old_reason' },
    await s.svc.getEffectiveConfig()
  );
  assert.ok(deletedReasonNotice && deletedReasonNotice.text.includes('ご予約のキャンセルを承りました'));

  // 5) Invalid reason ID refused on store cancel
  const b4 = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-05', time: '11:00', customer: { name: '不正理由 花子', phone: '09011110004' } }
  });
  const badCancel = await s.call(`/api/admin/reservations/${b4.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: b4.body.reservation.revision, reason: 'nonexistent_reason' }
  });
  assert.equal(badCancel.status, 400);
  assert.equal(badCancel.body.code, 'invalid_cancel_reason');
});

test('pending withdrawal bypasses customerCancelMinutesBefore, sends withdraw notices to customer & owner, while confirmed enforces deadline', async t => {
  // Approval ON (autoConfirm 60m before), customerCancelMinutesBefore: 1440 (24h!)
  const s = await startServer({
    nowIso: '2026-12-01T00:00:00.000Z', // 09:00 JST
    extraConfig: {
      booking: {
        ...sample.booking,
        customerCancelMinutesBefore: 1440,
        approval: { enabled: true, autoConfirmMinutesBefore: 60 }
      }
    }
  });
  t.after(s.close);

  // Book for 2026-12-01 13:00 JST (4 hours away -> PAST 24h cancel deadline, still > 60m before autoConfirm -> pending!)
  const bWeb = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '13:00',
      customer: { name: '取下 花子', phone: '09022220001', email: 'wd@example.invalid' }
    }
  });
  assert.equal(bWeb.status, 200);
  assert.equal(bWeb.body.reservation.status, 'pending');
  const tokWeb = new URLSearchParams(bWeb.body.cancelUrl.split('#')[1]).get('token');

  // Withdraw pending WEB booking even though it's past the 24h cancel deadline!
  s.mails.length = 0;
  const wdWeb = await s.call(`/api/reservations/${bWeb.body.reservation.id}/cancel`, {
    method: 'POST',
    body: { requestId: rid(), cancelToken: tokWeb, expectedStatus: 'pending' }
  });
  assert.equal(wdWeb.status, 200);
  assert.equal(wdWeb.body.ok, true);
  assert.equal(wdWeb.body.withdrawn, true);
  assert.equal(wdWeb.body.reservation.status, 'cancelled');
  assert.equal(wdWeb.body.reservation.cancelReason, 'customer_withdrawn');

  // Customer & owner emails carry exact withdraw text!
  const custMail = s.mails.find(m => m.to === 'wd@example.invalid');
  assert.ok(custMail);
  assert.match(custMail.subject, /ご予約リクエスト取り下げのお知らせ/);
  assert.match(custMail.text, /ご予約リクエストを取り下げました。/);
  const ownerMail = s.mails.find(m => m.to === 'owner@example.invalid');
  assert.ok(ownerMail);
  assert.match(ownerMail.text, /リクエストが取り下げられました/);

  // Book via LINE for 15:00 JST (6 hours away -> pending, past 24h cancel deadline)
  const bLine = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '15:00',
      customer: { name: 'LINE 取下子', phone: '09022220002' },
      lineIdToken: 'token-a'
    }
  });
  assert.equal(bLine.status, 200);
  assert.equal(bLine.body.reservation.status, 'pending');

  // LINE My Page lists pending booking with canCancel: true even past 24h deadline!
  const myList = await s.call('/api/line/my-reservations', { method: 'POST', body: { lineIdToken: 'token-a' } });
  assert.equal(myList.status, 200);
  assert.equal(myList.body.reservations.length, 1);
  assert.equal(myList.body.reservations[0].status, 'pending');
  assert.equal(myList.body.reservations[0].canCancel, true);

  // Withdraw via LINE My Page endpoint
  s.pushes.length = 0;
  const wdLine = await s.call(`/api/line/my-reservations/${bLine.body.reservation.id}/cancel`, {
    method: 'POST',
    body: { requestId: rid(), lineIdToken: 'token-a', expectedStatus: 'pending' }
  });
  assert.equal(wdLine.status, 200);
  assert.equal(wdLine.body.withdrawn, true);
  assert.equal(wdLine.body.reservation.cancelReason, 'customer_withdrawn');
  assert.ok(s.pushes.some(p => p.messages[0].text.includes('ご予約リクエストを取り下げました。')));

  // Now create another pending booking, APPROVE it, and verify confirmed booking IS blocked by 24h cancel deadline!
  const bConf = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '15:00',
      customer: { name: '確定済 花子', phone: '09022220003', email: 'conf@example.invalid' }
    }
  });
  const tokConf = new URLSearchParams(bConf.body.cancelUrl.split('#')[1]).get('token');
  await s.call(`/api/admin/reservations/${bConf.body.reservation.id}/approve`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: bConf.body.reservation.revision }
  });
  // Trying with expectedStatus:'pending' -> already_confirmed
  const tryPending = await s.call(`/api/reservations/${bConf.body.reservation.id}/cancel`, {
    method: 'POST',
    body: { requestId: rid(), cancelToken: tokConf, expectedStatus: 'pending' }
  });
  assert.equal(tryPending.status, 409);
  assert.equal(tryPending.body.code, 'already_confirmed');
  assert.match(tryPending.body.message, /すでに確定しています/);

  // Trying normal cancel -> blocked by 24h deadline!
  const tryNormal = await s.call(`/api/reservations/${bConf.body.reservation.id}/cancel`, {
    method: 'POST',
    body: { requestId: rid(), cancelToken: tokConf, expectedStatus: 'confirmed' }
  });
  assert.equal(tryNormal.status, 409);
  assert.equal(tryNormal.body.code, 'cancel_deadline_passed');
});

test('concurrent races: withdraw vs approve AND withdraw vs autoConfirmDue (both directions, strictly one winner across all timezones)', async () => {
  const cfg = {
    ...sample,
    booking: {
      ...sample.booking,
      customerCancelMinutesBefore: 1440,
      approval: { enabled: true, autoConfirmMinutesBefore: 60 }
    }
  };

  // --- Race 1a: approve wins over withdraw ---
  {
    let svc, rId, rRev, tok;
    let injected = false;
    const store = createMemoryStore({
      hooks: {
        beforeCommit: async ({ paths }) => {
          if (!injected && rId && paths.includes('reservations/' + rId) && paths.some(p => p.startsWith('days/'))) {
            injected = true;
            // Owner approves right before customer's withdraw commits!
            const app = await svc.approve({ requestId: rid(), reservationId: rId, expectedRevision: rRev }, STAFF);
            assert.equal(app.ok, true);
          }
        }
      }
    });
    svc = createBookingService({ config: cfg, store, now: () => new Date('2026-12-01T00:00:00.000Z'), cancelSecret: SECRET });
    const b = await svc.create({
      requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00',
      customer: { name: '競合1 花子', phone: '09033330001' }
    }, CUSTOMER);
    rId = b.reservation.id;
    rRev = b.reservation.revision;
    tok = b.cancelToken;

    const wd = await svc.cancel({ requestId: rid(), reservationId: rId, cancelToken: tok, expectedStatus: 'pending' }, CUSTOMER);
    assert.equal(injected, true);
    assert.ok(store.stats.aborts >= 1);
    assert.equal(wd.ok, false);
    assert.equal(wd.code, 'already_confirmed');
    assert.equal(wd.status, 'confirmed');
    assert.equal((await store.get('reservations/' + rId)).data.status, 'confirmed');
  }

  // --- Race 1b: withdraw wins over approve ---
  {
    let svc, rId, rRev, tok;
    let injected = false;
    const store = createMemoryStore({
      hooks: {
        beforeCommit: async ({ paths }) => {
          if (!injected && rId && paths.includes('reservations/' + rId) && !paths.some(p => p.startsWith('days/'))) {
            injected = true;
            // Customer withdraws right before owner's approve commits!
            const wd = await svc.cancel({ requestId: rid(), reservationId: rId, cancelToken: tok, expectedStatus: 'pending' }, CUSTOMER);
            assert.equal(wd.ok, true);
            assert.equal(wd.withdrawn, true);
          }
        }
      }
    });
    svc = createBookingService({ config: cfg, store, now: () => new Date('2026-12-01T00:00:00.000Z'), cancelSecret: SECRET });
    const b = await svc.create({
      requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00',
      customer: { name: '競合2 花子', phone: '09033330002' }
    }, CUSTOMER);
    rId = b.reservation.id;
    rRev = b.reservation.revision;
    tok = b.cancelToken;

    const app = await svc.approve({ requestId: rid(), reservationId: rId, expectedRevision: rRev }, STAFF);
    assert.equal(injected, true);
    assert.ok(store.stats.aborts >= 1);
    assert.equal(app.ok, false);
    assert.equal(app.status, 'cancelled');
    assert.equal(app.cancelReason, 'customer_withdrawn');
    const finalDoc = (await store.get('reservations/' + rId)).data;
    assert.equal(finalDoc.status, 'cancelled');
    assert.equal(finalDoc.cancelReason, 'customer_withdrawn');
  }

  // --- Race 2a: autoConfirmDue wins over withdraw ---
  {
    let svc, rId, tok;
    let injected = false;
    let currentNow = new Date('2026-12-01T00:00:00.000Z');
    const store = createMemoryStore({
      hooks: {
        beforeCommit: async ({ paths }) => {
          if (!injected && rId && paths.includes('reservations/' + rId) && paths.some(p => p.startsWith('days/'))) {
            injected = true;
            // autoConfirmDue commits right before customer's withdraw commits!
            const auto = await svc.autoConfirmDue();
            assert.deepEqual(auto, [rId]);
          }
        }
      }
    });
    svc = createBookingService({ config: cfg, store, now: () => new Date(currentNow.getTime()), cancelSecret: SECRET });
    const b = await svc.create({
      requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00',
      customer: { name: '自動確定競合1', phone: '09033330003' }
    }, CUSTOMER);
    rId = b.reservation.id;
    tok = b.cancelToken;

    // Move clock to 2026-12-02 10:15 JST (= 01:15 UTC), past approvalDeadline (10:00 JST)
    currentNow = new Date('2026-12-02T01:15:00.000Z');
    const wd = await svc.cancel({ requestId: rid(), reservationId: rId, cancelToken: tok, expectedStatus: 'pending' }, CUSTOMER);
    assert.equal(injected, true);
    assert.ok(store.stats.aborts >= 1);
    assert.equal(wd.ok, false);
    assert.equal(wd.code, 'already_confirmed');
    assert.equal((await store.get('reservations/' + rId)).data.status, 'confirmed');
  }

  // --- Race 2b: withdraw wins over autoConfirmDue ---
  {
    let svc, rId, tok;
    let injected = false;
    let currentNow = new Date('2026-12-01T00:00:00.000Z');
    const store = createMemoryStore({
      hooks: {
        beforeCommit: async ({ paths }) => {
          if (!injected && rId && paths.includes('reservations/' + rId) && !paths.some(p => p.startsWith('days/'))) {
            injected = true;
            // Customer withdraws right before autoConfirmDue commits!
            const wd = await svc.cancel({ requestId: rid(), reservationId: rId, cancelToken: tok, expectedStatus: 'pending' }, CUSTOMER);
            assert.equal(wd.ok, true);
            assert.equal(wd.withdrawn, true);
          }
        }
      }
    });
    svc = createBookingService({ config: cfg, store, now: () => new Date(currentNow.getTime()), cancelSecret: SECRET });
    const b = await svc.create({
      requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00',
      customer: { name: '自動確定競合2', phone: '09033330004' }
    }, CUSTOMER);
    rId = b.reservation.id;
    tok = b.cancelToken;

    currentNow = new Date('2026-12-02T01:15:00.000Z');
    const auto = await svc.autoConfirmDue();
    assert.equal(injected, true);
    assert.ok(store.stats.aborts >= 1);
    assert.deepEqual(auto, []);
    const finalDoc = (await store.get('reservations/' + rId)).data;
    assert.equal(finalDoc.status, 'cancelled');
    assert.equal(finalDoc.cancelReason, 'customer_withdrawn');
  }
});

test('AI reception: pending booking shows 「お店の確認待ち」 & 「リクエストを取り下げる」 button, withdraws past deadline, and handles already_confirmed', async () => {
  const store = createMemoryStore();
  const cfg = {
    ...sample,
    booking: {
      ...sample.booking,
      customerCancelMinutesBefore: 1440,
      approval: { enabled: true, autoConfirmMinutesBefore: 60 }
    }
  };
  const now = () => new Date('2026-12-01T00:00:00.000Z'); // 09:00 JST
  const events = [];
  const svc = createBookingService({
    config: cfg, store, now, cancelSecret: SECRET,
    hooks: { onCommitted: e => events.push(e) }
  });
  const fakeAi = { beta: { messages: { create: async () => { throw new Error('AI should not be called for quick buttons'); } } } };
  const reception = createReception({ service: svc, store, client: fakeAi, now });

  // Pending booking at 13:00 JST (4 hours away, past 24h deadline)
  const b1 = await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '13:00',
    customer: { name: 'AI 取下子', phone: '09044440001', lineUserId: USER_A }
  }, CUSTOMER);
  assert.equal(b1.reservation.status, 'pending');

  // Tap 「予約のキャンセル」 -> shows 「お店の確認待ち」 and button 「リクエストを取り下げる」 (NOT blocked by 24h deadline!)
  const ask = await reception.respond({ userId: USER_A, text: BUTTONS.cancel, eventId: 'ev-1' });
  assert.match(ask.text, /お店の確認待ち/);
  assert.ok(ask.quickReply.includes(WITHDRAW_YES));
  assert.equal(ask.quickReply.includes(CANCEL_YES), false);

  // Tap 「リクエストを取り下げる」 -> succeeds as customer_withdrawn!
  const done = await reception.respond({ userId: USER_A, text: WITHDRAW_YES, eventId: 'ev-2' });
  assert.match(done.text, /ご予約リクエストを取り下げました/);
  const stored1 = (await store.get('reservations/' + b1.reservation.id)).data;
  assert.equal(stored1.status, 'cancelled');
  assert.equal(stored1.cancelReason, 'customer_withdrawn');

  // Verify owner notice for AI withdrawal
  const lastEvt = events[events.length - 1];
  const oNotice = ownerNoticeFor(lastEvt);
  assert.match(oNotice.text, /リクエストが取り下げられました/);

  // Now test AI race: user taps 「予約のキャンセル」, then owner approves BEFORE user taps 「リクエストを取り下げる」
  const b2 = await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-01', time: '15:00',
    customer: { name: 'AI 取下子', phone: '09044440001', lineUserId: USER_A }
  }, CUSTOMER);
  const ask2 = await reception.respond({ userId: USER_A, text: BUTTONS.cancel, eventId: 'ev-3' });
  assert.ok(ask2.quickReply.includes(WITHDRAW_YES));

  await svc.approve({ requestId: rid(), reservationId: b2.reservation.id, expectedRevision: b2.reservation.revision }, STAFF);

  const raced = await reception.respond({ userId: USER_A, text: WITHDRAW_YES, eventId: 'ev-4' });
  assert.match(raced.text, /すでに確定しています/);
  assert.equal((await store.get('reservations/' + b2.reservation.id)).data.status, 'confirmed');
});

test('cancel.html, mypage.html, and admin.html have required UI copy, handle legacy/deleted cancelReason safely, and obey safety rules', () => {
  const cancelHtml = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/cancel.html'), 'utf8');
  const mypageHtml = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/mypage.html'), 'utf8');
  const adminHtml = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/admin.html'), 'utf8');

  for (const [name, html] of [['cancel.html', cancelHtml], ['mypage.html', mypageHtml], ['admin.html', adminHtml]]) {
    assert.doesNotMatch(html, /\binnerHTML\b/, `${name} must not use innerHTML`);
    assert.doesNotMatch(html, /\b(window\.)?(confirm|alert)\s*\(/, `${name} must not use confirm/alert`);
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, `${name} must have script`);
    assert.doesNotThrow(() => new vm.Script(m[1]), `${name} script must parse cleanly`);
  }

  for (const txt of ['お店の確認待ち', 'リクエストを取り下げる', 'ご予約リクエストを取り下げました', 'すでに確定しています', 'expectedStatus']) {
    assert.ok(cancelHtml.includes(txt), `cancel.html should include ${txt}`);
    assert.ok(mypageHtml.includes(txt), `mypage.html should include ${txt}`);
  }

  for (const txt of ['取消理由・文面', 'お客様が取り下げ', 'customer_withdrawn', 'formatCancelReasonName', 'booking.cancelReasons', 'お客様に通知しない', '前日リマインドを送る時刻：']) {
    assert.ok(adminHtml.includes(txt), `admin.html should include ${txt}`);
  }
  assert.doesNotMatch(adminHtml, /送信時刻：/, 'admin.html must replace old 送信時刻： label');

  // Verify admin.html's formatCancelReasonName handles store, customer_request, customer_withdrawn, legacy 'weather' (when absent from list), custom weather label, and unknown IDs
  const fnMatch = adminHtml.match(/function formatCancelReasonName\(reasonId\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(fnMatch);
  const sandbox = {
    state: {
      cancelReasons: [
        { id: 'customer_request', label: 'お客様のご都合' },
        { id: 'store', label: '店舗都合' },
        { id: 'no_show', label: '無断キャンセル' }
      ]
    }
  };
  vm.runInNewContext(fnMatch[0] + '; this.fn = formatCancelReasonName;', sandbox);
  assert.equal(sandbox.fn('store'), '店舗都合');
  assert.equal(sandbox.fn('customer_request'), 'お客様のご都合');
  assert.equal(sandbox.fn('no_show'), '無断キャンセル');
  assert.equal(sandbox.fn('weather'), '天候・災害');
  assert.equal(sandbox.fn('customer_withdrawn'), 'お客様が取り下げ');
  assert.equal(sandbox.fn('deleted_old_reason'), 'deleted_old_reason');

  // When a shop defines its own weather label, that custom label takes precedence
  sandbox.state.cancelReasons.push({ id: 'weather', label: '台風・悪天候' });
  assert.equal(sandbox.fn('weather'), '台風・悪天候');
});
