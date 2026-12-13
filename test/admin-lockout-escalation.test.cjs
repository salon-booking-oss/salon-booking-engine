'use strict';
// Passphrase login lockout grows with each lockout since the last successful login
// (15 min, 1 h, 6 h, then 24 h), and a successful login resets it to 15 minutes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryStore } = require('../src/index.cjs');
const { createAdminAuth, LOCKOUT_STEPS_MS, MAX_FAILED_ATTEMPTS } = require('../examples/line-booking/admin-auth.cjs');

const PASSWORD = 'sakura-salon-passphrase';
const MIN = 60 * 1000, HOUR = 60 * MIN;

function setup() {
  let nowMs = Date.parse('2026-12-08T00:00:00.000Z');
  const store = createMemoryStore();
  const auth = createAdminAuth({ env: { ADMIN_PASSWORD: PASSWORD }, store, publicUrl: 'https://booking.example', now: () => new Date(nowMs) });
  return {
    auth, store,
    advance: ms => { nowMs += ms; },
    login: password => auth.login({ password, userAgent: 'test' }),
    state: () => store.dump()['adminLogin/state']
  };
}

async function lockOnce(s) {
  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) assert.equal((await s.login('wrong-' + i)).status, 401);
  return Date.parse(s.state().lockedUntil);
}

test('lockout steps are 15 minutes, 1 hour, 6 hours and 24 hours', () => {
  assert.deepEqual(LOCKOUT_STEPS_MS, [15 * MIN, HOUR, 6 * HOUR, 24 * HOUR]);
});

test('each lockout lasts longer than the last, and stays at 24 hours after that', async () => {
  const s = setup();
  for (const [i, expected] of [15 * MIN, HOUR, 6 * HOUR, 24 * HOUR, 24 * HOUR].entries()) {
    const until = await lockOnce(s);
    const lockedAt = Date.parse(s.state().updatedAt);
    assert.equal(until - lockedAt, expected, `lockout #${i + 1}`);
    assert.equal(s.state().lockCount, i + 1);

    // One second before the end it is still locked, even with the right passphrase
    s.advance(expected - 1000);
    const locked = await s.login(PASSWORD);
    assert.equal(locked.status, 429);
    assert.equal(locked.code, 'login_locked');
    s.advance(1000);
  }
});

test('a successful login resets the lockout back to 15 minutes', async () => {
  const s = setup();
  await lockOnce(s);
  s.advance(15 * MIN);
  await lockOnce(s); // 2nd lockout: 1 hour
  s.advance(HOUR);

  const ok = await s.login(PASSWORD);
  assert.equal(ok.ok, true);
  assert.equal(s.state().lockCount, 0);
  assert.equal(s.state().failedCount, 0);

  const until = await lockOnce(s);
  assert.equal(until - Date.parse(s.state().updatedAt), 15 * MIN);
});

test('a lockout state saved before this change (no lockCount) starts at 15 minutes', async () => {
  const s = setup();
  await s.store.runTransaction(async tx => {
    tx.set('adminLogin/state', { failedCount: 4, lockedUntil: null, updatedAt: '2026-12-07T23:59:00.000Z' });
  });
  assert.equal((await s.login('wrong')).status, 401);
  assert.equal(Date.parse(s.state().lockedUntil) - Date.parse(s.state().updatedAt), 15 * MIN);
  assert.equal(s.state().lockCount, 1);
});
