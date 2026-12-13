'use strict';
// Daily booking limits per phone, per email, and salon-wide total (anti-abuse),
// hashed keys in limits/<date>, HTTP 429, and AI reception fixed reply.
// Over a limit a customer booking is held for the owner's approval (status 'pending', limitHold);
// only at twice the limit is it refused with daily_limit_reached.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeConfig, createBookingService, createMemoryStore } = require('../src/index.cjs');
const { createReception, BOOKING_LIMIT_REPLY } = require('../src/ai/reception.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const CUSTOMER = { kind: 'customer' };
const STAFF = { kind: 'store', staffId: 'owner' };
const rid = () => 'lim-' + crypto.randomBytes(8).toString('hex');

function makeService({ dailyLimits, nowRef = { iso: '2026-12-01T00:00:00Z' } } = {}) {
  const store = createMemoryStore();
  const cfg = {
    ...sample,
    booking: { ...sample.booking, ...(dailyLimits !== undefined ? { dailyLimits } : {}) }
  };
  const svc = createBookingService({
    config: cfg,
    store,
    cancelSecret: 's'.repeat(40),
    now: () => new Date(nowRef.iso)
  });
  return { svc, store, nowRef };
}

test('config: booking.dailyLimits defaults, 0 = unlimited, and Japanese errors for invalid values', () => {
  const def = normalizeConfig({ ...sample, booking: { ...sample.booking, dailyLimits: undefined } });
  assert.deepEqual(def.booking.dailyLimits, { perPhone: 3, perEmail: 3, total: 30 });

  const zero = normalizeConfig({ ...sample, booking: { ...sample.booking, dailyLimits: { perPhone: 0, perEmail: 0, total: 0 } } });
  assert.deepEqual(zero.booking.dailyLimits, { perPhone: 0, perEmail: 0, total: 0 });

  assert.throws(() => normalizeConfig({ ...sample, booking: { ...sample.booking, dailyLimits: { perPhone: -1 } } }), /booking\.dailyLimits\.perPhone は0以上の整数/);
  assert.throws(() => normalizeConfig({ ...sample, booking: { ...sample.booking, dailyLimits: { perPhone: '3' } } }), /booking\.dailyLimits\.perPhone は0以上の整数/);
  assert.throws(() => normalizeConfig({ ...sample, booking: { ...sample.booking, dailyLimits: { perEmail: 1.5 } } }), /booking\.dailyLimits\.perEmail は0以上の整数/);
  assert.throws(() => normalizeConfig({ ...sample, booking: { ...sample.booking, dailyLimits: { total: -5 } } }), /booking\.dailyLimits\.total は0以上の整数/);
  assert.throws(() => normalizeConfig({ ...sample, booking: { ...sample.booking, dailyLimits: { perIp: 3 } } }), /booking\.dailyLimits\.perIp は使えません/);
  assert.throws(() => normalizeConfig({ ...sample, booking: { ...sample.booking, dailyLimits: 3 } }), /booking\.dailyLimits は/);
});

test('perPhone limit: 3 confirmed (hyphen/name normalized), 4th-6th held, 7th blocked; cancel does not refund; limits doc has no raw PII', async () => {
  const { svc, store } = makeService();
  const times = ['10:30', '12:00', '13:30', '15:00'];
  const variants = [
    { name: '山田 一郎', phone: '090-1234-5678' },
    { name: '佐藤 次郎', phone: '09012345678' },
    { name: '鈴木 三郎', phone: '０９０-１２３４-５６７８' }
  ];
  const created = [];
  for (let i = 0; i < 3; i++) {
    const out = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time: times[i], customer: variants[i] }, CUSTOMER);
    assert.equal(out.ok, true);
    created.push(out);
  }

  for (const c of created) assert.equal(c.reservation.status, 'confirmed');

  // 4th to 6th with same phone -> held for the owner's approval, not refused
  const heldTimes = [['2026-12-09', times[3]], ['2026-12-10', '10:30'], ['2026-12-10', '12:00']];
  for (const [date, time] of heldTimes) {
    const out = await svc.create({ requestId: rid(), menuIds: ['cut'], date, time, customer: { name: '別人', phone: '090 1234 5678' } }, CUSTOMER);
    assert.equal(out.ok, true);
    assert.equal(out.reservation.status, 'pending');
    assert.equal(out.reservation.approvalDeadline, null, 'held bookings never confirm by themselves');
    assert.equal('limitHold' in out.reservation, false, 'the customer is not told which limit');
    assert.equal(store.dump()['reservations/' + out.reservation.id].limitHold, 'phone');
  }

  // 7th (twice the limit) -> daily_limit_reached (limit: 'phone')
  const seventh = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '13:30', customer: { name: '別人', phone: '090 1234 5678' } }, CUSTOMER);
  assert.deepEqual(seventh, { ok: false, code: 'daily_limit_reached', limit: 'phone' });

  // Cancelling one booking does NOT restore the daily count
  const cancelled = await svc.cancel({ requestId: rid(), reservationId: created[0].reservation.id, cancelToken: created[0].cancelToken }, CUSTOMER);
  assert.equal(cancelled.ok, true);
  const afterCancel = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time: times[0], customer: { name: '山田 一郎', phone: '09012345678' } }, CUSTOMER);
  assert.deepEqual(afterCancel, { ok: false, code: 'daily_limit_reached', limit: 'phone' });

  // limits document contains hashed keys only — no raw phone number
  const dump = JSON.stringify(store.dump()['limits/2026-12-01']);
  assert.ok(dump, 'limits/2026-12-01 exists');
  assert.doesNotMatch(dump, /09012345678|090-1234-5678/);
});

test('perEmail limit: 3 confirmed (case-insensitive / trimmed), 4th held, 7th blocked with limit: email; no raw email in limits doc', async () => {
  const { svc, store } = makeService();
  const emails = ['Alice@Example.Invalid', 'alice@example.invalid', '  ALICE@EXAMPLE.INVALID  '];
  const times = ['10:30', '12:00', '13:30', '15:00'];
  for (let i = 0; i < 3; i++) {
    const out = await svc.create({
      requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time: times[i],
      customer: { name: '客' + i, phone: `0901111000${i}`, email: emails[i] }
    }, CUSTOMER);
    assert.equal(out.ok, true);
  }
  const fourth = await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time: times[3],
    customer: { name: '客3', phone: '09011110009', email: 'alice@example.invalid' }
  }, CUSTOMER);
  assert.equal(fourth.ok, true);
  assert.equal(fourth.reservation.status, 'pending');
  assert.equal(store.dump()['reservations/' + fourth.reservation.id].limitHold, 'email');
  for (const time of ['10:30', '12:00']) {
    const out = await svc.create({
      requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time,
      customer: { name: '客' + time, phone: '0901111' + time.replace(':', ''), email: 'alice@example.invalid' }
    }, CUSTOMER);
    assert.equal(out.reservation.status, 'pending');
  }
  const seventh = await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '13:30',
    customer: { name: '客7', phone: '09011117777', email: 'alice@example.invalid' }
  }, CUSTOMER);
  assert.deepEqual(seventh, { ok: false, code: 'daily_limit_reached', limit: 'email' });

  const dump = JSON.stringify(store.dump()['limits/2026-12-01']);
  assert.doesNotMatch(dump.toLowerCase(), /alice@example\.invalid/);
});

test('total limit: 30 bookings confirmed, 31st to 60th held for approval, 61st blocked with limit: total', async () => {
  const { svc } = makeService();
  // Book across 6 open days (Dec 2,3,4,5,8,9 -> 5 bookings per day = 30 bookings, all created on Dec 1 JST)
  const dates = ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-08', '2026-12-09'];
  const times = ['10:30', '12:00', '13:30', '15:00', '16:30'];
  let n = 0;
  for (const date of dates) {
    for (const time of times) {
      const idx = String(++n).padStart(4, '0');
      const out = await svc.create({
        requestId: rid(), menuIds: ['cut'], date, time,
        customer: { name: '客' + idx, phone: '0902000' + idx, email: `u${idx}@example.invalid` }
      }, CUSTOMER);
      assert.equal(out.ok, true, `booking #${n} should succeed`);
    }
  }
  // 31st to 60th: a real customer is no longer turned away; the owner decides
  const moreDates = ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-15', '2026-12-16', '2026-12-17'];
  for (const date of moreDates) {
    for (const time of times) {
      const idx = String(++n).padStart(4, '0');
      const out = await svc.create({
        requestId: rid(), menuIds: ['cut'], date, time,
        customer: { name: '客' + idx, phone: '0902000' + idx, email: `u${idx}@example.invalid` }
      }, CUSTOMER);
      assert.equal(out.ok, true, `booking #${n} should be held`);
      assert.equal(out.reservation.status, 'pending', `booking #${n} waits for approval`);
    }
  }
  const over = await svc.create({
    requestId: rid(), menuIds: ['cut'], date: '2026-12-18', time: '10:30',
    customer: { name: '客61', phone: '09020009999', email: 'u9999@example.invalid' }
  }, CUSTOMER);
  assert.deepEqual(over, { ok: false, code: 'daily_limit_reached', limit: 'total' });
});

test('day rollover in salon timeZone resets limit; old limits docs do not interfere', async () => {
  // 2026-12-01 23:59 JST = 2026-12-01T14:59:00Z
  const { svc, store, nowRef } = makeService({ nowRef: { iso: '2026-12-01T14:59:00Z' } });
  for (const time of ['10:30', '12:00', '13:30']) {
    const out = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time, customer: { name: '山田', phone: '09033334444' } }, CUSTOMER);
    assert.equal(out.ok, true);
  }
  const held = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time: '15:00', customer: { name: '山田', phone: '09033334444' } }, CUSTOMER);
  assert.equal(held.reservation.status, 'pending');

  // Advance 2 minutes -> 2026-12-02 00:01 JST (2026-12-01T15:01:00Z): new day in Asia/Tokyo!
  nowRef.iso = '2026-12-01T15:01:00Z';
  for (const time of ['10:30', '12:00', '13:30']) {
    const out = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time, customer: { name: '山田', phone: '09033334444' } }, CUSTOMER);
    assert.equal(out.ok, true);
    assert.equal(out.reservation.status, 'confirmed', 'a new day starts from zero');
  }
  const held2 = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-10', time: '15:00', customer: { name: '山田', phone: '09033334444' } }, CUSTOMER);
  assert.equal(held2.reservation.status, 'pending');
  // Old limits/2026-12-01 is still stored without affecting 2026-12-02
  assert.ok(store.dump()['limits/2026-12-01']);
  assert.ok(store.dump()['limits/2026-12-02']);
});

test('replayed requestId does not count twice; store bookings are unlimited; limit 0 disables cap', async () => {
  const { svc } = makeService();
  const req1 = { requestId: 'same-req-000001', menuIds: ['cut'], date: '2026-12-09', time: '10:30', customer: { name: '山田', phone: '09044445555' } };
  assert.equal((await svc.create(req1, CUSTOMER)).ok, true);
  // Replay same requestId 5 times -> does NOT consume limit
  for (let i = 0; i < 5; i++) {
    const rep = await svc.create(req1, CUSTOMER);
    assert.equal(rep.ok, true);
    assert.equal(rep.replayed, true);
  }
  // 2nd and 3rd distinct bookings still succeed
  assert.equal((await svc.create({ ...req1, requestId: rid(), time: '12:00' }, CUSTOMER)).ok, true);
  assert.equal((await svc.create({ ...req1, requestId: rid(), time: '13:30' }, CUSTOMER)).ok, true);
  assert.equal((await svc.create({ ...req1, requestId: rid(), time: '15:00' }, CUSTOMER)).reservation.status, 'pending');

  // Store can create bookings with the same phone even after customer hit limit, and they are confirmed
  for (const time of ['16:30', '18:00']) {
    const st = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time, customer: { name: '山田', phone: '09044445555' } }, STAFF);
    assert.equal(st.ok, true);
    assert.equal(st.reservation.status, 'confirmed');
  }

  // Limit 0 = unlimited
  const { svc: unlimited } = makeService({ dailyLimits: { perPhone: 0, perEmail: 0, total: 0 } });
  for (const time of ['10:30', '12:00', '13:30', '15:00', '16:30']) {
    const out = await unlimited.create({
      requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time,
      customer: { name: '無制限', phone: '09055556666', email: 'same@example.invalid' }
    }, CUSTOMER);
    assert.equal(out.ok, true);
  }
});

test('HTTP POST /api/reservations returns 429 on daily_limit_reached without exposing which limit triggered', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-lim-'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ ...sample, booking: { ...sample.booking, dailyLimits: { perPhone: 2, perEmail: 2, total: 10 } } }));
  const app = createApp({
    env: { CANCEL_SECRET: 'c'.repeat(40), ADMIN_TOKEN: 'admin-token-0123456789', PUBLIC_URL: 'https://booking.example', SALON_CONFIG: cfgPath },
    now: () => new Date('2026-12-01T00:00:00Z'),
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => app.server.close(r)));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const post = body => fetch(base + '/api/reservations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(async res => ({ status: res.status, body: await res.json() }));

  const r1 = await post({ requestId: 'http-lim-00001', menuIds: ['cut'], date: '2026-12-09', time: '10:30', customer: { name: '山田', phone: '09066667777' } });
  const r2 = await post({ requestId: 'http-lim-00002', menuIds: ['cut'], date: '2026-12-09', time: '12:00', customer: { name: '山田', phone: '09066667777' } });
  const r3 = await post({ requestId: 'http-lim-00003', menuIds: ['cut'], date: '2026-12-09', time: '13:30', customer: { name: '山田', phone: '09066667777' } });
  const r4 = await post({ requestId: 'http-lim-00004', menuIds: ['cut'], date: '2026-12-09', time: '15:00', customer: { name: '山田', phone: '09066667777' } });
  const r5 = await post({ requestId: 'http-lim-00005', menuIds: ['cut'], date: '2026-12-09', time: '16:30', customer: { name: '山田', phone: '09066667777' } });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  // Over the limit: accepted as a request waiting for the owner; which limit triggered is not shown
  assert.equal(r3.status, 200);
  assert.equal(r3.body.reservation.status, 'pending');
  assert.doesNotMatch(JSON.stringify(r3.body), /limitHold/);
  assert.equal(r4.status, 200);
  assert.equal(r5.status, 429);
  assert.deepEqual(r5.body, { ok: false, code: 'daily_limit_reached' });
});

test('AI受付 returns the fixed Japanese limit message without letting the AI guess', async () => {
  const { svc, store } = makeService({ dailyLimits: { perPhone: 1, perEmail: 3, total: 30 } });
  const U = 'U' + 'b'.repeat(32);
  // Pre-book 2 reservations with the same phone (the 2nd is held) so the next AI booking hits daily_limit_reached
  const first = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time: '10:30', customer: { name: '佐藤', phone: '08011112222', lineUserId: U } }, CUSTOMER);
  assert.equal(first.ok, true);
  const second = await svc.create({ requestId: rid(), menuIds: ['cut'], date: '2026-12-09', time: '15:00', customer: { name: '佐藤', phone: '08011112222', lineUserId: U } }, CUSTOMER);
  assert.equal(second.reservation.status, 'pending');

  let proposalId = null;
  let calls = 0;
  const toolUse = (name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_' + crypto.randomBytes(3).toString('hex'), name, input }] });
  const say = text => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  const script = [
    toolUse('propose_booking', { menuIds: ['cut'], variants: null, date: '2026-12-09', time: '12:00', name: '佐藤', phone: '080-1111-2222', note: null }),
    req => { proposalId = JSON.parse(req.messages.at(-1).content[0].content).proposalId; return say('12/9（水）12:00 カット 4,000円\nこの内容で予約してよろしいですか？'); },
    () => toolUse('create_booking', { proposalId }),
    () => { throw new Error('AI must not be called again after daily_limit_reached'); }
  ];
  const client = {
    beta: {
      messages: {
        create: async req => {
          const step = script[calls++];
          return typeof step === 'function' ? step(req) : step;
        }
      }
    }
  };
  const ai = createReception({ service: svc, store, client, now: () => new Date('2026-12-01T00:00:00Z') });
  await ai.respond({ userId: U, text: '12/9 12時カット 佐藤 080-1111-2222' });
  const out = await ai.respond({ userId: U, text: 'はい、お願いします' });
  assert.equal(out.text, BOOKING_LIMIT_REPLY);
  assert.equal(out.text, '本日のご予約の受付上限に達しました。お手数ですがお店に直接ご連絡ください。');
  assert.equal(calls, 3, 'stopped immediately without an extra LLM turn');
});
