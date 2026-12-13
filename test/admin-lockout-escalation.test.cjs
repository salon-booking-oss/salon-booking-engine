'use strict';
// Passphrase login lockout is counted per client IP: wrong guesses from one IP never lock out
// another. For each IP, every lockout since its last successful login lasts longer
// (15 min, 1 h, 6 h, then 24 h). The client IP is the last X-Forwarded-For entry (Cloud Run's).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMemoryStore } = require('../src/index.cjs');
const { createAdminAuth, clientIpOf, lockKeyOf, LOCKOUT_STEPS_MS, MAX_FAILED_ATTEMPTS } = require('../examples/line-booking/admin-auth.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const PASSWORD = 'sakura-salon-passphrase';
const MIN = 60 * 1000, HOUR = 60 * MIN;
const OWNER = '198.51.100.10', ATTACKER = '203.0.113.66';
const statePath = ip => 'adminLogin/ip-' + crypto.createHash('sha256').update(lockKeyOf(ip)).digest('hex');

function setup() {
  let nowMs = Date.parse('2026-12-08T00:00:00.000Z');
  const store = createMemoryStore();
  const auth = createAdminAuth({ env: { ADMIN_PASSWORD: PASSWORD }, store, publicUrl: 'https://booking.example', now: () => new Date(nowMs) });
  return {
    store,
    advance: ms => { nowMs += ms; },
    login: (password, ip) => auth.login({ password, userAgent: 'test', ip }),
    state: ip => store.dump()[statePath(ip)]
  };
}

async function lockOnce(s, ip) {
  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) assert.equal((await s.login('wrong-' + i, ip)).status, 401);
  const st = s.state(ip);
  return Date.parse(st.lockedUntil) - Date.parse(st.updatedAt);
}

test('client IP is the last X-Forwarded-For entry; the socket address when there is none', () => {
  assert.equal(clientIpOf({ headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.10' } }), '198.51.100.10');
  assert.equal(clientIpOf({ headers: { 'x-forwarded-for': ' 198.51.100.10 ' } }), '198.51.100.10');
  assert.equal(clientIpOf({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1');
});

test('lock key: IPv4 as is, IPv6 by its /64, unreadable values share one key', () => {
  assert.equal(lockKeyOf('198.51.100.10'), '198.51.100.10');
  assert.equal(lockKeyOf('::ffff:198.51.100.10'), '198.51.100.10');
  assert.equal(lockKeyOf('2001:db8:1:2:3:4:5:6'), lockKeyOf('2001:db8:1:2::9'));
  assert.notEqual(lockKeyOf('2001:db8:1:2::9'), lockKeyOf('2001:db8:1:3::9'));
  assert.equal(lockKeyOf('not-an-ip'), 'unknown');
});

test('lockout steps are 15 minutes, 1 hour, 6 hours and 24 hours', () => {
  assert.deepEqual(LOCKOUT_STEPS_MS, [15 * MIN, HOUR, 6 * HOUR, 24 * HOUR]);
});

test('wrong guesses from another IP never lock out the owner', async () => {
  const s = setup();
  assert.equal(await lockOnce(s, ATTACKER), 15 * MIN);
  assert.equal((await s.login(PASSWORD, ATTACKER)).status, 429, 'the attacker IP is locked');
  const owner = await s.login(PASSWORD, OWNER);
  assert.equal(owner.ok, true, 'the owner logs in from their own IP');
  // Many attacker IPs, many lockouts: the owner is still never locked
  for (let i = 0; i < 4; i++) await lockOnce(s, `203.0.113.${100 + i}`);
  assert.equal((await s.login(PASSWORD, OWNER)).ok, true);
});

test('each lockout of one IP lasts longer than the last, and stays at 24 hours after that', async () => {
  const s = setup();
  for (const [i, expected] of [15 * MIN, HOUR, 6 * HOUR, 24 * HOUR, 24 * HOUR].entries()) {
    assert.equal(await lockOnce(s, ATTACKER), expected, `lockout #${i + 1}`);
    assert.equal(s.state(ATTACKER).lockCount, i + 1);
    s.advance(expected - 1000);
    const locked = await s.login(PASSWORD, ATTACKER);
    assert.equal(locked.status, 429, 'still locked one second before the end, even with the right passphrase');
    assert.equal(locked.code, 'login_locked');
    s.advance(1000);
  }
});

test('a successful login resets that IP back to 15 minutes, and only that IP', async () => {
  const s = setup();
  await lockOnce(s, OWNER); s.advance(15 * MIN);
  await lockOnce(s, OWNER); s.advance(HOUR);
  await lockOnce(s, ATTACKER); s.advance(15 * MIN);
  await lockOnce(s, ATTACKER); s.advance(HOUR);

  assert.equal((await s.login(PASSWORD, OWNER)).ok, true);
  assert.equal(s.state(OWNER).lockCount, 0);
  assert.equal(s.state(ATTACKER).lockCount, 2, 'the other IP keeps its count');
  assert.equal(await lockOnce(s, OWNER), 15 * MIN);
  assert.equal(await lockOnce(s, ATTACKER), 6 * HOUR);
});

test('HTTP: a forged leading X-Forwarded-For entry neither escapes the lock nor locks out the owner', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-lock-'));
  const cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify(sample));
  const app = createApp({
    env: { CANCEL_SECRET: 'c'.repeat(40), ADMIN_TOKEN: 'admin-token-0123456789', ADMIN_PASSWORD: PASSWORD, PUBLIC_URL: 'https://booking.example', SALON_CONFIG: cfg },
    now: () => new Date('2026-12-08T00:00:00.000Z'),
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => app.server.close(r)));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const login = (password, xff) => fetch(base + '/api/admin/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': xff }, body: JSON.stringify({ password })
  }).then(r => r.status);

  // The attacker forges a different first entry each time, pretending to be the owner too
  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) {
    assert.equal(await login('wrong-' + i, `${i === 0 ? OWNER : '10.0.0.' + i}, ${ATTACKER}`), 401);
  }
  assert.equal(await login('wrong-x', `10.9.9.9, ${ATTACKER}`), 429, 'still locked: only the last entry counts');
  assert.equal(await login(PASSWORD, OWNER), 200, 'the owner is not locked out');
});
