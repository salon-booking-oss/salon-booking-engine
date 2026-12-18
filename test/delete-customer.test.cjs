'use strict';
// Tests for Phase 4: Customer data deletion (owner admin UI & engine)
// - Full store PII audit (JSON.stringify search across all docs)
// - Preserves past reservation sales records as 「削除済みのお客様」 (deleted: true)
// - Blocks when upcoming active reservations (confirmed / pending) exist
// - Crash/resume mid-batch with same requestId and full idempotency
// - Concurrent new booking during deletion is preserved and reported in postStartReservations
// - Other customers' data (including family sharing phone) is 100% untouched
// - Works with features.karte: false (search by phone/email/name + reservationIds)
// - Works on both memory store and Firestore store adapter
// - Security: customer actor / unauthenticated / LINE webhook / cross-origin cookie blocked; zero PII in logs
// - admin.html UI and safety checks

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const {
  createBookingService,
  createMemoryStore,
  createFirestoreStore,
  lineLinkPathOf,
  conversationPathOf
} = require('../src/index.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const SECRET = 'd'.repeat(40);
const ADMIN_TOKEN = 'admin-token-0123456789';
const ADMIN_PASSWORD = 'salon-secret-passphrase';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const LINE_SECRET = 'line-channel-secret-1234567890';
const STAFF = { kind: 'store', staffId: 'owner-1' };
const CUSTOMER = { kind: 'customer' };

const USER_A = 'U' + 'a'.repeat(32);
const USER_B = 'U' + 'b'.repeat(32);
const USER_C = 'U' + 'c'.repeat(32);
const TOKENS = { 'token-a': USER_A, 'token-b': USER_B, 'token-c': USER_C };

let seq = 0;
const rid = () => 'del-req-' + String(++seq).padStart(6, '0');

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-del-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeLineFetch() {
  return async (url, opts) => {
    const u = String(url);
    if (u.includes('/oauth2/v2.1/verify')) {
      const tok = new URLSearchParams(opts.body).get('id_token');
      if (tok && TOKENS[tok]) return { ok: true, status: 200, json: async () => ({ sub: TOKENS[tok], name: 'LINE' }) };
      return { ok: false, status: 400, json: async () => ({ error: 'invalid_token' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

function fakeFirestore() {
  const docs = new Map();
  let version = 0;
  const snap = (p, d) => ({ id: p.split('/').pop(), exists: !!d, get: k => d && d.fields[k] });
  const doc = p => ({ path: p, get: async () => snap(p, docs.get(p)) });
  return {
    docs,
    doc,
    collection: name => ({
      get: async () => ({
        docs: [...docs]
          .filter(([p]) => p.startsWith(name + '/') && p.split('/').length === name.split('/').length + 1)
          .map(([p, d]) => snap(p, d))
      })
    }),
    async runTransaction(fn, { maxAttempts = 5 } = {}) {
      for (let i = 0; i < maxAttempts; i++) {
        const seen = new Map(), writes = [];
        const t = {
          async getAll(...refs) {
            return refs.map(r => {
              const d = docs.get(r.path);
              seen.set(r.path, d ? d.v : 0);
              return snap(r.path, d);
            });
          },
          set(r, fields) { writes.push([r.path, fields]); },
          delete(r) { writes.push([r.path, null]); }
        };
        const out = await fn(t);
        if ([...seen].some(([p, v]) => (docs.get(p)?.v || 0) !== v)) continue;
        version++;
        for (const [p, f] of writes) f === null ? docs.delete(p) : docs.set(p, { fields: f, v: version });
        return out;
      }
      throw new Error('ABORTED');
    }
  };
}

async function startServer({ karte = true, nowIso = '2026-12-01T00:00:00.000Z', extraConfig = {}, extraEnv = {}, aiClient = null } = {}) {
  let currentNow = new Date(nowIso);
  const logs = [];
  const log = {
    info: (...a) => logs.push(a.join(' ')),
    warn: (...a) => logs.push(a.join(' ')),
    error: (...a) => logs.push(a.join(' '))
  };
  const app = createApp({
    env: {
      CANCEL_SECRET: SECRET,
      ADMIN_TOKEN,
      ADMIN_PASSWORD,
      PUBLIC_URL: 'https://booking.example',
      LINE_LOGIN_CHANNEL_ID: '1000000000',
      LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access',
      LINE_CHANNEL_SECRET: LINE_SECRET,
      SALON_CONFIG: tmpConfig({ ...sample, features: { ...sample.features, karte }, ...extraConfig }),
      ...extraEnv
    },
    fetchImpl: fakeLineFetch(),
    now: () => new Date(currentNow.getTime()),
    log,
    aiClient
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, rawBody, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: rawBody !== undefined ? headers : { 'Content-Type': 'application/json', ...headers },
      body: rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : undefined)
    });
    const ct = res.headers.get('content-type') || '';
    return {
      status: res.status,
      headers: res.headers,
      body: ct.includes('json') ? await res.json() : await res.text()
    };
  };
  return {
    ...app,
    logs,
    call,
    setNow: iso => { currentNow = new Date(iso); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('full PII erasure across entire store (karte, merged source, reservations, operations, notifications, lineLinks, conversations) while preserving sales records and another customer', async t => {
  const s = await startServer({ karte: true, nowIso: '2026-12-01T00:00:00.000Z' });
  t.after(s.close);

  // Target customer A: LINE booking (Dec 2) + store booking (Dec 3, later cancelled) + merged old karte
  const aLineBook = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(),
      menuIds: ['cut'],
      date: '2026-12-02',
      time: '11:00',
      customer: { name: '消去 花子', phone: '09011119999', email: 'hanako.erase@example.invalid' },
      note: '消去 花子のメモ（09011119999）',
      lineIdToken: 'token-a'
    }
  });
  assert.equal(aLineBook.status, 200);
  const rA1Id = aLineBook.body.reservation.id;
  const cidA = (await s.store.get('reservations/' + rA1Id)).data.customerId;

  // Store-created booking for A (so operations/{reqId} contains full customer PII copy!)
  const aStoreBook = await s.call('/api/admin/reservations', {
    method: 'POST',
    headers: ADMIN_HDR,
    body: {
      requestId: rid(),
      menuIds: ['cut'],
      date: '2026-12-03',
      time: '11:00',
      customerId: cidA,
      customer: { name: '消去 花子', phone: '09011119999', email: 'hanako.erase@example.invalid' },
      note: '店舗登録の要望：hanako.erase@example.invalid'
    }
  });
  assert.equal(aStoreBook.status, 200);
  const rA2Id = aStoreBook.body.reservation.id;

  // Cancel A's Dec 3 booking (creates another operations/ doc with customer PII copy!)
  const aCancel = await s.call(`/api/admin/reservations/${rA2Id}/cancel`, {
    method: 'POST',
    headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: aStoreBook.body.reservation.revision, reason: 'customer_request' }
  });
  assert.equal(aCancel.status, 200);

  // Add notes, profileNote, firstVisitBefore, and visit record to A's karte
  const kA0 = (await s.call(`/api/admin/customers/${cidA}`, { headers: ADMIN_HDR })).body;
  const profA = await s.call(`/api/admin/customers/${cidA}/profile`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { profileNote: '消去 花子の秘密アレルギー', firstVisitBefore: '2023-04', expectedRevision: kA0.revision }
  });
  assert.equal(profA.status, 200);
  const visA = await s.call(`/api/admin/customers/${cidA}/visits/${rA1Id}`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { treatment: 'ボブ 2cm', recipe: '秘密カラー剤', memo: '消去 花子メモ', expectedRevision: profA.body.revision }
  });
  assert.equal(visA.status, 200);
  await s.call(`/api/admin/customers/${cidA}/notes`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), text: '09011119999 に折り返し済み' }
  });

  // Create a second old karte (maiden name) and merge it into cidA
  const oldKarte = await s.call('/api/admin/customers', {
    method: 'POST', headers: ADMIN_HDR,
    body: { name: '旧姓 消去子', phone: '08022228888', email: 'maiden.erase@example.invalid' }
  });
  assert.equal(oldKarte.status, 200);
  const mergedSrcId = oldKarte.body.customer.id;
  const mergeOut = await s.call(`/api/admin/customers/${cidA}/merge`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { sourceId: mergedSrcId }
  });
  assert.equal(mergeOut.status, 200);

  // Seed notifications (sent, retrying, unresolved) and AI conversation for A, plus a reminder error on rA1
  await s.store.runTransaction(async tx => {
    const rDoc = await tx.get('reservations/' + rA1Id);
    tx.set('reservations/' + rA1Id, {
      ...rDoc.data,
      reminder: { for: '2026-12-02 11:00', claimedAt: '2026-12-01T10:00:00.000Z', error: 'SMTP failed for hanako.erase@example.invalid' }
    });
    tx.set('notifications/notif-a-1', {
      id: 'notif-a-1', reservationId: rA1Id, status: 'retrying', target: 'customer', type: 'created',
      channel: 'email', lastError: 'bounce hanako.erase@example.invalid', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z'
    });
    tx.set('notifications/notif-a-2', {
      id: 'notif-a-2', reservationId: rA2Id, status: 'sent', target: 'owner', type: 'cancelled',
      channel: 'email', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z'
    });
    tx.set(conversationPathOf(USER_A), {
      messages: [{ role: 'user', content: '消去 花子です。09011119999 で予約したいです。hanako.erase@example.invalid' }],
      proposals: { p1: { customer: { name: '消去 花子', phone: '09011119999', lineUserId: USER_A } } },
      turn: 1, updatedAt: '2026-12-01T00:00:00.000Z', seenEvents: [], model: 'test'
    });
  });

  // Customer B (completely separate person — MUST NOT change by a single character!)
  const bBook = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(),
      menuIds: ['cut'],
      date: '2026-12-02',
      time: '14:00',
      customer: { name: '残存 太郎', phone: '09033334444', email: 'keep.taro@example.invalid' },
      note: '残存メモ',
      lineIdToken: 'token-b'
    }
  });
  assert.equal(bBook.status, 200);
  const rBId = bBook.body.reservation.id;
  const cidB = (await s.store.get('reservations/' + rBId)).data.customerId;

  // Family member C sharing Customer A's phone number (different name, different LINE ID — MUST NOT be touched!)
  const cBook = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(),
      menuIds: ['cut'],
      date: '2026-12-04',
      time: '11:00',
      customer: { name: '家族 次郎', phone: '09011119999', email: 'family.jiro@example.invalid' },
      lineIdToken: 'token-c'
    }
  });
  assert.equal(cBook.status, 200);
  const rCId = cBook.body.reservation.id;
  const cidC = (await s.store.get('reservations/' + rCId)).data.customerId;

  await s.store.runTransaction(async tx => {
    tx.set('notifications/notif-b-1', {
      id: 'notif-b-1', reservationId: rBId, status: 'sent', target: 'customer', type: 'created',
      channel: 'line', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z'
    });
    tx.set(conversationPathOf(USER_B), {
      messages: [{ role: 'user', content: '残存 太郎の会話' }],
      proposals: {}, turn: 1, updatedAt: '2026-12-01T00:00:00.000Z', seenEvents: [], model: 'test'
    });
  });

  // Snapshot all of Customer B's and Customer C's docs before deleting Customer A
  const dumpBefore = s.store.dump();
  const bKeys = [
    'customers/' + cidB,
    'reservations/' + rBId,
    'notifications/notif-b-1',
    lineLinkPathOf(USER_B),
    conversationPathOf(USER_B),
    'customers/' + cidC,
    'reservations/' + rCId,
    lineLinkPathOf(USER_C)
  ];
  const bSnapshotBefore = Object.fromEntries(bKeys.map(k => [k, dumpBefore[k]]));

  // Advance clock to Dec 5 so Dec 2 and Dec 3 are in the past (while C's Dec 4 is also past; even if C had a future booking it won't block A)
  s.setNow('2026-12-05T00:00:00.000Z');

  // Preview deletion
  const prev = await s.call('/api/admin/customers/delete/preview', {
    method: 'POST', headers: ADMIN_HDR,
    body: { customerId: cidA }
  });
  assert.equal(prev.status, 200);
  assert.equal(prev.body.ok, true);
  assert.equal(prev.body.canDelete, true);
  assert.equal(prev.body.counts.customers, 2); // primary + merged source
  assert.equal(prev.body.counts.reservations, 2);
  assert.equal(prev.body.counts.operations, 3); // create rA1, create rA2, cancel rA2
  assert.equal(prev.body.counts.notifications, 2);
  assert.equal(prev.body.counts.lineLinks, 1);
  assert.equal(prev.body.counts.conversations, 1);

  // Execute deletion
  const delReqId = rid();
  const del = await s.call('/api/admin/customers/delete', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: delReqId, customerId: cidA }
  });
  assert.equal(del.status, 200);
  assert.equal(del.body.ok, true);
  assert.equal(del.body.deletionId, delReqId);
  assert.equal(del.body.postStartReservations, 0);
  assert.deepEqual(del.body.counts, {
    customers: 2,
    reservations: 2,
    operations: 3,
    notifications: 2,
    lineLinks: 1,
    conversations: 1
  });

  // 1) ENTIRE STORE AUDIT: JSON.stringify every document (excluding Customer C's shared phone which belongs to C)
  const dumpAfter = s.store.dump();
  const dumpWithoutFamilyC = Object.fromEntries(
    Object.entries(dumpAfter).filter(([p]) =>
      p !== 'customers/' + cidC && p !== 'reservations/' + rCId && p !== lineLinkPathOf(USER_C)
    )
  );
  const fullJson = JSON.stringify(dumpWithoutFamilyC);
  for (const needle of [
    '消去 花子',
    '消去花子',
    '09011119999',
    'hanako.erase@example.invalid',
    USER_A,
    '旧姓 消去子',
    '08022228888',
    'maiden.erase@example.invalid',
    '秘密アレルギー',
    '秘密カラー剤'
  ]) {
    assert.equal(fullJson.includes(needle), false, `PII leaked in store after deletion: ${needle}`);
  }

  // 2) Past reservations kept as sales records with 「削除済みのお客様」
  const rA1After = dumpAfter['reservations/' + rA1Id];
  assert.equal(rA1After.start.date, '2026-12-02');
  assert.equal(rA1After.start.time, '11:00');
  assert.deepEqual(rA1After.menuIds, ['cut']);
  assert.equal(rA1After.pricing.total.minYen, 4000);
  assert.equal(rA1After.status, 'confirmed');
  assert.deepEqual(rA1After.customer, { name: '削除済みのお客様', deleted: true });
  assert.equal(rA1After.note, null);
  assert.equal(rA1After.customerId, undefined);
  assert.equal(rA1After.reminder, undefined);

  const rA2After = dumpAfter['reservations/' + rA2Id];
  assert.equal(rA2After.status, 'cancelled');
  assert.equal(rA2After.cancelReason, 'customer_request');
  assert.deepEqual(rA2After.customer, { name: '削除済みのお客様', deleted: true });
  assert.equal(rA2After.note, null);

  // Admin reservation list shows 「削除済みのお客様」
  const listRes = await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-10&includeInactive=1', { headers: ADMIN_HDR });
  assert.equal(listRes.status, 200);
  const listedA1 = listRes.body.find(r => r.id === rA1Id);
  assert.equal(listedA1.customer.name, '削除済みのお客様');
  assert.equal(listedA1.customer.deleted, true);

  // 3) deletions/{id} records ONLY timestamps, staffId, status, and counts (zero PII, zero pending arrays)
  const delAudit = dumpAfter['deletions/' + delReqId];
  assert.ok(delAudit);
  assert.equal(delAudit.status, 'completed');
  assert.ok(delAudit.completedAt);
  assert.deepEqual(delAudit.counts, del.body.counts);
  assert.equal(delAudit.pending, undefined);
  assert.equal(delAudit.matchFingerprints, undefined);
  assert.equal(delAudit.knownReservationIds, undefined);

  // 4) days/{date} has no PII; limits/{date} retains hashes only
  assert.doesNotMatch(JSON.stringify(dumpAfter['days/2026-12-02']), /消去|09011119999|hanako|Uaaa/);
  const limDoc = dumpAfter['limits/2026-12-01'];
  assert.ok(limDoc && limDoc.total >= 1);
  assert.doesNotMatch(JSON.stringify(limDoc), /09011119999|hanako\.erase/);

  // 5) Customer B and family member C are 100% unchanged!
  for (const k of bKeys) {
    assert.deepEqual(dumpAfter[k], bSnapshotBefore[k], `Other customer doc ${k} must not change`);
  }

  // 6) Zero PII in server logs
  const logText = s.logs.join('\n');
  for (const needle of ['消去 花子', '09011119999', 'hanako.erase@example.invalid', USER_A]) {
    assert.equal(logText.includes(needle), false, `PII leaked in logs: ${needle}`);
  }
});

test('upcoming active reservations (confirmed and pending) block deletion and return list; deleting after cancel succeeds', async t => {
  const s = await startServer({
    karte: true,
    nowIso: '2026-12-01T00:00:00.000Z',
    extraConfig: { booking: { ...sample.booking, approval: { enabled: true, autoConfirmMinutesBefore: 60 } } }
  });
  t.after(s.close);

  // 1 confirmed upcoming (Dec 10) + 1 pending upcoming (Dec 12)
  const rConf = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '11:00', customer: { name: '予定 あり子', phone: '09044445555' } }
  });
  assert.equal(rConf.status, 200);
  const cid = rConf.body.reservation.customerId;

  const rPend = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-12', time: '14:00', customer: { name: '予定 あり子', phone: '09044445555' } }
  });
  assert.equal(rPend.status, 200);
  assert.equal(rPend.body.reservation.status, 'pending');

  // Preview shows 2 blocking upcoming reservations with date, time, and menus
  const prev = await s.call('/api/admin/customers/delete/preview', {
    method: 'POST', headers: ADMIN_HDR,
    body: { customerId: cid }
  });
  assert.equal(prev.status, 200);
  assert.equal(prev.body.canDelete, false);
  assert.equal(prev.body.blockedReason, 'has_upcoming_reservations');
  assert.equal(prev.body.upcomingReservations.length, 2);
  assert.equal(prev.body.upcomingReservations[0].date, '2026-12-10');
  assert.equal(prev.body.upcomingReservations[0].status, 'confirmed');
  assert.ok(prev.body.upcomingReservations[0].menus.length > 0);
  assert.equal(prev.body.upcomingReservations[1].date, '2026-12-12');
  assert.equal(prev.body.upcomingReservations[1].status, 'pending');

  // Delete refused with 409 and nothing deleted
  const blocked = await s.call('/api/admin/customers/delete', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), customerId: cid }
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'has_upcoming_reservations');
  assert.equal(blocked.body.upcomingCount, 2);
  assert.equal((await s.store.get('customers/' + cid)).exists, true);

  // Cancel confirmed only -> pending STILL blocks!
  await s.call(`/api/admin/reservations/${rConf.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: rConf.body.reservation.revision, reason: 'customer_request' }
  });
  const stillBlocked = await s.call('/api/admin/customers/delete/preview', {
    method: 'POST', headers: ADMIN_HDR,
    body: { customerId: cid }
  });
  assert.equal(stillBlocked.body.canDelete, false);
  assert.equal(stillBlocked.body.upcomingReservations.length, 1);

  // Cancel pending too -> now preview allows and delete succeeds!
  const pendRaw = (await s.store.get('reservations/' + rPend.body.reservation.id)).data;
  await s.call(`/api/admin/reservations/${pendRaw.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: pendRaw.revision, reason: 'customer_request' }
  });
  const okPrev = await s.call('/api/admin/customers/delete/preview', {
    method: 'POST', headers: ADMIN_HDR,
    body: { customerId: cid }
  });
  assert.equal(okPrev.body.canDelete, true);

  const okDel = await s.call('/api/admin/customers/delete', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), customerId: cid }
  });
  assert.equal(okDel.status, 200);
  assert.equal(okDel.body.ok, true);
  assert.equal(okDel.body.counts.customers, 1);
  assert.equal(okDel.body.counts.reservations, 2);
});

test('crash/resume mid-batch with same requestId finishes cleanly without double-counting, and repeated calls are idempotent', async () => {
  let failOnCommit = false;
  let commitCount = 0;
  let failAt = 0;
  const store = createMemoryStore({
    hooks: {
      beforeCommit: async () => {
        commitCount++;
        if (failOnCommit && commitCount === failAt) {
          throw new Error('simulated_crash_at_' + commitCount);
        }
      }
    }
  });
  let currentNow = new Date('2026-12-01T00:00:00.000Z');
  const svc = createBookingService({
    config: { ...sample, features: { ...sample.features, karte: true } },
    store,
    now: () => new Date(currentNow.getTime()),
    cancelSecret: SECRET
  });

  // Create 5 bookings for one LINE customer across open days
  const dates = ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-08'];
  const resIds = [];
  for (const date of dates) {
    const out = await svc.create({
      requestId: rid(),
      menuIds: ['cut'],
      date,
      time: '11:00',
      customer: { name: '分割 削除子', phone: '09066667777', email: 'batch@example.invalid', lineUserId: USER_A },
      note: 'メモ ' + date
    }, STAFF);
    assert.equal(out.ok, true);
    resIds.push(out.reservation.id);
  }
  const cid = (await store.get('reservations/' + resIds[0])).data.customerId;

  // Seed lineLink, conversation, and 3 notifications
  await store.runTransaction(async tx => {
    tx.set(lineLinkPathOf(USER_A), { name: '分割 削除子', phone: '09066667777', email: 'batch@example.invalid', linkedAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' });
    tx.set(conversationPathOf(USER_A), { messages: [{ role: 'user', content: '分割 削除子' }], proposals: {}, turn: 1, updatedAt: '2026-12-01T00:00:00.000Z', seenEvents: [], model: 'm' });
    for (let i = 0; i < 3; i++) {
      tx.set('notifications/n-' + i, { id: 'n-' + i, reservationId: resIds[i], status: 'unresolved', target: 'customer', type: 'created', channel: 'line' });
    }
  });

  // Advance clock so all 5 bookings are in the past
  currentNow = new Date('2026-12-20T00:00:00.000Z');
  const delReqId = rid();

  // Crash #1: right after Phase 1 + Batch 1 of reservations (commit 3 fails)
  commitCount = 0; failOnCommit = true; failAt = 3;
  await assert.rejects(
    svc.deleteCustomerData({ requestId: delReqId, customerId: cid, batchSize: 2 }, STAFF),
    /simulated_crash_at_3/
  );
  const mid1 = (await store.get('deletions/' + delReqId)).data;
  assert.equal(mid1.status, 'in_progress');
  assert.equal(mid1.counts.reservations, 2);
  assert.equal(mid1.pending.reservations.length, 3);

  // Crash #2: resume, then crash mid-operations (commit 3 fails again)
  commitCount = 0; failOnCommit = true; failAt = 3;
  await assert.rejects(
    svc.deleteCustomerData({ requestId: delReqId, customerId: cid, batchSize: 2 }, STAFF),
    /simulated_crash_at_3/
  );
  const mid2 = (await store.get('deletions/' + delReqId)).data;
  assert.equal(mid2.status, 'in_progress');
  assert.equal(mid2.counts.reservations, 5);
  assert.equal(mid2.pending.reservations.length, 0);

  // Final resume: succeeds completely!
  failOnCommit = false;
  const done = await svc.deleteCustomerData({ requestId: delReqId, customerId: cid, batchSize: 2 }, STAFF);
  assert.equal(done.ok, true);
  assert.equal(done.resumed, true);
  assert.equal(done.replayed, false);
  assert.deepEqual(done.counts, {
    customers: 1,
    reservations: 5,
    operations: 5,
    notifications: 3,
    lineLinks: 1,
    conversations: 1
  });
  assert.equal(done.postStartReservations, 0);

  // Zero PII anywhere in store
  const fullJson = JSON.stringify(store.dump());
  for (const needle of ['分割 削除子', '09066667777', 'batch@example.invalid', USER_A]) {
    assert.equal(fullJson.includes(needle), false, `PII leaked after resume: ${needle}`);
  }

  // Idempotent replay: calling again with same requestId returns identical result
  const replay = await svc.deleteCustomerData({ requestId: delReqId, customerId: cid, batchSize: 2 }, STAFF);
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.deletionId, done.deletionId);
  assert.equal(replay.completedAt, done.completedAt);
  assert.deepEqual(replay.counts, done.counts);
  assert.equal(replay.postStartReservations, done.postStartReservations);

  // Reusing the same requestId for a DIFFERENT target is refused with request_id_reused
  await assert.rejects(
    svc.deleteCustomerData({ requestId: delReqId, customerId: 'c-other-id' }, STAFF),
    err => err.code === 'request_id_reused'
  );
});

test('concurrent new booking arriving during deletion is NOT deleted and is counted in postStartReservations', async () => {
  let svc;
  let injected = false;
  let newResId = null;
  let deleting = false;
  let commitsDuringDelete = 0;

  const store = createMemoryStore({
    hooks: {
      beforeCommit: async ({ paths }) => {
        if (deleting && !injected && paths.some(p => p.startsWith('reservations/'))) {
          commitsDuringDelete++;
          if (commitsDuringDelete === 1) {
            injected = true;
            // Same customer makes a brand-new future booking while deletion is in progress!
            const created = await svc.create({
              requestId: rid(),
              menuIds: ['cut'],
              date: '2026-12-25',
              time: '15:00',
              customer: { name: '途中 予約子', phone: '09088881111', email: 'mid@example.invalid', lineUserId: USER_A }
            }, CUSTOMER);
            assert.equal(created.ok, true);
            newResId = created.reservation.id;
          }
        }
      }
    }
  });

  let currentNow = new Date('2026-12-01T00:00:00.000Z');
  svc = createBookingService({
    config: { ...sample, features: { ...sample.features, karte: true } },
    store,
    now: () => new Date(currentNow.getTime()),
    cancelSecret: SECRET
  });

  // 2 past reservations
  const r1 = await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00',
    customer: { name: '途中 予約子', phone: '09088881111', email: 'mid@example.invalid', lineUserId: USER_A }
  }, CUSTOMER);
  const r2 = await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '11:00',
    customer: { name: '途中 予約子', phone: '09088881111', email: 'mid@example.invalid', lineUserId: USER_A }
  }, CUSTOMER);
  const cid = (await store.get('reservations/' + r1.reservation.id)).data.customerId;

  currentNow = new Date('2026-12-10T00:00:00.000Z');
  deleting = true;
  const out = await svc.deleteCustomerData({ requestId: rid(), customerId: cid, batchSize: 1 }, STAFF);
  deleting = false;

  assert.equal(injected, true);
  assert.equal(out.ok, true);
  assert.equal(out.counts.reservations, 2);
  assert.equal(out.postStartReservations, 1);

  // Old 2 reservations are anonymized
  assert.deepEqual((await store.get('reservations/' + r1.reservation.id)).data.customer, { name: '削除済みのお客様', deleted: true });
  assert.deepEqual((await store.get('reservations/' + r2.reservation.id)).data.customer, { name: '削除済みのお客様', deleted: true });

  // New reservation created during deletion is COMPLETELY INTACT!
  const newDoc = (await store.get('reservations/' + newResId)).data;
  assert.equal(newDoc.status, 'confirmed');
  assert.equal(newDoc.start.date, '2026-12-25');
  assert.equal(newDoc.customer.name, '途中 予約子');
  assert.equal(newDoc.customer.phone, '09088881111');
  assert.equal(newDoc.customer.deleted, undefined);
});

test('works when features.karte is OFF: search by phone/email/name expands related phone/email candidates, preview & delete by reservationIds', async t => {
  const s = await startServer({ karte: false, nowIso: '2026-12-01T00:00:00.000Z' });
  t.after(s.close);

  // Customer with 2 past bookings: one under maiden name sharing phone & email, plus LINE conversation
  const b1 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00',
      customer: { name: '旧姓 オフ子', phone: '09099990001', email: 'offko@example.invalid' },
      lineIdToken: 'token-a'
    }
  });
  const b2 = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '11:00',
      customer: { name: '新姓 オフ子', phone: '09099990001', email: 'offko@example.invalid' }
    }
  });
  // Unrelated customer
  const bOther = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-04', time: '11:00',
      customer: { name: '無関係 三郎', phone: '09099990002' }
    }
  });
  assert.equal(b1.status, 200);
  assert.equal(b2.status, 200);
  assert.equal(bOther.status, 200);

  await s.store.runTransaction(async tx => {
    tx.set(conversationPathOf(USER_A), { messages: [{ role: 'user', content: 'オフ子のAI会話' }], proposals: {}, turn: 1, updatedAt: '2026-12-01T00:00:00.000Z', seenEvents: [], model: 'm' });
  });

  s.setNow('2026-12-10T00:00:00.000Z');

  // Search by new name -> finds b2 directly AND expands b1 via matching phone/email!
  const search = await s.call('/api/admin/customers/delete/search?q=' + encodeURIComponent('新姓 オフ子'), { headers: ADMIN_HDR });
  assert.equal(search.status, 200);
  assert.equal(search.body.candidates.length, 2);
  const candIds = search.body.candidates.map(c => c.id).sort();
  assert.deepEqual(candIds, [b1.body.reservation.id, b2.body.reservation.id].sort());
  // Never leaks raw lineUserId in search results
  assert.doesNotMatch(JSON.stringify(search.body), new RegExp(USER_A));

  // Search by email works too
  const byEmail = await s.call('/api/admin/customers/delete/search?q=' + encodeURIComponent('offko@example.invalid'), { headers: ADMIN_HDR });
  assert.equal(byEmail.body.candidates.length, 2);

  // Preview and delete by reservationIds with karte OFF
  const prev = await s.call('/api/admin/customers/delete/preview', {
    method: 'POST', headers: ADMIN_HDR,
    body: { reservationIds: [b1.body.reservation.id, b2.body.reservation.id] }
  });
  assert.equal(prev.status, 200);
  assert.equal(prev.body.canDelete, true);
  assert.equal(prev.body.counts.customers, 0);
  assert.equal(prev.body.counts.reservations, 2);
  assert.equal(prev.body.counts.lineLinks, 1);
  assert.equal(prev.body.counts.conversations, 1);

  const del = await s.call('/api/admin/customers/delete', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), reservationIds: [b1.body.reservation.id, b2.body.reservation.id] }
  });
  assert.equal(del.status, 200);
  assert.equal(del.body.ok, true);
  assert.equal(del.body.counts.reservations, 2);
  assert.equal(del.body.counts.lineLinks, 1);
  assert.equal(del.body.counts.conversations, 1);

  const fullJson = JSON.stringify(s.store.dump());
  for (const needle of ['旧姓 オフ子', '新姓 オフ子', '09099990001', 'offko@example.invalid', USER_A]) {
    assert.equal(fullJson.includes(needle), false, `PII leaked with karte OFF: ${needle}`);
  }
  // Unrelated customer intact
  assert.equal((await s.store.get('reservations/' + bOther.body.reservation.id)).data.customer.name, '無関係 三郎');

  // Karte OFF: upcoming active booking for the SAME customer blocks even if unchecked,
  // while a family member sharing phone (different name) with an upcoming booking does NOT block.
  const pastSame = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-05', time: '11:00', force: true, customer: { name: '家族 花子', phone: '09055551234' } }
  });
  const futureSame = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-15', time: '11:00', customer: { name: '家族 花子', phone: '09055551234' } }
  });
  const futureFamily = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-16', time: '11:00', customer: { name: '家族 太郎', phone: '09055551234' } }
  });
  assert.equal(pastSame.status, 200);
  assert.equal(futureSame.status, 200);
  assert.equal(futureFamily.status, 200);

  // Selecting only pastSame is still blocked by futureSame
  const blk = await s.call('/api/admin/customers/delete/preview', {
    method: 'POST', headers: ADMIN_HDR,
    body: { reservationIds: [pastSame.body.reservation.id] }
  });
  assert.equal(blk.status, 200);
  assert.equal(blk.body.canDelete, false);
  assert.equal(blk.body.upcomingReservations.length, 1);
  assert.equal(blk.body.upcomingReservations[0].id, futureSame.body.reservation.id);

  // After cancelling futureSame, futureFamily (different name, same phone) does NOT block and stays untouched!
  await s.call(`/api/admin/reservations/${futureSame.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: futureSame.body.reservation.revision, reason: 'customer_request' }
  });
  const okAfter = await s.call('/api/admin/customers/delete', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), reservationIds: [pastSame.body.reservation.id, futureSame.body.reservation.id] }
  });
  assert.equal(okAfter.status, 200);
  assert.equal(okAfter.body.ok, true);
  assert.equal((await s.store.get('reservations/' + futureFamily.body.reservation.id)).data.customer.name, '家族 太郎');
});

test('works on Firestore store adapter with root prefix', async () => {
  const db = fakeFirestore();
  const store = createFirestoreStore({ db, root: 'salons/sample' });
  let currentNow = new Date('2026-12-01T00:00:00.000Z');
  const svc = createBookingService({
    config: { ...sample, features: { ...sample.features, karte: true } },
    store,
    now: () => new Date(currentNow.getTime()),
    cancelSecret: SECRET
  });

  const booked = await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00',
    customer: { name: 'クラウド 花子', phone: '09077771234', email: 'fs@example.invalid', lineUserId: USER_A },
    note: 'Firestore メモ'
  }, CUSTOMER);
  assert.equal(booked.ok, true);
  const rId = booked.reservation.id;
  const cid = (await store.get('reservations/' + rId)).data.customerId;

  await store.runTransaction(async tx => {
    tx.set('notifications/fs-n1', { id: 'fs-n1', reservationId: rId, status: 'retrying', target: 'customer', type: 'created', channel: 'line' });
    tx.set(conversationPathOf(USER_A), { messages: [{ role: 'user', content: 'クラウド 花子の会話' }], proposals: {}, turn: 1, updatedAt: '2026-12-01T00:00:00.000Z', seenEvents: [], model: 'm' });
  });

  currentNow = new Date('2026-12-10T00:00:00.000Z');
  const prev = await svc.previewCustomerDeletion({ customerId: cid }, STAFF);
  assert.equal(prev.canDelete, true);
  assert.equal(prev.counts.customers, 1);
  assert.equal(prev.counts.reservations, 1);
  assert.equal(prev.counts.notifications, 1);
  assert.equal(prev.counts.lineLinks, 1);
  assert.equal(prev.counts.conversations, 1);

  const reqId = rid();
  const del = await svc.deleteCustomerData({ requestId: reqId, customerId: cid }, STAFF);
  assert.equal(del.ok, true);
  assert.equal(del.counts.customers, 1);
  assert.equal(del.counts.reservations, 1);
  assert.equal(del.counts.notifications, 1);
  assert.equal(del.counts.lineLinks, 1);
  assert.equal(del.counts.conversations, 1);
  assert.ok(db.docs.has('salons/sample/deletions/' + reqId));

  // Verify zero PII in ALL Firestore documents
  const allFsJson = JSON.stringify([...db.docs.entries()]);
  for (const needle of ['クラウド 花子', '09077771234', 'fs@example.invalid', USER_A, 'Firestore メモ']) {
    assert.equal(allFsJson.includes(needle), false, `PII leaked in Firestore: ${needle}`);
  }
});

test('security: customer actor, unauthenticated, LINE webhook, and cross-origin cookie cannot invoke deletion', async t => {
  const s = await startServer({ karte: true, nowIso: '2026-12-01T00:00:00.000Z' });
  t.after(s.close);

  const booked = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name: '権限 テスト', phone: '09012340000' } }
  });
  const cid = booked.body.reservation.customerId;
  s.setNow('2026-12-10T00:00:00.000Z');

  // 1) Engine directly rejects customer actor
  await assert.rejects(
    s.svc.previewCustomerDeletion({ customerId: cid }, CUSTOMER),
    err => err.code === 'unauthorized_store_operation'
  );
  await assert.rejects(
    s.svc.deleteCustomerData({ requestId: rid(), customerId: cid }, CUSTOMER),
    err => err.code === 'unauthorized_store_operation'
  );
  await assert.rejects(
    s.svc.searchReservationsForDeletion({ query: '090' }, CUSTOMER),
    err => err.code === 'unauthorized_store_operation'
  );

  // 2) Unauthenticated HTTP calls -> 401
  assert.equal((await s.call('/api/admin/customers/delete/search?q=090')).status, 401);
  assert.equal((await s.call('/api/admin/customers/delete/preview', { method: 'POST', body: { customerId: cid } })).status, 401);
  assert.equal((await s.call('/api/admin/customers/delete', { method: 'POST', body: { requestId: rid(), customerId: cid } })).status, 401);

  // 3) LINE webhook cannot delete customer data
  const webhookRaw = JSON.stringify({
    events: [{ type: 'message', webhookEventId: 'ev-del-1', replyToken: 'rt1', source: { type: 'user', userId: USER_A }, message: { type: 'text', text: '私のデータを削除して' } }]
  });
  const sig = crypto.createHmac('sha256', LINE_SECRET).update(webhookRaw).digest('base64');
  const wh = await s.call('/api/line/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-line-signature': sig },
    rawBody: webhookRaw
  });
  assert.equal(wh.status, 200);
  assert.equal((await s.store.get('customers/' + cid)).exists, true);

  // 4) Passphrase login Cookie + wrong or missing Origin -> 403 invalid_origin
  const login = await s.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const badOriginPrev = await s.call('/api/admin/customers/delete/preview', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://evil.example' },
    body: { customerId: cid }
  });
  assert.equal(badOriginPrev.status, 403);
  assert.equal(badOriginPrev.body.code, 'invalid_origin');

  const noOriginDel = await s.call('/api/admin/customers/delete', {
    method: 'POST',
    headers: { Cookie: cookie },
    body: { requestId: rid(), customerId: cid }
  });
  assert.equal(noOriginDel.status, 403);
  assert.equal(noOriginDel.body.code, 'invalid_origin');
  assert.equal((await s.store.get('customers/' + cid)).exists, true);

  // 5) Passphrase login Cookie + matching PUBLIC_URL Origin -> 200 succeeds!
  const goodOriginPrev = await s.call('/api/admin/customers/delete/preview', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://booking.example' },
    body: { customerId: cid }
  });
  assert.equal(goodOriginPrev.status, 200);
  assert.equal(goodOriginPrev.body.canDelete, true);

  const goodOriginDel = await s.call('/api/admin/customers/delete', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://booking.example' },
    body: { requestId: rid(), customerId: cid }
  });
  assert.equal(goodOriginDel.status, 200);
  assert.equal(goodOriginDel.body.ok, true);
  assert.equal((await s.store.get('customers/' + cid)).exists, false);
});

test('admin.html includes karte bottom delete button, settings deletion tab, confirmation UI, and obeys safety rules', () => {
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/admin.html'), 'utf8');
  assert.doesNotMatch(html, /\binnerHTML\b/);
  assert.doesNotMatch(html, /\b(window\.)?(confirm|alert)\s*\(/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /type\s*=\s*["']?number["']?/i);

  // Red button at the bottom of karte detail (after k-notes)
  const idxNotes = html.indexOf('id="k-notes"');
  const idxDelBtn = html.indexOf('id="k-delete"');
  assert.ok(idxNotes > 0 && idxDelBtn > idxNotes, 'k-delete button must be placed at the bottom of karte detail (after k-notes)');
  assert.match(html, /id="k-delete"[^>]*class="danger"[^>]*>このお客様のデータを削除</);

  // Settings tab and required Japanese copy
  for (const text of [
    'お客様データの削除',
    '先に取り消す予約：',
    '削除する',
    '削除しました（',
    '削除のあとに入った予約：',
    '/api/admin/customers/delete/preview',
    '/api/admin/customers/delete',
    '/api/admin/customers/delete/search'
  ]) {
    assert.ok(html.includes(text), `admin.html should include: ${text}`);
  }

  // Script parses cleanly
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new vm.Script(m[1]));
});

test('an older booking of ANOTHER customer that only shares the email is not reported as a booking made after deletion', async () => {
  const store = createMemoryStore();
  let currentNow = new Date('2026-12-01T00:00:00.000Z');
  const svc = createBookingService({
    config: { ...sample, features: { ...sample.features, karte: true } },
    store,
    now: () => new Date(currentNow.getTime()),
    cancelSecret: SECRET
  });
  const shared = 'family@example.invalid';
  const mine = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00',
    customer: { name: '消す 一郎', phone: '09011112222', email: shared } }, CUSTOMER);
  const other = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '11:00',
    customer: { name: '残す 花子', phone: '09033334444', email: shared } }, CUSTOMER);
  const cid = (await store.get('reservations/' + mine.reservation.id)).data.customerId;
  const otherCid = (await store.get('reservations/' + other.reservation.id)).data.customerId;
  assert.notEqual(cid, otherCid);

  currentNow = new Date('2026-12-10T00:00:00.000Z');
  const out = await svc.deleteCustomerData({ requestId: rid(), customerId: cid }, STAFF);
  assert.equal(out.ok, true);
  assert.equal(out.postStartReservations, 0);
  const kept = (await store.get('reservations/' + other.reservation.id)).data;
  assert.equal(kept.customer.name, '残す 花子');
});
