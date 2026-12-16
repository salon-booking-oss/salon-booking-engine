'use strict';
// Tests for enhanced カルテ (features.karte):
// - Per-visit treatment records (treatment/recipe/memo, overwrite, revision conflict, cancelled forbidden, <= 2000 chars)
// - Dynamic visit stats (visitCount, firstVisitDate, lastVisitDate across timezones; firstVisitBefore manual marker)
// - Customer merge (reservations/visits/notes/profileNote/lineUserId/email, hidden from search, different lineUserId blocked,
//   batched crash/resume without duplicating notes or profileNote)
// - Customer registration (duplicate name+phone -> customer_already_exists), booking linked to karte,
//   and customer deletion (blocked with upcoming bookings; anonymizes past reservations & deletes karte + lineLinks)
// - Empty-query 20-item pagination, features.karte:false -> 404 on all endpoints, and admin.html checks.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createBookingService, createMemoryStore } = require('../src/index.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const SECRET = 'k'.repeat(40);
const ADMIN_TOKEN = 'admin-token-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const STAFF = { kind: 'store', staffId: 'owner-1' };
const CUSTOMER = { kind: 'customer' };
const USER_A = 'U' + 'a'.repeat(32);
const USER_B = 'U' + 'b'.repeat(32);
const TOKENS = { 'token-a': USER_A, 'token-b': USER_B };

let seq = 0;
const rid = () => 'karte-req-' + String(++seq).padStart(6, '0');

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-karte-'));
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

async function startServer({ karte = true, nowIso = '2026-12-01T00:00:00.000Z', extraConfig = {} } = {}) {
  let currentNow = new Date(nowIso);
  const app = createApp({
    env: {
      CANCEL_SECRET: SECRET,
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      LINE_LOGIN_CHANNEL_ID: '1000000000',
      LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access',
      SALON_CONFIG: tmpConfig({ ...sample, features: { ...sample.features, karte }, ...extraConfig })
    },
    fetchImpl: fakeLineFetch(),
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
    call,
    setNow: iso => { currentNow = new Date(iso); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('per-visit treatment record: save to customers/<id>.visits[resId], overwrite, revision conflict, length limit, and cancelled forbidden', async t => {
  const s = await startServer({ nowIso: '2026-12-01T00:00:00.000Z' });
  t.after(s.close);

  const b1 = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name: '施術 花子', phone: '09011112222' } }
  });
  assert.equal(b1.status, 200);
  const cid = b1.body.reservation.customerId;
  const r1Id = b1.body.reservation.id;

  const b2 = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '11:00', customer: { name: '施術 花子', phone: '09011112222' } }
  });
  const r2Id = b2.body.reservation.id;

  // Cancel b2
  const can = await s.call(`/api/admin/reservations/${r2Id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: b2.body.reservation.revision, reason: 'store' }
  });
  assert.equal(can.status, 200);

  const k0 = (await s.call(`/api/admin/customers/${cid}`, { headers: ADMIN_HDR })).body;

  // Save visit record for b1
  const v1 = await s.call(`/api/admin/customers/${cid}/visits/${r1Id}`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { treatment: 'ボブカット 2cm', recipe: 'アッシュ 8トーン 6% 1:1', memo: '分け目右寄り', expectedRevision: k0.revision }
  });
  assert.equal(v1.status, 200);
  assert.equal(v1.body.ok, true);
  assert.equal(v1.body.visit.treatment, 'ボブカット 2cm');
  assert.equal(v1.body.visit.recipe, 'アッシュ 8トーン 6% 1:1');
  assert.equal(v1.body.visit.memo, '分け目右寄り');
  assert.equal(v1.body.visit.staffId, 'admin');
  assert.ok(v1.body.visit.updatedAt);

  // Verify stored directly at customers/<id>.visits[<resId>]
  const rawDoc = (await s.store.get('customers/' + cid)).data;
  assert.equal(rawDoc.visits[r1Id].treatment, 'ボブカット 2cm');
  assert.equal(rawDoc.visits[r1Id].recipe, 'アッシュ 8トーン 6% 1:1');

  // Stale revision -> 409 revision_conflict
  const stale = await s.call(`/api/admin/customers/${cid}/visits/${r1Id}`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { treatment: '古い更新', recipe: '', memo: '', expectedRevision: k0.revision }
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'revision_conflict');

  // Overwrite with current revision succeeds
  const v2 = await s.call(`/api/admin/customers/${cid}/visits/${r1Id}`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { treatment: 'ボブカット 3cm（更新）', recipe: 'アッシュ 7トーン', memo: '次回パーマ検討', expectedRevision: v1.body.revision }
  });
  assert.equal(v2.status, 200);
  assert.equal(v2.body.visit.treatment, 'ボブカット 3cm（更新）');

  // > 2000 chars rejected (400)
  const tooLong = await s.call(`/api/admin/customers/${cid}/visits/${r1Id}`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { treatment: 'あ'.repeat(2001), recipe: '', memo: '', expectedRevision: v2.body.revision }
  });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.code, 'invalid_visit_record');

  // Cancelled reservation cannot receive visit record (409)
  const onCancelled = await s.call(`/api/admin/customers/${cid}/visits/${r2Id}`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { treatment: 'テスト', recipe: '', memo: '', expectedRevision: v2.body.revision }
  });
  assert.equal(onCancelled.status, 409);
  assert.equal(onCancelled.body.code, 'cannot_record_cancelled_visit');

  // Append-only customer notes still work alongside visit records
  const noteOut = await s.call(`/api/admin/customers/${cid}/notes`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), text: 'コーヒーがお好き' }
  });
  assert.equal(noteOut.status, 200);
  const kFinal = (await s.call(`/api/admin/customers/${cid}`, { headers: ADMIN_HDR })).body;
  assert.equal(kFinal.notes.length, 1);
  assert.equal(kFinal.history.find(h => h.id === r1Id).visitRecord.treatment, 'ボブカット 3cm（更新）');
  assert.equal(kFinal.history.find(h => h.id === r2Id).cancelReason, 'store');
});

test('visit stats (visitCount, firstVisitDate, lastVisitDate) ignore future/pending/cancelled/rejected and match across timezones; firstVisitBefore saves cleanly', async t => {
  const s = await startServer({
    nowIso: '2026-12-01T00:00:00.000Z',
    extraConfig: { booking: { ...sample.booking, approval: { enabled: true, autoConfirmMinutesBefore: 60 } } }
  });
  t.after(s.close);

  // Create 2 past confirmed visits (Dec 2 11:00, Dec 10 15:00 JST), 1 past cancelled (Dec 4), 1 future confirmed (Dec 12), 1 future pending (Dec 15)
  const bookStore = (date, time) => s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date, time, customer: { name: '来店 太郎', phone: '09022223333' } }
  });
  const rDec2 = await bookStore('2026-12-02', '11:00');
  const rDec4 = await bookStore('2026-12-04', '11:00');
  const rDec10 = await bookStore('2026-12-10', '15:00');
  const rDec12 = await bookStore('2026-12-12', '11:00');
  const cid = rDec2.body.reservation.customerId;

  // Cancel Dec 4
  await s.call(`/api/admin/reservations/${rDec4.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: rDec4.body.reservation.revision, reason: 'customer_request' }
  });

  // Pending customer booking on Dec 15 (approval enabled)
  await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-15', time: '11:00', customer: { name: '来店 太郎', phone: '09022223333' } }
  });

  // Verify raw customer doc does NOT persist visitCount/firstVisitDate/lastVisitDate
  const storedBefore = (await s.store.get('customers/' + cid)).data;
  assert.equal(storedBefore.visitCount, undefined);
  assert.equal(storedBefore.firstVisitDate, undefined);
  assert.equal(storedBefore.lastVisitDate, undefined);

  // Move clock to 2026-12-10T06:00:00.000Z (= 2026-12-10 15:00 JST, exact start time of Dec 10 -> not yet passed!)
  s.setNow('2026-12-10T06:00:00.000Z');
  const atStart = (await s.call(`/api/admin/customers/${cid}`, { headers: ADMIN_HDR })).body;
  assert.equal(atStart.visitCount, 1);
  assert.equal(atStart.firstVisitDate, '2026-12-02');
  assert.equal(atStart.lastVisitDate, '2026-12-02');
  assert.deepEqual(atStart.upcoming.map(u => u.date), ['2026-12-10', '2026-12-12', '2026-12-15']);

  // Move clock 1 minute later: 2026-12-10T06:01:00.000Z (= 2026-12-10 15:01 JST -> Dec 10 has passed!)
  s.setNow('2026-12-10T06:01:00.000Z');
  const afterStart = (await s.call(`/api/admin/customers/${cid}`, { headers: ADMIN_HDR })).body;
  assert.equal(afterStart.visitCount, 2);
  assert.equal(afterStart.firstVisitDate, '2026-12-02');
  assert.equal(afterStart.lastVisitDate, '2026-12-10');
  assert.deepEqual(afterStart.upcoming.map(u => u.date), ['2026-12-12', '2026-12-15']);
  assert.deepEqual(afterStart.past.map(p => [p.date, p.status]), [
    ['2026-12-10', 'confirmed'],
    ['2026-12-04', 'cancelled'],
    ['2026-12-02', 'confirmed']
  ]);

  // Set firstVisitBefore marker ("2024-05")
  const prof = await s.call(`/api/admin/customers/${cid}/profile`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { firstVisitBefore: '2024-05', expectedRevision: afterStart.revision }
  });
  assert.equal(prof.status, 200);
  assert.equal(prof.body.firstVisitBefore, '2024-05');
  const reloaded = (await s.call(`/api/admin/customers/${cid}`, { headers: ADMIN_HDR })).body;
  assert.equal(reloaded.firstVisitBefore, '2024-05');
});

test('mergeCustomers: merges reservations, visit records, notes, profileNote, lineUserId, email; hides source; blocks different LINE users; resumes cleanly after mid-batch crash', async t => {
  const s = await startServer({ nowIso: '2026-12-01T00:00:00.000Z' });
  t.after(s.close);

  // Target (keep): WEB booking with email & profileNote & note
  const tBook = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name: '統合 花子', phone: '09033330001', email: 'keep@example.invalid' } }
  });
  const targetId = tBook.body.reservation.customerId;
  let tk = (await s.call(`/api/admin/customers/${targetId}`, { headers: ADMIN_HDR })).body;
  await s.call(`/api/admin/customers/${targetId}/profile`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { profileNote: 'ジアミンアレルギー', expectedRevision: tk.revision }
  });
  await s.call(`/api/admin/customers/${targetId}/notes`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), text: '残す側のメモ' }
  });

  // Source (remove): LINE booking (USER_A) with different phone, visit record, profileNote, note
  const sBook = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '11:00', customer: { name: '旧姓 花子', phone: '09033330002' }, lineIdToken: 'token-a' }
  });
  assert.equal(sBook.status, 200);
  const sResId = sBook.body.reservation.id;
  const sResRaw = (await s.store.get('reservations/' + sResId)).data;
  const sourceId = sResRaw.customerId;
  assert.notEqual(sourceId, targetId);

  let sk = (await s.call(`/api/admin/customers/${sourceId}`, { headers: ADMIN_HDR })).body;
  const sp = await s.call(`/api/admin/customers/${sourceId}/profile`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { profileNote: '温かいお茶希望', expectedRevision: sk.revision }
  });
  await s.call(`/api/admin/customers/${sourceId}/visits/${sResId}`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { treatment: '前髪カット', recipe: 'トリートメントA', memo: '良さそう', expectedRevision: sp.body.revision }
  });
  await s.call(`/api/admin/customers/${sourceId}/notes`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), text: '消す側のメモ' }
  });

  // Another LINE user (USER_B) -> cannot merge into target once target has USER_A, or with source (USER_A)
  const bBook = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-04', time: '11:00', customer: { name: '別人 次郎', phone: '09033330003' }, lineIdToken: 'token-b' }
  });
  const otherLineId = (await s.store.get('reservations/' + bBook.body.reservation.id)).data.customerId;
  const diffLine = await s.call(`/api/admin/customers/${sourceId}/merge`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { sourceId: otherLineId }
  });
  assert.equal(diffLine.status, 409);
  assert.equal(diffLine.body.code, 'different_line_users');

  // Perform merge: targetId <- sourceId
  const merged = await s.call(`/api/admin/customers/${targetId}/merge`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { sourceId }
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.body.ok, true);
  assert.equal(merged.body.rewrittenReservations, 1);

  // Target has everything merged
  const afterTarget = (await s.call(`/api/admin/customers/${targetId}`, { headers: ADMIN_HDR })).body;
  assert.equal(afterTarget.line, true);
  assert.equal(afterTarget.email, 'keep@example.invalid');
  assert.match(afterTarget.profileNote, /ジアミンアレルギー/);
  assert.match(afterTarget.profileNote, /温かいお茶希望/);
  assert.equal(afterTarget.notes.length, 2);
  assert.equal(afterTarget.history.length, 2);
  assert.equal(afterTarget.history.find(h => h.id === sResId).visitRecord.treatment, '前髪カット');

  // Source reservation's customerId is rewritten to targetId
  assert.equal((await s.store.get('reservations/' + sResId)).data.customerId, targetId);

  // Source doc keeps mergedInto and is excluded from search and getCustomer
  const srcStored = (await s.store.get('customers/' + sourceId)).data;
  assert.equal(srcStored.mergedInto, targetId);
  assert.equal(srcStored.mergeState.status, 'completed');
  const searchAll = (await s.call('/api/admin/customers?q=', { headers: ADMIN_HDR })).body;
  assert.equal(searchAll.some(c => c.id === sourceId), false);
  assert.equal((await s.call(`/api/admin/customers/${sourceId}`, { headers: ADMIN_HDR })).status, 404);

  // --- Crash mid-batch and resume test (unit level with custom store hook) ---
  let failOnCommit = false;
  let commitCount = 0;
  const store = createMemoryStore({
    hooks: {
      beforeCommit: async () => {
        commitCount++;
        if (failOnCommit && commitCount === 2) {
          throw new Error('simulated_crash_after_batch_1');
        }
      }
    }
  });
  const svc = createBookingService({
    config: { ...sample, features: { ...sample.features, karte: true } },
    store,
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    cancelSecret: SECRET
  });

  const keep = await svc.createCustomer({ name: '継続 太郎', phone: '09044440001' }, STAFF);
  await svc.setCustomerProfileNote({ customerId: keep.customer.id, profileNote: '残すメモ', expectedRevision: 1 }, STAFF);
  await svc.addCustomerNote({ requestId: rid(), customerId: keep.customer.id, text: '残すノート1' }, STAFF);

  const srcIds = [];
  const openDates = ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-08'];
  for (const date of openDates) {
    const r = await svc.create({
      requestId: rid(), menuIds: ['cut'], date, time: '11:00',
      customer: { name: '分割 太郎', phone: '09044440002' }
    }, STAFF);
    assert.equal(r.ok, true);
    srcIds.push(r.reservation.id);
  }
  const srcCustId = (await store.get('reservations/' + srcIds[0])).data.customerId;
  const srcCur = await svc.getCustomer(srcCustId, STAFF);
  await svc.setCustomerProfileNote({ customerId: srcCustId, profileNote: '消すメモ', expectedRevision: srcCur.revision }, STAFF);
  await svc.addCustomerNote({ requestId: rid(), customerId: srcCustId, text: '消すノート1' }, STAFF);

  // Trigger simulated crash on the 2nd commit of merge (Phase 1 commits, Batch 1 fails or Batch 1 commits and Batch 2 fails)
  commitCount = 0;
  failOnCommit = true;
  await assert.rejects(
    svc.mergeCustomers({ targetId: keep.customer.id, sourceId: srcCustId, batchSize: 2 }, STAFF),
    /simulated_crash_after_batch_1/
  );

  // After crash: Phase 1 committed -> source has mergeState in_progress
  const midSrc = (await store.get('customers/' + srcCustId)).data;
  assert.equal(midSrc.mergedInto, keep.customer.id);
  assert.equal(midSrc.mergeState.status, 'in_progress');
  assert.ok(midSrc.mergeState.pendingReservationIds.length > 0);

  // Resume merge without failure
  failOnCommit = false;
  const resumed = await svc.mergeCustomers({ targetId: keep.customer.id, sourceId: srcCustId, batchSize: 2 }, STAFF);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.resumed, true);

  // Verify ALL 5 reservations point to keep, and notes/profileNote were NOT duplicated!
  for (const id of srcIds) {
    assert.equal((await store.get('reservations/' + id)).data.customerId, keep.customer.id);
  }
  const doneSrc = (await store.get('customers/' + srcCustId)).data;
  assert.equal(doneSrc.mergeState.status, 'completed');
  assert.deepEqual(doneSrc.mergeState.pendingReservationIds, []);

  const doneKeep = await svc.getCustomer(keep.customer.id, STAFF);
  assert.equal(doneKeep.profileNote, '残すメモ\n\n消すメモ');
  assert.equal(doneKeep.notes.length, 2);
  assert.equal(doneKeep.history.length, 5);

  // Calling merge a 3rd time is a harmless no-op
  const third = await svc.mergeCustomers({ targetId: keep.customer.id, sourceId: srcCustId }, STAFF);
  assert.equal(third.ok, true);
  assert.equal(third.alreadyCompleted, true);
  assert.equal((await svc.getCustomer(keep.customer.id, STAFF)).notes.length, 2);

  // Future booking with the old merged phone+name lands on the surviving karte
  const later = await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '11:00',
    customer: { name: '分割 太郎', phone: '09044440002' }
  }, STAFF);
  assert.equal(later.reservation.customerId, keep.customer.id);
});

test('createCustomer duplicate check, booking from karte, and deleteCustomer (blocks upcoming, anonymizes past & removes lineLinks)', async t => {
  const s = await startServer({ nowIso: '2026-12-01T00:00:00.000Z' });
  t.after(s.close);

  // Create customer directly
  const created = await s.call('/api/admin/customers', {
    method: 'POST', headers: ADMIN_HDR,
    body: { name: '新規 美咲', phone: '090-5555-6666', email: 'misaki@example.invalid' }
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  const newCid = created.body.customer.id;

  // Duplicate name + phone (different spacing/hyphens) -> 409 customer_already_exists with existingCustomer
  const dup = await s.call('/api/admin/customers', {
    method: 'POST', headers: ADMIN_HDR,
    body: { name: '新規美咲', phone: '09055556666' }
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, 'customer_already_exists');
  assert.equal(dup.body.existingCustomer.id, newCid);

  // Create LINE customer with 1 past visit and 1 upcoming booking
  const pastRes = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name: '削除 テスト', phone: '09077778888', email: 'del@example.invalid' }, lineIdToken: 'token-a' }
  });
  const pastResId = pastRes.body.reservation.id;
  const delCid = (await s.store.get('reservations/' + pastResId)).data.customerId;
  assert.ok((await s.store.list('lineLinks/')).length === 1);

  // Add upcoming booking linked from karte
  const upRes = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '11:00', customerId: delCid, customer: { name: '削除 テスト', phone: '09077778888' } }
  });
  assert.equal(upRes.status, 200);
  assert.equal(upRes.body.reservation.customerId, delCid);

  // Advance clock to Dec 5 so Dec 2 is past and Dec 10 is upcoming
  s.setNow('2026-12-05T00:00:00.000Z');

  // Wrong confirmation name -> 409 confirm_name_mismatch
  const wrongName = await s.call(`/api/admin/customers/${delCid}/delete`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { confirmName: '違う名前' }
  });
  assert.equal(wrongName.status, 409);
  assert.equal(wrongName.body.code, 'confirm_name_mismatch');

  // Upcoming booking exists -> 409 has_upcoming_reservations
  const blocked = await s.call(`/api/admin/customers/${delCid}/delete`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { confirmName: '削除 テスト' }
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'has_upcoming_reservations');
  assert.equal((await s.store.get('customers/' + delCid)).exists, true);
  assert.equal((await s.store.list('lineLinks/')).length, 1);

  // Cancel upcoming booking, then delete succeeds
  await s.call(`/api/admin/reservations/${upRes.body.reservation.id}/cancel`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), expectedRevision: upRes.body.reservation.revision, reason: 'customer_request' }
  });

  const delOk = await s.call(`/api/admin/customers/${delCid}/delete`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { confirmName: '削除 テスト' }
  });
  assert.equal(delOk.status, 200);
  assert.equal(delOk.body.ok, true);
  assert.equal(delOk.body.deletedLineLink, true);
  assert.equal(delOk.body.anonymizedReservations, 2);

  // Karte and lineLinks are gone
  assert.equal((await s.store.get('customers/' + delCid)).exists, false);
  assert.equal((await s.store.list('lineLinks/')).length, 0);

  // Past reservation keeps date, menu, and pricing as sales record, but ALL customer PII is gone
  const pastStored = (await s.store.get('reservations/' + pastResId)).data;
  assert.equal(pastStored.start.date, '2026-12-02');
  assert.equal(pastStored.pricing.total.minYen, 4000);
  assert.deepEqual(pastStored.customer, { name: '削除済みのお客様', deleted: true });
  assert.equal(pastStored.customerId, undefined);
  assert.doesNotMatch(JSON.stringify(pastStored), /削除 テスト|09077778888|del@example|Uaaaaa/);
});

test('pagination (20 per page), features.karte:false returns 404 on every karte endpoint, and admin.html meets UI/safety rules', async t => {
  // Pagination test with 25 customers
  const s = await startServer({ karte: true, nowIso: '2026-12-01T00:00:00.000Z' });
  t.after(s.close);
  for (let i = 1; i <= 25; i++) {
    s.setNow(new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString());
    const out = await s.call('/api/admin/customers', {
      method: 'POST', headers: ADMIN_HDR,
      body: { name: `顧客${String(i).padStart(2, '0')}`, phone: `0901000${String(i).padStart(4, '0')}` }
    });
    assert.equal(out.status, 200);
  }
  const page1 = (await s.call('/api/admin/customers?q=&limit=20&offset=0', { headers: ADMIN_HDR })).body;
  const page2 = (await s.call('/api/admin/customers?q=&limit=20&offset=20', { headers: ADMIN_HDR })).body;
  assert.equal(page1.length, 20);
  assert.equal(page2.length, 5);
  assert.equal(page1[0].name, '顧客25');
  assert.equal(page2[4].name, '顧客01');

  // features.karte: false -> ALL karte endpoints return 404
  const off = await startServer({ karte: false });
  t.after(off.close);
  const endpoints = [
    ['GET', '/api/admin/customers?q='],
    ['POST', '/api/admin/customers', { name: 'A', phone: '09011112222' }],
    ['GET', '/api/admin/customers/c123'],
    ['POST', '/api/admin/customers/c123/notes', { requestId: rid(), text: 'hi' }],
    ['POST', '/api/admin/customers/c123/profile', { profileNote: 'hi', expectedRevision: 1 }],
    ['POST', '/api/admin/customers/c123/visits/r123', { treatment: 'cut', expectedRevision: 1 }],
    ['POST', '/api/admin/customers/c123/dismiss-suggestion', { candidateId: 'c456', expectedRevision: 1 }],
    ['POST', '/api/admin/customers/c123/merge', { sourceId: 'c456' }],
    ['POST', '/api/admin/customers/c123/delete', { confirmName: 'A' }]
  ];
  for (const [method, url, body] of endpoints) {
    const res = await off.call(url, { method, headers: ADMIN_HDR, body });
    assert.equal(res.status, 404, `expected 404 when karte=false for ${method} ${url}`);
    assert.equal(res.body.code, 'karte_disabled');
  }

  // Static safety & layout order checks on admin.html
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/admin.html'), 'utf8');
  assert.doesNotMatch(html, /\binnerHTML\b/);
  assert.doesNotMatch(html, /\b(window\.)?(confirm|alert)\s*\(/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.match(html, /新しいお客様を登録/);
  assert.match(html, /この方の予約を追加/);
  assert.match(html, /別のカルテと統合/);
  assert.match(html, /統合する（元に戻せません）/);
  assert.match(html, /同じお名前・電話番号のカルテがあります/);
  assert.match(html, /このカルテと統合する/);
  assert.match(html, /別の人なので無視/);
  assert.match(html, /統合候補あり/);
  assert.match(html, /このお客様のデータを削除/);
  assert.match(html, /施術記録を書く/);
  assert.match(html, /もっと見る/);
  assert.match(html, /以前のメモ（読むだけ）/);

  // Notepad input/button/heading must be removed from admin.html (read-only legacy notes only)
  assert.doesNotMatch(html, /\bk-note-add\b/);
  assert.doesNotMatch(html, /id="k-note"/);
  assert.doesNotMatch(html, /メモを追加/);
  assert.doesNotMatch(html, /新しいメモ/);
  assert.doesNotMatch(html, /メモ帳/);
  assert.doesNotMatch(html, /メモはまだありません/);

  // Detail section order: 基本情報 (k-stats) -> 基本メモ (k-profile) -> 今後の予約 (k-upcoming) -> 過去の来店 (k-past) -> 以前のメモ（読むだけ）(k-notes-wrap / k-notes) -> 削除 (k-delete)
  const idxStats = html.indexOf('id="k-stats"');
  const idxProfile = html.indexOf('id="k-profile"');
  const idxUpcoming = html.indexOf('id="k-upcoming"');
  const idxPast = html.indexOf('id="k-past"');
  const idxNotesWrap = html.indexOf('id="k-notes-wrap"');
  const idxNotes = html.indexOf('id="k-notes"');
  const idxDelete = html.indexOf('id="k-delete"');
  assert.ok(
    idxStats > 0 &&
    idxStats < idxProfile &&
    idxProfile < idxUpcoming &&
    idxUpcoming < idxPast &&
    idxPast < idxNotesWrap &&
    idxNotesWrap < idxNotes &&
    idxNotes < idxDelete
  );

  // Script parses cleanly
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new vm.Script(m[1]));
});

test('karte security (Fix D): LINE/WEB never hijack existing karte LINE or email; mergeSuggestion created, merged, or dismissed', async t => {
  const s = await startServer({ nowIso: '2026-12-01T00:00:00.000Z' });
  t.after(s.close);

  // 1. Existing unlinked karte (山田 太郎 / 090-1234-5678, with email)
  const web1 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '11:00',
      customer: { name: '山田 太郎', phone: '090-1234-5678', email: 'real@example.invalid' }
    }
  });
  assert.equal(web1.status, 200);
  const webCustId = (await s.store.get('reservations/' + web1.body.reservation.id)).data.customerId;

  // 2. Another user books via LINE with the same name & phone -> does NOT attach LINE to webCustId!
  const line1 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '11:00',
      customer: { name: '山田 太郎', phone: '09012345678' },
      lineIdToken: 'token-a'
    }
  });
  assert.equal(line1.status, 200);
  const line1Res = (await s.store.get('reservations/' + line1.body.reservation.id)).data;
  const lineCustId = line1Res.customerId;
  assert.notEqual(lineCustId, webCustId, 'LINE booking creates its own karte');
  assert.equal((await s.store.get('customers/' + webCustId)).data.lineUserId, null, 'existing karte lineUserId remains null');
  assert.equal((await s.store.get('customers/' + webCustId)).data.mergeSuggestion, undefined, 'existing karte is untouched');

  const lineCustRaw = (await s.store.get('customers/' + lineCustId)).data;
  assert.equal(lineCustRaw.lineUserId, USER_A);
  assert.deepEqual(lineCustRaw.mergeSuggestion.candidateIds, [webCustId]);
  assert.equal(lineCustRaw.mergeSuggestion.reason, 'same_name_phone');
  assert.ok(lineCustRaw.mergeSuggestion.at);

  // Search list marks hasMergeSuggestion on the new karte
  const list1 = (await s.call('/api/admin/customers?q=山田', { headers: ADMIN_HDR })).body;
  assert.equal(list1.find(c => c.id === lineCustId).hasMergeSuggestion, true);
  assert.equal(list1.find(c => c.id === webCustId).hasMergeSuggestion, false);

  // 3. Same LINE user books a 2nd time -> lands on lineCustId and keeps mergeSuggestion
  const line2 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-04', time: '11:00',
      customer: {},
      lineIdToken: 'token-a'
    }
  });
  assert.equal(line2.status, 200);
  assert.equal((await s.store.get('reservations/' + line2.body.reservation.id)).data.customerId, lineCustId);
  const lineDetail2 = (await s.call(`/api/admin/customers/${lineCustId}`, { headers: ADMIN_HDR })).body;
  assert.deepEqual(lineDetail2.mergeSuggestion.candidateIds, [webCustId]);
  assert.equal(lineDetail2.mergeSuggestion.candidates[0].name, '山田 太郎');
  assert.equal(lineDetail2.mergeSuggestion.candidates[0].line, false);

  // 4. WEB booking with same name+phone and DIFFERENT email -> merges into unlinked webCustId, does NOT overwrite email on karte, keeps booking email
  const web2 = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-05', time: '11:00',
      customer: { name: '山田 太郎', phone: '090-1234-5678', email: 'other@example.invalid' }
    }
  });
  assert.equal(web2.status, 200);
  const web2Res = (await s.store.get('reservations/' + web2.body.reservation.id)).data;
  assert.equal(web2Res.customerId, webCustId);
  assert.equal(web2Res.customer.email, 'other@example.invalid', 'reservation keeps the entered email');
  assert.equal((await s.store.get('customers/' + webCustId)).data.email, 'real@example.invalid', 'existing karte email is NOT overwritten');

  // 4b. Unlinked karte without email gets email filled on customer WEB booking
  const noMailStore = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time: '13:00', customer: { name: 'メール無し', phone: '09099990001' } }
  });
  const noMailCustId = noMailStore.body.reservation.customerId;
  assert.equal((await s.store.get('customers/' + noMailCustId)).data.email, null);
  await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-03', time: '13:00', customer: { name: 'メール無し', phone: '09099990001', email: 'first@example.invalid' } }
  });
  assert.equal((await s.store.get('customers/' + noMailCustId)).data.email, 'first@example.invalid', 'empty karte email is populated');

  // 5. Owner merges suggestion: keep older (webCustId) <- remove newer (lineCustId) -> 1 karte with LINE & visits & no suggestion
  const merged = await s.call(`/api/admin/customers/${webCustId}/merge`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { sourceId: lineCustId }
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.body.ok, true);
  const mergedDetail = (await s.call(`/api/admin/customers/${webCustId}`, { headers: ADMIN_HDR })).body;
  assert.equal(mergedDetail.line, true);
  assert.equal(mergedDetail.history.length, 4);
  assert.equal(mergedDetail.mergeSuggestion, null);

  // 6. WEB booking matching a LINE-linked karte (both tel:-keyed merged karte AND line:-keyed karte) -> does NOT merge, creates new karte + mergeSuggestion
  const webAfterLine = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-08', time: '11:00',
      customer: { name: '山田 太郎', phone: '090-1234-5678', email: 'stranger@example.invalid' }
    }
  });
  assert.equal(webAfterLine.status, 200);
  const sepWebCustId = (await s.store.get('reservations/' + webAfterLine.body.reservation.id)).data.customerId;
  assert.notEqual(sepWebCustId, webCustId, 'WEB booking must not merge into LINE-linked karte');
  assert.equal((await s.store.get('customers/' + webCustId)).data.email, 'real@example.invalid');
  const sepDetail = (await s.call(`/api/admin/customers/${sepWebCustId}`, { headers: ADMIN_HDR })).body;
  assert.deepEqual(sepDetail.mergeSuggestion.candidateIds, [webCustId]);

  // Also test LINE-first karte -> WEB booking creates new karte + suggestion
  const lineFirst = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-08', time: '13:00', customer: { name: 'ライン先行', phone: '09088887777' }, lineIdToken: 'token-b' }
  });
  const lineFirstCid = (await s.store.get('reservations/' + lineFirst.body.reservation.id)).data.customerId;
  const webSecond = await s.call('/api/reservations', {
    method: 'POST',
    body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time: '13:00', customer: { name: 'ライン先行', phone: '09088887777', email: 'w2@example.invalid' } }
  });
  const webSecondCid = (await s.store.get('reservations/' + webSecond.body.reservation.id)).data.customerId;
  assert.notEqual(webSecondCid, lineFirstCid);
  assert.deepEqual((await s.call(`/api/admin/customers/${webSecondCid}`, { headers: ADMIN_HDR })).body.mergeSuggestion.candidateIds, [lineFirstCid]);

  // 7. Dismiss suggestion API: requires auth (401), enforces expectedRevision (409), removes suggestion when empty
  const noAuth = await s.call(`/api/admin/customers/${sepWebCustId}/dismiss-suggestion`, {
    method: 'POST',
    body: { candidateId: webCustId, expectedRevision: sepDetail.revision }
  });
  assert.equal(noAuth.status, 401);

  const staleRev = await s.call(`/api/admin/customers/${sepWebCustId}/dismiss-suggestion`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { candidateId: webCustId, expectedRevision: 999 }
  });
  assert.equal(staleRev.status, 409);
  assert.equal(staleRev.body.code, 'revision_conflict');

  const dismissed = await s.call(`/api/admin/customers/${sepWebCustId}/dismiss-suggestion`, {
    method: 'POST', headers: ADMIN_HDR,
    body: { candidateId: webCustId, expectedRevision: sepDetail.revision }
  });
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.body.ok, true);
  assert.equal(dismissed.body.mergeSuggestion, null);
  assert.equal((await s.store.get('customers/' + sepWebCustId)).data.mergeSuggestion, undefined, 'mergeSuggestion deleted when empty');
  assert.equal((await s.call(`/api/admin/customers/${sepWebCustId}`, { headers: ADMIN_HDR })).body.hasMergeSuggestion, false);

  // 8. Store booking with customerId still goes into the specified karte and can overwrite email
  const storeToSpec = await s.call('/api/admin/reservations', {
    method: 'POST', headers: ADMIN_HDR,
    body: {
      requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time: '11:00',
      customerId: webCustId,
      customer: { name: '山田 太郎', phone: '090-1234-5678', email: 'store-updated@example.invalid' }
    }
  });
  assert.equal(storeToSpec.status, 200);
  assert.equal(storeToSpec.body.reservation.customerId, webCustId);
  assert.equal((await s.store.get('customers/' + webCustId)).data.email, 'store-updated@example.invalid');
});
