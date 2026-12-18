'use strict';
// Tests for LINE linking (lineLinks), LIFF skip-input & edit, My Page (my-reservations / cancel / unlink),
// fake/other ID token 403 enforcement, cancel deadline, karte 1-match merge vs 2-match no-merge,
// My Page URL in LINE confirmation & reminder messages, and rich menu My Page option.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createApp } = require('../examples/line-booking/server.cjs');
const { richmenuActions } = require('../scripts/build-richmenu.cjs');
const sample = require('../examples/sample-salon/config.json');

const ADMIN_TOKEN = 'admin-token-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const USER_A = 'U' + 'a'.repeat(32);
const USER_B = 'U' + 'b'.repeat(32);
const TOKENS = { 'token-a': USER_A, 'token-b': USER_B };

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-linelink-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeLineFetch() {
  const pushes = [];
  const fetchImpl = async (url, opts) => {
    const u = String(url);
    if (u.includes('/oauth2/v2.1/verify')) {
      const p = new URLSearchParams(opts.body);
      const tok = p.get('id_token');
      if (tok && TOKENS[tok]) {
        return { ok: true, status: 200, json: async () => ({ sub: TOKENS[tok], name: 'LINE User' }) };
      }
      return { ok: false, status: 400, json: async () => ({ error: 'invalid_token' }) };
    }
    if (u.endsWith('/message/push')) {
      pushes.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return { pushes, fetchImpl };
}

async function start({ env = {}, config = {}, nowIso = '2026-12-08T00:00:00.000Z' } = {}) {
  let currentNow = new Date(nowIso);
  const f = fakeLineFetch();
  const app = createApp({
    env: {
      CANCEL_SECRET: 'c'.repeat(40),
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      LINE_LOGIN_CHANNEL_ID: '1000000000',
      LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access-token',
      LIFF_ID: '2000000000-AbCdEfGh',
      SALON_CONFIG: tmpConfig({ ...sample, ...config }),
      ...env
    },
    fetchImpl: f.fetchImpl,
    now: () => new Date(currentNow.getTime()),
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  const base = 'http://127.0.0.1:' + port;
  const rawGet = rawPath => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    req.end();
  });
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
    pushes: f.pushes,
    call,
    rawGet,
    setNow: iso => { currentNow = new Date(iso); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('1st LINE booking creates hashed lineLinks (no raw LINE userId); 2nd booking succeeds without name/phone; edit updates link; unlink clears link without deleting bookings', async t => {
  const s = await start();
  t.after(s.close);

  // Initially not linked
  const me0 = await s.call('/api/line/me', { method: 'POST', body: { lineIdToken: 'token-a' } });
  assert.equal(me0.status, 200);
  assert.deepEqual(me0.body, { linked: false });

  // 1st LINE booking with name & phone
  const b1 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: 'll-book-00001',
      menuIds: ['cut'],
      date: '2026-12-10',
      time: '11:00',
      customer: { name: '山田 花子', phone: '090-1234-5678' },
      lineIdToken: 'token-a'
    }
  });
  assert.equal(b1.status, 200);
  assert.equal(b1.body.ok, true);

  // Verify lineLinks doc exists under sha256(USER_A).slice(0, 32) and contains NO raw USER_A
  const expectedKey = 'lineLinks/' + crypto.createHash('sha256').update(USER_A, 'utf8').digest('hex').slice(0, 32);
  const dump = s.store.dump();
  const linkDoc = dump[expectedKey];
  assert.ok(linkDoc, 'lineLinks doc created under hashed key');
  assert.equal(linkDoc.name, '山田 花子');
  assert.equal(linkDoc.phone, '09012345678');
  assert.ok(linkDoc.linkedAt && linkDoc.updatedAt);
  assert.ok(!JSON.stringify(linkDoc).includes(USER_A), 'raw LINE userId must never be stored in lineLinks');

  // /api/line/me returns linked: true with masked phone (last 4 digits only)
  const me1 = await s.call('/api/line/me', { method: 'POST', body: { lineIdToken: 'token-a' } });
  assert.equal(me1.status, 200);
  assert.deepEqual(me1.body, { linked: true, name: '山田 花子', phone: '090-****-5678' });

  // 2nd LINE booking WITHOUT name and phone -> server fills from lineLinks!
  const b2 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: 'll-book-00002',
      menuIds: ['cut'],
      date: '2026-12-11',
      time: '13:00',
      customer: {},
      lineIdToken: 'token-a'
    }
  });
  assert.equal(b2.status, 200);
  assert.equal(b2.body.ok, true);
  const adminList = (await s.call('/api/admin/reservations?from=2026-12-10&to=2026-12-12', { headers: ADMIN_HDR })).body;
  const r2 = adminList.find(r => r.id === b2.body.reservation.id);
  assert.equal(r2.customer.name, '山田 花子');
  assert.equal(r2.customer.phone, '09012345678');

  // Re-entering name & phone (「変更する」) updates lineLinks while keeping linkedAt
  const prevLinkedAt = linkDoc.linkedAt;
  s.setNow('2026-12-08T01:00:00.000Z');
  const b3 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: 'll-book-00003',
      menuIds: ['cut'],
      date: '2026-12-12',
      time: '14:00',
      customer: { name: '佐藤 花子', phone: '080-9999-4321' },
      lineIdToken: 'token-a'
    }
  });
  assert.equal(b3.status, 200);
  const updatedLink = s.store.dump()[expectedKey];
  assert.equal(updatedLink.name, '佐藤 花子');
  assert.equal(updatedLink.phone, '08099994321');
  assert.equal(updatedLink.linkedAt, prevLinkedAt);
  const me2 = await s.call('/api/line/me', { method: 'POST', body: { lineIdToken: 'token-a' } });
  assert.deepEqual(me2.body, { linked: true, name: '佐藤 花子', phone: '080-****-4321' });

  // Unlink removes lineLinks, preserves past reservations, and next booking requires name/phone again
  const unlinked = await s.call('/api/line/unlink', { method: 'POST', body: { lineIdToken: 'token-a' } });
  assert.equal(unlinked.status, 200);
  assert.equal(unlinked.body.unlinked, true);
  assert.equal(s.store.dump()[expectedKey], undefined);
  assert.deepEqual((await s.call('/api/line/me', { method: 'POST', body: { lineIdToken: 'token-a' } })).body, { linked: false });

  // Past reservations still exist!
  const stillThere = await s.call('/api/line/my-reservations', { method: 'POST', body: { lineIdToken: 'token-a' } });
  assert.equal(stillThere.body.reservations.length, 3);

  // Booking without name/phone after unlink fails validation (400 invalid_customer_name)
  const b4 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: 'll-book-00004',
      menuIds: ['cut'],
      date: '2026-12-13',
      time: '11:00',
      customer: {},
      lineIdToken: 'token-a'
    }
  });
  assert.equal(b4.status, 400);
  assert.equal(b4.body.code, 'invalid_customer_name');
});

test('fake ID token returns 403 on me/my-reservations/cancel/unlink; other user cannot see or cancel another user booking; cancel deadline enforced', async t => {
  const s = await start({ nowIso: '2026-12-08T00:00:00.000Z' }); // 2026-12-08 09:00 JST
  t.after(s.close);

  // User A books 2026-12-10 11:00 and 2026-12-09 10:30 (sample cancel deadline is 24h = 1440 min)
  const rA1 = (await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'sec-a-000001', menuIds: ['cut'], date: '2026-12-10', time: '11:00', customer: { name: 'A様', phone: '09011111111' }, lineIdToken: 'token-a' }
  })).body.reservation;
  const rA2 = (await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'sec-a-000002', menuIds: ['cut'], date: '2026-12-09', time: '10:30', customer: { name: 'A様', phone: '09011111111' }, lineIdToken: 'token-a' }
  })).body.reservation;

  // Fake ID token -> 403 on ALL LINE endpoints
  assert.equal((await s.call('/api/line/me', { method: 'POST', body: { lineIdToken: 'fake-token' } })).status, 403);
  assert.equal((await s.call('/api/line/my-reservations', { method: 'POST', body: { lineIdToken: 'fake-token' } })).status, 403);
  assert.equal((await s.call(`/api/line/my-reservations/${rA1.id}/cancel`, { method: 'POST', body: { lineIdToken: 'fake-token', requestId: 'sec-fake-001' } })).status, 403);
  assert.equal((await s.call('/api/line/unlink', { method: 'POST', body: { lineIdToken: 'fake-token' } })).status, 403);

  // User B sees 0 reservations (never A's) and gets 403 trying to cancel A's booking
  const listB = await s.call('/api/line/my-reservations', { method: 'POST', body: { lineIdToken: 'token-b' } });
  assert.equal(listB.status, 200);
  assert.equal(listB.body.reservations.length, 0);
  const cancelByB = await s.call(`/api/line/my-reservations/${rA1.id}/cancel`, {
    method: 'POST',
    body: { lineIdToken: 'token-b', requestId: 'sec-b-cancel-01' }
  });
  assert.equal(cancelByB.status, 403);

  // User A sees own reservations sorted closest first, customer view only (no PII)
  const listA = await s.call('/api/line/my-reservations', { method: 'POST', body: { lineIdToken: 'token-a' } });
  assert.equal(listA.status, 200);
  assert.deepEqual(listA.body.reservations.map(r => r.id), [rA2.id, rA1.id]);
  assert.equal(listA.body.reservations[0].customer, undefined, 'customer view strips PII');

  // User A cancels rA1 (well before 24h deadline) -> succeeds
  const cancelOk = await s.call(`/api/line/my-reservations/${rA1.id}/cancel`, {
    method: 'POST',
    body: { lineIdToken: 'token-a', requestId: 'sec-a-cancel-01' }
  });
  assert.equal(cancelOk.status, 200);
  assert.equal(cancelOk.body.ok, true);

  // Advance clock to 2026-12-09 00:00 JST (only 10.5h before 2026-12-09 10:30, past 24h deadline)
  s.setNow('2026-12-08T15:00:00.000Z');
  const listLate = await s.call('/api/line/my-reservations', { method: 'POST', body: { lineIdToken: 'token-a' } });
  assert.equal(listLate.body.reservations.length, 1);
  assert.equal(listLate.body.reservations[0].canCancel, false);

  const cancelLate = await s.call(`/api/line/my-reservations/${rA2.id}/cancel`, {
    method: 'POST',
    body: { lineIdToken: 'token-a', requestId: 'sec-a-cancel-02' }
  });
  assert.equal(cancelLate.status, 409);
  assert.equal(cancelLate.body.code, 'cancel_deadline_passed');
});

test('karte ON: LINE booking never auto-attaches to matching unlinked kartes (1 or 2+), records mergeSuggestion instead', async t => {
  // Case 1: 1 matching unlinked karte -> NOT auto-merged; new LINE karte records mergeSuggestion
  const s1 = await start({ config: { features: { homepage: false, aiReception: false, karte: true } } });
  t.after(s1.close);

  // WEB booking (no LINE) creates 1 unlinked karte
  const webB = await s1.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'km-web-00001', menuIds: ['cut'], date: '2026-12-10', time: '11:00', customer: { name: '鈴木 一郎', phone: '090-2222-3333' } }
  });
  assert.equal(webB.status, 200);
  const beforeCusts = (await s1.call('/api/admin/customers', { headers: ADMIN_HDR })).body;
  assert.equal(beforeCusts.length, 1);
  const webCustId = beforeCusts[0].id;
  assert.equal(beforeCusts[0].line, false);

  // Add a note to that karte
  await s1.call(`/api/admin/customers/${webCustId}/notes`, {
    method: 'POST', headers: ADMIN_HDR, body: { requestId: 'km-note-00001', text: '前回の施術メモ' }
  });

  // Same name + phone books via LINE -> separate LINE karte with mergeSuggestion; existing karte stays unlinked
  const lineB = await s1.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'km-line-00001', menuIds: ['cut'], date: '2026-12-11', time: '11:00', customer: { name: '鈴木 一郎', phone: '09022223333' }, lineIdToken: 'token-a' }
  });
  assert.equal(lineB.status, 200);
  const afterCusts = (await s1.call('/api/admin/customers', { headers: ADMIN_HDR })).body;
  assert.equal(afterCusts.length, 2, 'kept separate until owner approves merge');
  const existingAfter = afterCusts.find(c => c.id === webCustId);
  const newLineCust = afterCusts.find(c => c.id !== webCustId);
  assert.equal(existingAfter.line, false, 'existing unlinked karte must not have LINE attached');
  assert.equal(existingAfter.visits, 1);
  assert.equal(newLineCust.line, true);
  assert.equal(newLineCust.hasMergeSuggestion, true);

  const newDetail = (await s1.call(`/api/admin/customers/${newLineCust.id}`, { headers: ADMIN_HDR })).body;
  assert.deepEqual(newDetail.mergeSuggestion.candidateIds, [webCustId]);

  const existingDetail = (await s1.call(`/api/admin/customers/${webCustId}`, { headers: ADMIN_HDR })).body;
  assert.equal(existingDetail.notes.length, 1);
  assert.equal(existingDetail.notes[0].text, '前回の施術メモ');
  assert.equal(existingDetail.mergeSuggestion, null);

  // Case 2: 2 matching unlinked kartes -> neither is touched; LINE customer gets its own karte with both in mergeSuggestion
  const s2 = await start({ config: { features: { homepage: false, aiReception: false, karte: true } } });
  t.after(s2.close);
  await s2.store.runTransaction(async tx => {
    tx.set('customers/c_dup_1', { id: 'c_dup_1', name: '高橋 二郎', phone: '09044445555', lineUserId: null, revision: 1, notes: [], reservationIds: ['old1'], createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' });
    tx.set('customers/c_dup_2', { id: 'c_dup_2', name: '高橋二郎', phone: '09044445555', lineUserId: null, revision: 1, notes: [], reservationIds: ['old2'], createdAt: '2026-11-02T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z' });
  });
  const lineB2 = await s2.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'km-line-00002', menuIds: ['cut'], date: '2026-12-10', time: '11:00', customer: { name: '高橋 二郎', phone: '090-4444-5555' }, lineIdToken: 'token-b' }
  });
  assert.equal(lineB2.status, 200);
  const dump2 = s2.store.dump();
  assert.equal(dump2['customers/c_dup_1'].lineUserId, null, 'dup 1 must remain untouched');
  assert.equal(dump2['customers/c_dup_2'].lineUserId, null, 'dup 2 must remain untouched');
  const custs2 = (await s2.call('/api/admin/customers', { headers: ADMIN_HDR })).body;
  assert.equal(custs2.length, 3, 'LINE customer gets a separate karte when 2+ unlinked matches exist');
  const lineCust2 = custs2.find(c => c.line);
  const detail2 = (await s2.call(`/api/admin/customers/${lineCust2.id}`, { headers: ADMIN_HDR })).body;
  assert.deepEqual([...detail2.mergeSuggestion.candidateIds].sort(), ['c_dup_1', 'c_dup_2']);
});

test('LINE confirmation and reminder messages include My Page LIFF URL only when LIFF_ID is configured', async t => {
  // With LIFF_ID
  const sWith = await start({ env: { LIFF_ID: '2000000000-AbCdEfGh' }, nowIso: '2026-12-08T00:00:00.000Z' });
  t.after(sWith.close);
  await sWith.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'mp-msg-00001', menuIds: ['cut'], date: '2026-12-10', time: '11:00', customer: { name: '通知 太郎', phone: '09012345678' }, lineIdToken: 'token-a' }
  });
  assert.equal(sWith.pushes.length, 1);
  assert.match(sWith.pushes[0].messages[0].text, /https:\/\/liff\.line\.me\/2000000000-AbCdEfGh\/mypage\.html/);
  assert.match(sWith.pushes[0].messages[0].text, /https:\/\/booking\.example\/cancel\.html#id=/);

  // Reminder on day before at 19:00 JST (2026-12-09T10:00:00Z)
  sWith.setNow('2026-12-09T10:00:00.000Z');
  await sWith.runScheduled();
  assert.equal(sWith.pushes.length, 2);
  assert.match(sWith.pushes[1].messages[0].text, /https:\/\/liff\.line\.me\/2000000000-AbCdEfGh\/mypage\.html/);

  // Without LIFF_ID -> no mypage.html URL
  const sNo = await start({ env: { LIFF_ID: '' }, nowIso: '2026-12-08T00:00:00.000Z' });
  t.after(sNo.close);
  await sNo.call('/api/reservations', {
    method: 'POST',
    body: { requestId: 'mp-msg-00002', menuIds: ['cut'], date: '2026-12-10', time: '11:00', customer: { name: '通知 二郎', phone: '09012345679' }, lineIdToken: 'token-a' }
  });
  assert.equal(sNo.pushes.length, 1);
  assert.doesNotMatch(sNo.pushes[0].messages[0].text, /mypage\.html/);
});

test('mypage.html, app.js linked LIFF UI, and richmenu maker My Page option work cleanly', async t => {
  const mypageHtml = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/mypage.html'), 'utf8');
  assert.doesNotMatch(mypageHtml, /\binnerHTML\b/);
  assert.doesNotMatch(mypageHtml, /\b(window\.)?(confirm|alert)\s*\(/);
  assert.match(mypageHtml, /\/api\/line\/my-reservations/);
  assert.match(mypageHtml, /\/api\/line\/unlink/);
  assert.match(mypageHtml, /LINE連携を解除する/);
  assert.match(mypageHtml, /キャンセルの受付時間を過ぎています。' \+ CONTACT \+ '。/);
  assert.doesNotMatch(mypageHtml, /お店に直接ご連絡ください/);
  const sm = mypageHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(sm);
  assert.doesNotThrow(() => new vm.Script(sm[1]), 'mypage.html script parses cleanly');

  // Rich menu My Page option
  const actMypage = richmenuActions({ liffId: '2000000000-AbCdEfGh', rightTarget: 'mypage' });
  assert.equal(actMypage.right.type, 'uri');
  assert.equal(actMypage.right.uri, 'https://liff.line.me/2000000000-AbCdEfGh/mypage.html');
  const actAi = richmenuActions({ liffId: '2000000000-AbCdEfGh', rightTarget: 'ai' });
  assert.equal(actAi.right.type, 'message');
  assert.equal(actAi.right.text, '予約の確認');

  const makerHtml = fs.readFileSync(path.join(__dirname, '../assets/richmenu/maker.html'), 'utf8');
  assert.match(makerHtml, /mypage\.html/);
  assert.match(makerHtml, /rightTarget/);

  // /mypage.html served over HTTP
  const s = await start();
  t.after(s.close);
  const pageRes = await s.call('/mypage.html');
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.body, /LINE連携を解除する/);

  // Booking page (app.js) in LIFF when linked: hides inputs, shows masked phone & 変更する, submits empty customer {}
  const APP_SRC = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/app.js'), 'utf8');
  const elements = new Map();
  const fakeEl = () => {
    const props = { value: '', textContent: '', hidden: false, checked: false, disabled: false, required: false, dataset: {},
      style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {} }, tBodies: [{ rows: [] }],
      getBoundingClientRect: () => ({ top: 0, height: 30 }), querySelector: () => fakeEl(), append() {}, focus() {}, setAttribute() {}, addEventListener() {} };
    const fn = () => fakeEl();
    return new Proxy(props, { get: (t, k) => (k in t ? t[k] : fn), set: (t, k, v) => { t[k] = v; return true; } });
  };
  const $ = id => { if (!elements.has(id)) elements.set(id, fakeEl()); return elements.get(id); };
  const menuButtons = [], slotButtons = [], posted = [];
  const fetchImpl = async (url, opts) => {
    if (url === '/api/line/me') return { ok: true, status: 200, json: async () => ({ linked: true, name: '連携 太郎', phone: '090-****-5678' }) };
    if (url === '/api/menus') return { ok: true, status: 200, json: async () => ({ menus: [{ id: 'cut', name: 'カット', priceYen: 4000, durationMinutes: 60 }], coupons: [] }) };
    if (String(url).startsWith('/api/availability')) {
      const d = new URLSearchParams(String(url).split('?')[1] || '').get('startDate') || '2026-12-10';
      return { ok: true, status: 200, json: async () => ({ [d]: { state: 'ready_for_time_selection', closed: false, open: '10:00', close: '19:00', durationMinutes: 60, pricing: { total: { minYen: 4000, maxYen: 4000 }, discount: { amountYen: 0 } }, availableStartTimes: ['11:00'] } }) };
    }
    if (url === '/api/reservations') { posted.push(JSON.parse(opts.body)); return { ok: true, status: 200, json: async () => ({ ok: true, reservation: { id: 'r1', status: 'confirmed' }, cancelUrl: 'https://x/c' }) }; }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const liff = { init: async () => {}, isInClient: () => true, isLoggedIn: () => true, login: () => {}, getIDToken: () => 'tok-1', getProfile: async () => ({ displayName: 'LINE名' }), getFriendship: async () => ({ friendFlag: true }) };
  const document = {
    title: '', getElementById: $, documentElement: { style: { setProperty() {} } }, head: { append: s => setImmediate(s.onload) }, addEventListener() {},
    createElement: tag => {
      if (tag === 'script') return {};
      const node = fakeEl();
      if (tag === 'button') {
        return new Proxy(node, { set(t, k, v) { t[k] = v; if (k === 'className' && v === 'menu-card') menuButtons.push(t); if (k === 'textContent' && v === '◎') slotButtons.push(t); return true; } });
      }
      return node;
    }
  };
  const window = { SALON: { name: 'テストヘア', timeZone: 'Asia/Tokyo', liffId: '2000000000-AbCdEfGh', askEmail: true }, scrollTo() {}, addEventListener() {} };
  const ctx = vm.createContext({ window, document, liff, fetch: fetchImpl, history: { pushState() {}, replaceState() {} }, matchMedia: () => ({ matches: false }), requestAnimationFrame: () => {}, crypto: { randomUUID: () => 'u1' }, Intl, Date, Math, JSON, Promise, URLSearchParams, Map, Set, Object, Array, Number, String, Error, console: { error() {}, log() {} } });
  vm.runInContext(APP_SRC, ctx);
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  await flush();

  assert.equal($('lineLinkedBox').hidden, false);
  assert.equal($('customerInputs').hidden, true);
  assert.equal($('lineFirstTimeHint').hidden, true, 'linked customers do not see the first-time hint');
  assert.match($('lineLinkedInfo').textContent, /連携 太郎 様/);
  assert.match($('lineLinkedInfo').textContent, /090-\*\*\*\*-5678/);

  // Book without entering name/phone -> customer is {} and lineIdToken is sent
  menuButtons[0].onclick(); await flush();
  $('toDate').onclick(); await flush();
  slotButtons[0].onclick(); await flush();
  $('cancelPolicy').checked = true;
  await $('submitBtn').onclick(); await flush();
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].customer, {});
  assert.equal(posted[0].lineIdToken, 'tok-1');

  // Clicking 「変更する」 reveals inputs
  $('editLineCustomer').onclick();
  assert.equal($('lineLinkedBox').hidden, true);
  assert.equal($('customerInputs').hidden, false);
  assert.equal($('lineFirstTimeHint').hidden, true);

  // Not linked yet (first LINE booking): the hint says name/phone are needed only this time
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/index.html'), 'utf8');
  assert.match(html, /id="lineFirstTimeHint"[^>]*hidden>お名前・電話番号の入力は初回のみです。次回からはLINEのご登録内容でご予約できるため、入力は不要です。</);
  assert.match(APP_SRC, /\} else \{\s*\/\/ First LINE booking[^\n]*\n\s*\$\('lineFirstTimeHint'\)\.hidden = false;/);
});

test('LIFF sub-path static serving (/booking.html/mypage.html, /booking.html/style.css, /mypage.html) and path traversal protection', async t => {
  const s = await start();
  t.after(s.close);

  const expectedMypage = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/mypage.html'), 'utf8');
  const expectedStyle = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/style.css'), 'utf8');

  // mypage.html uses absolute paths for CSS, config.js, and API
  assert.match(expectedMypage, /href="\/style\.css"/);
  assert.match(expectedMypage, /src="\/config\.js"/);
  assert.doesNotMatch(expectedMypage, /href="style\.css"/);

  // GET /booking.html/mypage.html -> 200 with exact mypage.html contents
  const subMypage = await s.rawGet('/booking.html/mypage.html');
  assert.equal(subMypage.status, 200);
  assert.match(String(subMypage.headers['content-type'] || ''), /text\/html/);
  assert.equal(subMypage.body, expectedMypage);

  // GET /booking.html/style.css -> 200 with exact style.css contents
  const subStyle = await s.rawGet('/booking.html/style.css');
  assert.equal(subStyle.status, 200);
  assert.match(String(subStyle.headers['content-type'] || ''), /text\/css/);
  assert.equal(subStyle.body, expectedStyle);

  // GET /mypage.html -> still 200
  const directMypage = await s.rawGet('/mypage.html');
  assert.equal(directMypage.status, 200);
  assert.equal(directMypage.body, expectedMypage);

  // Traversal attempts and empty sub-path -> 404
  for (const badPath of [
    '/booking.html/../server.cjs',
    '/booking.html/%2e%2e/server.cjs',
    '/booking.html/..%2fserver.cjs',
    '/booking.html/../public/mypage.html',
    '/booking.html/',
    '/booking.html//etc/passwd'
  ]) {
    const res = await s.rawGet(badPath);
    assert.equal(res.status, 404, `expected 404 for ${badPath}`);
  }
});

test('app.js with liff.state hides booking UI and hands off to liff.init() without fetching menus', async () => {
  const APP_SRC = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/app.js'), 'utf8');
  const elements = new Map();
  const fakeEl = () => {
    const props = { value: '', textContent: '', hidden: false, style: { setProperty() {} } };
    const fn = () => fakeEl();
    return new Proxy(props, { get: (t, k) => (k in t ? t[k] : fn), set: (t, k, v) => { t[k] = v; return true; } });
  };
  const $ = id => { if (!elements.has(id)) elements.set(id, fakeEl()); return elements.get(id); };
  const headEl = fakeEl();
  const calls = [];
  const fetched = [];
  const liff = {
    init: async o => { calls.push(['init', o.liffId]); },
    isInClient: () => { calls.push(['isInClient']); return true; },
    isLoggedIn: () => true,
    login: () => { calls.push(['login']); },
    getIDToken: () => 'tok-1',
    getProfile: async () => ({ displayName: 'LINE名' })
  };
  const document = {
    title: '',
    getElementById: $,
    querySelector: sel => (sel === '.bk-head' ? headEl : null),
    documentElement: { style: { setProperty() {} } },
    head: { append: s => { calls.push(['sdk']); setImmediate(s.onload); } },
    createElement: tag => (tag === 'script' ? {} : fakeEl()),
    addEventListener() {}
  };
  const window = {
    SALON: { name: 'テストヘア', timeZone: 'Asia/Tokyo', liffId: '2000000000-AbCdEfGh' },
    location: { search: '?liff.state=%2Fmypage.html' },
    scrollTo() {},
    addEventListener() {}
  };
  const fetchImpl = async url => { fetched.push(url); return { ok: true, status: 200, json: async () => ({}) }; };
  const ctx = vm.createContext({
    window,
    location: window.location,
    document,
    liff,
    fetch: fetchImpl,
    crypto: { randomUUID: () => 'u1' },
    Intl, Date, Math, JSON, Promise, URLSearchParams, Map, Set, Object, Array, Number, String, Error,
    console: { error() {}, log() {} }
  });
  vm.runInContext(APP_SRC, ctx);
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));

  assert.equal($('bookingForm').hidden, true);
  assert.equal(headEl.hidden, true);
  assert.deepEqual(calls, [['sdk'], ['init', '2000000000-AbCdEfGh']]);
  assert.deepEqual(fetched, []);
});

test('contactPhrase: official LINE first, phone only when the salon takes phone bookings', () => {
  const { contactPhrase, browserConfigScript } = require('../examples/line-booking/public-api.cjs');
  assert.equal(contactPhrase({ site: { lineUrl: 'https://line.me/R/ti/p/@x', phone: '0770-00-0000', phoneBooking: true } }), '公式LINEでお問い合わせください');
  assert.equal(contactPhrase({ site: { phone: '0770-00-0000', phoneBooking: true } }), 'お店（0770-00-0000）にお電話ください');
  assert.equal(contactPhrase({ site: { phone: '0770-00-0000', phoneBooking: false } }), 'お店にお問い合わせください');
  assert.equal(contactPhrase({}), 'お店にお問い合わせください');
  const js = browserConfigScript({ salon: { name: 'S', timeZone: 'Asia/Tokyo' }, features: {}, booking: {}, site: { lineUrl: 'https://line.me/R/ti/p/@x' } });
  assert.match(js, /"contact":"公式LINEでお問い合わせください"/);
});

test('cancel.html: asks before cancelling, shows weekday and menu, handles network errors, no phone wording', () => {
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/cancel.html'), 'utf8');
  assert.match(html, /<script src="\/config.js"><\/script>/);
  assert.match(html, /id="confirmBox"[^>]*hidden/);
  assert.match(html, /btn\.onclick = \(\) => \{[^}]*confirmBox\.hidden = false/);
  assert.match(html, /yes\.onclick = async/);
  assert.match(html, /catch \(_\) \{[\s\S]*通信できませんでした/);
  assert.match(html, /jpDate\(r\.start\.date\)/);
  assert.doesNotMatch(html, /お電話ください/);
});

test('booking page: says why 「予約内容を確認する」 is disabled, and first answers can be changed', () => {
  const app = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/index.html'), 'utf8');
  assert.match(html, /id="customerWhy"[^>]*aria-live="polite"[^>]*hidden/);
  assert.match(html, /id="firstAnswers"/);
  assert.match(app, /電話番号は0から始まる10〜11桁で入力してください/);
  assert.match(app, /「キャンセルポリシーを確認しました」にチェックしてください/);
  assert.match(app, /'変更する'/);
  assert.doesNotMatch(app, /お店に直接ご連絡ください/);
});
