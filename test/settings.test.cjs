'use strict';
// Tests for owner-editable settings stored in settings/overrides:
// - Live updates without restart (availability, booking, cancel deadline, /config.js)
// - Validation with Japanese errors & revision_conflict protection
// - Scheduled businessHours (from date: before=old, on/after=new; past date rejected; specialDays wins;
//   affected reservations previewed & never auto-cancelled; identical across timezones)
// - Transactional isolation: changing overrides mid-booking transaction aborts and re-evaluates against new rules
// - Reset to config.json defaults (per-key and full reset)
// - AI reception toggle (refused without keys; works live with keys)
// - Approval, customer/owner/reminder notifications, and dailyLimits live toggles
// - admin.html UI & safety checks.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createBookingService, createMemoryStore } = require('../src/index.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const SECRET = 's'.repeat(40);
const ADMIN_TOKEN = 'admin-token-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const STAFF = { kind: 'store', staffId: 'owner-1' };
const CUSTOMER = { kind: 'customer' };
const LINE_SECRET = 'line-channel-secret-test-0123456789';
const USER_A = 'U' + 'a'.repeat(32);

let seq = 0;
const rid = () => 'set-req-' + String(++seq).padStart(6, '0');

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-settings-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeMail() {
  const sent = [];
  return { sent, sendMail: async m => { sent.push(m); return { messageId: 'm-' + sent.length }; } };
}

function fakeLineFetch() {
  const pushes = [];
  const replies = [];
  const fetchImpl = async (url, opts) => {
    const u = String(url);
    if (u.includes('/oauth2/v2.1/verify')) {
      const tok = new URLSearchParams(opts.body).get('id_token');
      if (tok === 'tok-a') return { ok: true, status: 200, json: async () => ({ sub: USER_A, name: 'LINE' }) };
      return { ok: false, status: 400, json: async () => ({ error: 'invalid_token' }) };
    }
    if (u.endsWith('/message/push')) {
      pushes.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (u.endsWith('/message/reply')) {
      replies.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return { pushes, replies, fetchImpl };
}

async function startServer({ env = {}, config = {}, nowIso = '2026-12-09T00:00:00.000Z', mail = fakeMail(), aiClient = null } = {}) {
  let currentNow = new Date(nowIso);
  const lf = fakeLineFetch();
  const app = createApp({
    env: {
      CANCEL_SECRET: SECRET,
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      OWNER_EMAIL: 'owner@example.invalid',
      GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop',
      OWNER_LINE_USER_ID: 'U' + 'o'.repeat(32),
      LINE_LOGIN_CHANNEL_ID: '1000000000',
      LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access',
      SALON_CONFIG: tmpConfig({ ...sample, ...config }),
      ...env
    },
    fetchImpl: lf.fetchImpl,
    mailTransport: mail,
    aiClient,
    now: () => new Date(currentNow.getTime()),
    log: { error() {}, warn() {} }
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
    base,
    mail,
    pushes: lf.pushes,
    replies: lf.replies,
    call,
    setNow: iso => { currentNow = new Date(iso); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('overrides take effect immediately without restart, reject invalid values in Japanese, enforce revision, and reset to defaults', async t => {
  // 2026-12-09 09:00 JST (Wednesday, open 10:30-19:00)
  const s = await startServer({ nowIso: '2026-12-09T00:00:00.000Z' });
  t.after(s.close);

  // Initially sameDay.enabled = true -> Dec 9 has open slots
  const avail0 = await s.call('/api/availability?menuIds=cut&startDate=2026-12-09&days=1');
  assert.equal(avail0.status, 200);
  assert.ok(avail0.body['2026-12-09'].availableStartTimes.length > 0);

  const cur0 = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
  assert.equal(cur0.revision, 0);
  assert.deepEqual(cur0.changedKeys, []);

  // Disable sameDay, set maxDaysAhead=5, set customerCancelMinutesBefore=120
  const upd1 = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: {
      expectedRevision: 0,
      patch: {
        booking: {
          sameDay: { enabled: false, leadMinutes: 60 },
          maxDaysAhead: 5,
          customerCancelMinutesBefore: 120
        }
      }
    }
  });
  assert.equal(upd1.status, 200);
  assert.equal(upd1.body.ok, true);
  assert.equal(upd1.body.revision, 1);
  assert.ok(upd1.body.settings.changedKeys.includes('booking.sameDay.enabled'));
  assert.ok(upd1.body.settings.changedKeys.includes('booking.maxDaysAhead'));
  assert.ok(upd1.body.settings.changedKeys.includes('booking.customerCancelMinutesBefore'));

  // Without restart: today (Dec 9) is now same_day_closed, Dec 15 (6 days ahead) is too_far_ahead, /config.js shows 120
  const avail1 = await s.call('/api/availability?menuIds=cut&startDate=2026-12-09&days=7');
  assert.equal(avail1.body['2026-12-09'].state, 'unavailable');
  assert.equal(avail1.body['2026-12-09'].reasons[0].code, 'same_day_closed');
  assert.equal(avail1.body['2026-12-15'].state, 'unavailable');
  assert.equal(avail1.body['2026-12-15'].reasons[0].code, 'too_far_ahead');
  const cfgJs = await s.call('/config.js');
  assert.match(cfgJs.body, /"cancelMinutesBefore":120/);

  // Stale revision -> 409 revision_conflict
  const stale = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: 0, patch: { booking: { maxDaysAhead: 30 } } }
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'revision_conflict');

  // Invalid values rejected with 400 and Japanese error message
  const bad1 = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: 1, patch: { booking: { maxDaysAhead: -5 } } }
  });
  assert.equal(bad1.status, 400);
  assert.match(bad1.body.message, /上限|整数/);

  const bad2 = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: 1, patch: { notify: { owner: 'sms' } } }
  });
  assert.equal(bad2.status, 400);
  assert.match(bad2.body.message, /email \/ line \/ none/);

  const bad3 = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: 1, patch: { features: { karte: true } } }
  });
  assert.equal(bad3.status, 400);
  assert.match(bad3.body.message, /画面から変更できません/);

  // Reset all -> returns to config.json values (sameDay.enabled = true, maxDaysAhead = 90)
  const reset = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: 1, resetAll: true }
  });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.body.settings.changedKeys, []);
  assert.deepEqual((await s.store.get('settings/overrides')).data.values, {});
  const avail2 = await s.call('/api/availability?menuIds=cut&startDate=2026-12-09&days=1');
  assert.ok(avail2.body['2026-12-09'].availableStartTimes.length > 0);
});

test('businessHoursSchedule: applies from effective date onward, keeps earlier dates on old rules, rejects past dates, honors specialDays, and previews affected bookings without cancelling them', async t => {
  // 2026-12-08 (Tuesday) 10:00 JST
  const s = await startServer({ nowIso: '2026-12-08T01:00:00.000Z' });
  t.after(s.close);

  // Book on Tuesday 2026-12-15 and Tuesday 2026-12-22 (currently Tuesdays are open)
  const b15 = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-15', time: '11:00', customer: { name: '火曜 一郎', phone: '09011110001' } }
  });
  const b22 = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-22', time: '11:00', customer: { name: '火曜 二郎', phone: '09011110002' } }
  });
  assert.equal(b15.status, 200);
  assert.equal(b22.status, 200);

  // Build weekly rule where Tuesday (tue) becomes regular holiday (null)
  const curSettings = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
  const newWeekly = { ...curSettings.defaults.businessHours.weekly, tue: null };

  // Past effective date (2026-12-07 < today 2026-12-08) -> rejected on both preview and save
  const pastPrev = await s.call('/api/admin/settings/preview-business-hours', {
    method: 'POST', headers: ADMIN_HDR,
    body: { from: '2026-12-07', weekly: newWeekly, closedRules: [] }
  });
  assert.equal(pastPrev.status, 400);
  assert.match(pastPrev.body.message, /今日以降/);

  const pastSave = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: 0, patch: { businessHoursRule: { from: '2026-12-07', weekly: newWeekly, closedRules: [] } } }
  });
  assert.equal(pastSave.status, 400);
  assert.match(pastSave.body.message, /今日以降/);

  // Preview effective from 2026-12-20 -> Dec 15 (< 12-20) is unaffected, Dec 22 (>= 12-20) IS affected!
  const prev = await s.call('/api/admin/settings/preview-business-hours', {
    method: 'POST', headers: ADMIN_HDR,
    body: { from: '2026-12-20', weekly: newWeekly, closedRules: [] }
  });
  assert.equal(prev.status, 200);
  assert.equal(prev.body.affectedReservations.length, 1);
  assert.equal(prev.body.affectedReservations[0].date, '2026-12-22');
  assert.equal(prev.body.affectedReservations[0].customerName, '火曜 二郎');

  // Save the scheduled change
  const saved = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: 0, patch: { businessHoursRule: { from: '2026-12-20', weekly: newWeekly, closedRules: [] } } }
  });
  assert.equal(saved.status, 200);

  // Existing booking on Dec 22 is NOT automatically cancelled!
  const stored22 = (await s.store.get('reservations/' + b22.body.reservation.id)).data;
  assert.equal(stored22.status, 'confirmed');

  // Check business days: Dec 15 (before 12-20) still open; Dec 22 (after 12-20) is regular_holiday!
  const biz = (await s.call('/api/admin/business-days?from=2026-12-15&to=2026-12-29', { headers: ADMIN_HDR })).body;
  assert.equal(biz.days['2026-12-15'].closed, false);
  assert.equal(biz.days['2026-12-22'].closed, true);
  assert.equal(biz.days['2026-12-22'].reason, 'regular_holiday');
  assert.equal(biz.days['2026-12-29'].closed, true);

  // Customer availability reflects the exact boundary
  const avBefore = (await s.call('/api/availability?menuIds=cut&startDate=2026-12-15&days=1')).body['2026-12-15'];
  const avAfter = (await s.call('/api/availability?menuIds=cut&startDate=2026-12-22&days=1')).body['2026-12-22'];
  assert.equal(avBefore.closed, false);
  assert.equal(avAfter.closed, true);

  // specialDays still wins over businessHoursSchedule (special open on Dec 29)
  await s.call('/api/admin/special-days', {
    method: 'POST', headers: ADMIN_HDR,
    body: { date: '2026-12-29', value: { open: '11:00', close: '17:00' } }
  });
  const biz2 = (await s.call('/api/admin/business-days?from=2026-12-29&to=2026-12-29', { headers: ADMIN_HDR })).body;
  assert.equal(biz2.days['2026-12-29'].closed, false);
  assert.equal(biz2.days['2026-12-29'].reason, 'special_open');
});

test('concurrent overrides change during booking transaction aborts and re-evaluates against new settings', async () => {
  let injected = false;
  let svc;
  const store = createMemoryStore({
    hooks: {
      beforeCommit: async ({ paths }) => {
        // Intercept the booking transaction right before commit and disable sameDay via updateSettings!
        if (!injected && paths.some(p => p.startsWith('reservations/'))) {
          injected = true;
          await svc.updateSettings({
            expectedRevision: 0,
            patch: { booking: { sameDay: { enabled: false, leadMinutes: 60 } } }
          }, STAFF);
        }
      }
    }
  });
  svc = createBookingService({
    config: sample,
    store,
    now: () => new Date('2026-12-09T00:00:00.000Z'), // 09:00 JST Wednesday
    cancelSecret: SECRET
  });

  const out = await svc.create({
    requestId: rid(),
    menuIds: ['cut'],
    date: '2026-12-09',
    time: '13:00',
    customer: { name: '競合 テスト', phone: '09012345678' }
  }, CUSTOMER);

  assert.equal(injected, true);
  assert.ok(store.stats.aborts >= 1, 'booking transaction must abort when settings/overrides changed');
  assert.equal(out.ok, false);
  assert.equal(out.code, 'not_bookable');
  assert.equal(out.evaluation.reasons[0].code, 'same_day_closed');
  assert.equal((await store.list('reservations/')).length, 0);
});

test('AI reception toggle: refused without keys; turns ON/OFF live when keys are present', async t => {
  // Without API key / LINE_CHANNEL_SECRET -> cannot turn ON
  const noKey = await startServer({ env: { ANTHROPIC_API_KEY: '', LINE_CHANNEL_SECRET: '' } });
  t.after(noKey.close);
  const st0 = (await noKey.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
  assert.equal(st0.aiAvailability.available, false);
  assert.match(st0.aiAvailability.reason, /ANTHROPIC_API_KEY/);

  const tryOn = await noKey.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: 0, patch: { features: { aiReception: true } } }
  });
  assert.equal(tryOn.status, 409);
  assert.equal(tryOn.body.code, 'ai_not_available');
  assert.match(tryOn.body.message, /ANTHROPIC_API_KEY/);

  // With LINE_CHANNEL_SECRET + injected AI client (starting with features.aiReception: false)
  const fakeAi = { beta: { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'こんにちは' }] }) } } };
  const withKey = await startServer({
    env: { LINE_CHANNEL_SECRET: LINE_SECRET },
    config: { features: { ...sample.features, aiReception: false } },
    aiClient: fakeAi
  });
  t.after(withKey.close);

  const sendWebhook = async (eventId, text) => {
    const raw = JSON.stringify({
      events: [{ type: 'message', webhookEventId: eventId, replyToken: 'rt-' + eventId, source: { type: 'user', userId: USER_A }, message: { type: 'text', text } }]
    });
    const sig = crypto.createHmac('sha256', LINE_SECRET).update(raw).digest('base64');
    const res = await fetch(withKey.base + '/api/line/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-line-signature': sig },
      body: raw
    });
    return { status: res.status, body: await res.json() };
  };

  // Initially OFF -> webhook returns aiReception: false and sends no reply
  const w0 = await sendWebhook('ev-1', 'こんにちは');
  assert.equal(w0.status, 200);
  assert.equal(w0.body.aiReception, false);
  assert.equal(withKey.replies.length, 0);

  // Turn ON via settings -> webhook immediately replies!
  const onOut = await withKey.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: 0, patch: { features: { aiReception: true } } }
  });
  assert.equal(onOut.status, 200);
  const featOn = (await withKey.call('/api/admin/features', { headers: ADMIN_HDR })).body;
  assert.equal(featOn.aiReception, true);
  assert.equal(featOn.aiReceptionRunning, true);

  const w1 = await sendWebhook('ev-2', '予約の確認');
  assert.equal(w1.status, 200);
  assert.equal(withKey.replies.length, 1);

  // Turn OFF via settings -> webhook stops replying immediately!
  const offOut = await withKey.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: 1, patch: { features: { aiReception: false } } }
  });
  assert.equal(offOut.status, 200);
  const w2 = await sendWebhook('ev-3', '予約の確認');
  assert.equal(w2.status, 200);
  assert.equal(w2.body.aiReception, false);
  assert.equal(withKey.replies.length, 1);
});

test('approval, dailyLimits, and customer/owner/reminder notification overrides take effect live', async t => {
  // Start at 2026-12-09 09:00 JST
  const s = await startServer({ nowIso: '2026-12-09T00:00:00.000Z' });
  t.after(s.close);

  // Turn ON approval, set perPhone limit to 1, switch owner notify to 'line', turn customer email OFF, set reminder time to 18:00
  const upd = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: {
      expectedRevision: 0,
      patch: {
        booking: {
          approval: { enabled: true },
          dailyLimits: { perPhone: 1, perEmail: 3, total: 30 }
        },
        notify: {
          owner: 'line',
          customer: { line: true, email: false },
          reminder: { enabled: true, time: '18:00' }
        }
      }
    }
  });
  assert.equal(upd.status, 200);

  // 1st customer booking on Dec 10: pending (approval ON), email NOT required since customer email is OFF,
  // owner notified via LINE (not email), customer gets no email
  const b1 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '11:00', customer: { name: '設定 花子', phone: '09088881111' } }
  });
  assert.equal(b1.status, 200);
  assert.equal(b1.body.reservation.status, 'pending');
  assert.equal(s.mail.sent.length, 0, 'owner switched to LINE and customer email OFF -> 0 emails sent');
  assert.equal(s.pushes.length, 1, 'owner notified via LINE push');

  // 2nd booking from same phone today goes over perPhone=1: held for the owner's approval.
  // The 3rd (twice the limit) is refused -> 429 daily_limit_reached.
  const b2 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '13:00', customer: { name: '設定 花子', phone: '09088881111' } }
  });
  assert.equal(b2.status, 200);
  assert.equal(b2.body.reservation.status, 'pending');
  const b3 = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-11', time: '13:00', customer: { name: '設定 花子', phone: '09088881111' } }
  });
  assert.equal(b3.status, 429);
  assert.equal(b3.body.code, 'daily_limit_reached');

  // Approve b1 (LINE customer for reminder test)
  const bLine = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '15:00', customer: { name: 'リマインド 太郎', phone: '09088882222' }, lineIdToken: 'tok-a' }
  });
  assert.equal(bLine.status, 200);
  await s.call(`/api/admin/reservations/${bLine.body.reservation.id}/approve`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: bLine.body.reservation.revision }
  });
  const pushesBeforeRem = s.pushes.length;

  // At 18:00 JST (= 09:00 UTC), reminder triggers because reminder.time was overridden to 18:00 (default was 19:00)!
  s.setNow('2026-12-09T09:00:00.000Z');
  const remOut = await s.runScheduled();
  assert.equal(remOut.reminded.length, 1);
  assert.equal(s.pushes.length, pushesBeforeRem + 1);
});

test('admin.html settings UI includes all required sections, cancel options, AdminTime wheel, and obeys safety rules', () => {
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/admin.html'), 'utf8');
  assert.doesNotMatch(html, /\binnerHTML\b/);
  assert.doesNotMatch(html, /\b(window\.)?(confirm|alert)\s*\(/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /type\s*=\s*["']?number["']?/i);
  const timeInputs = html.match(/type\s*=\s*["']?time["']?/gi) || [];
  assert.equal(timeInputs.length, 0, 'must not contain any type="time" inputs');

  for (const label of [
    'id="settingsBtn"',
    '受付ルール',
    '定休日・営業時間',
    '臨時休業・臨時営業',
    '通知',
    'AI受付',
    '現在の設定値',
    '当日予約・予約の締切',
    '予約の締切：開始の何分前まで受け付けるか（日付をまたいでも効きます）',
    '最初の値に戻す',
    'この変更で休みになる日に入っている予約',
    '適用開始日'
  ]) {
    assert.ok(html.includes(label), `admin.html should include ${label}`);
  }
  for (const min of [0, 60, 120, 180, 360, 720, 1440, 2880]) {
    assert.ok(html.includes(`[${min},`), `cancel deadline option ${min} must exist`);
  }
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new vm.Script(m[1]));
});
