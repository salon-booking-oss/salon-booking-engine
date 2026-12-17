'use strict';
// Passphrase login (ADMIN_PASSWORD), HttpOnly 90-day sessions (sliding 1 write/day),
// brute-force lockout per client IP (5 fails -> 15 min 429), logout & device revocation,
// CSRF Origin enforcement on cookie POSTs, Bearer compatibility, Secure flag, and admin.html checks.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createApp } = require('../examples/line-booking/server.cjs');
const { lockKeyOf } = require('../examples/line-booking/admin-auth.cjs');
// Lockout state of the test client (no X-Forwarded-For: the socket address 127.0.0.1).
const loginState = s => s.store.dump()['adminLogin/ip-' + crypto.createHash('sha256').update(lockKeyOf('127.0.0.1')).digest('hex')];
const sample = require('../examples/sample-salon/config.json');

const ADMIN_TOKEN = 'admin-token-0123456789';
const SCHEDULER_TOKEN = 's'.repeat(40);
const ADMIN_PASSWORD = 'sakura-salon-passphrase';

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-auth-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function parseSetCookie(header) {
  assert.ok(header, 'Set-Cookie header should be present');
  const parts = header.split(';').map(p => p.trim());
  const eq = parts[0].indexOf('=');
  const name = parts[0].slice(0, eq);
  const value = parts[0].slice(eq + 1);
  const attrs = {};
  for (const attr of parts.slice(1)) {
    const i = attr.indexOf('=');
    if (i < 0) attrs[attr.toLowerCase()] = true;
    else attrs[attr.slice(0, i).toLowerCase()] = attr.slice(i + 1);
  }
  return { name, value, attrs, pair: `${name}=${value}` };
}

async function start({
  env = {},
  nowIso = '2026-12-08T00:00:00.000Z'
} = {}) {
  let currentNow = new Date(nowIso);
  const logs = [];
  const fullEnv = {
    CANCEL_SECRET: 'c'.repeat(40),
    ADMIN_TOKEN,
    SCHEDULER_TOKEN,
    ADMIN_PASSWORD,
    PUBLIC_URL: 'https://booking.example',
    SALON_CONFIG: tmpConfig(sample),
    ...env
  };
  const app = createApp({
    env: fullEnv,
    now: () => new Date(currentNow.getTime()),
    log: { error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const reqHeaders = { ...headers };
    if (body !== undefined && !reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const ct = res.headers.get('content-type') || '';
    const parsedBody = ct.includes('json') ? await res.json() : await res.text();
    return {
      status: res.status,
      body: parsedBody,
      headers: res.headers,
      setCookie: res.headers.get('set-cookie')
    };
  };
  return {
    ...app,
    logs,
    call,
    setNow: iso => { currentNow = new Date(iso); },
    advanceMs: ms => { currentNow = new Date(currentNow.getTime() + ms); },
    close: () => new Promise(r => app.server.close(r))
  };
}

test('passphrase login sets HttpOnly/SameSite=Strict/Path=/api/admin/Max-Age cookie, allows /api/admin/reservations, wrong passphrase is 401, and store holds only sha256 hash', async t => {
  const s = await start();
  t.after(s.close);

  // login-mode is public
  const mode = await s.call('/api/admin/login-mode');
  assert.equal(mode.status, 200);
  assert.deepEqual(mode.body, { passwordEnabled: true });

  // Wrong passphrase -> 401, no Set-Cookie
  const bad = await s.call('/api/admin/login', { method: 'POST', body: { password: 'wrong-password' } });
  assert.equal(bad.status, 401);
  assert.equal(bad.setCookie, null);

  // Correct passphrase -> 200 with cookie
  const ok = await s.call('/api/admin/login', {
    method: 'POST',
    headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
    body: { password: ADMIN_PASSWORD }
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true });

  const cookie = parseSetCookie(ok.setCookie);
  assert.equal(cookie.name, 'admin_session');
  assert.ok(cookie.value.length >= 40, '32 random bytes base64url');
  assert.equal(cookie.attrs.httponly, true);
  assert.equal(cookie.attrs.samesite, 'Strict');
  assert.equal(cookie.attrs.path, '/api/admin');
  assert.equal(cookie.attrs['max-age'], String(90 * 24 * 60 * 60));
  assert.equal(cookie.attrs.secure, true, 'PUBLIC_URL is https');

  // Store must NOT contain raw cookie value anywhere; only its sha256 hash as key
  const dump = s.store.dump();
  const dumpJson = JSON.stringify(dump);
  assert.ok(!dumpJson.includes(cookie.value), 'raw cookie value must never be stored');
  const expectedHash = crypto.createHash('sha256').update(cookie.value, 'utf8').digest('hex');
  const doc = dump['adminSessions/' + expectedHash];
  assert.ok(doc, 'session stored at adminSessions/<sha256>');
  assert.equal(doc.label, 'iPhone');
  assert.equal(doc.createdAt, '2026-12-08T00:00:00.000Z');
  assert.equal(doc.lastUsedAt, '2026-12-08T00:00:00.000Z');
  assert.equal(doc.expiresAt, '2027-03-08T00:00:00.000Z');

  // Cookie authenticates /api/admin/reservations
  const list = await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', {
    headers: { Cookie: cookie.pair }
  });
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body));
});

test('Japanese passphrase (8+ characters) works cleanly', async t => {
  const jpPass = 'さくら美容室2026';
  const s = await start({ env: { ADMIN_PASSWORD: jpPass } });
  t.after(s.close);

  assert.equal((await s.call('/api/admin/login-mode')).body.passwordEnabled, true);
  const res = await s.call('/api/admin/login', { method: 'POST', body: { password: jpPass } });
  assert.equal(res.status, 200);
  assert.ok(res.setCookie);
});

test('brute-force lockout: 5 consecutive wrong attempts lock for 15 minutes (429 even with correct passphrase), unlocked after 15 minutes', async t => {
  const s = await start({ nowIso: '2026-12-08T10:00:00.000Z' });
  t.after(s.close);

  // 3 wrong attempts, then 1 right attempt -> resets counter!
  for (let i = 0; i < 3; i++) {
    const r = await s.call('/api/admin/login', { method: 'POST', body: { password: 'wrong-' + i } });
    assert.equal(r.status, 401);
  }
  const resetOk = await s.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } });
  assert.equal(resetOk.status, 200);
  assert.equal(loginState(s).failedCount, 0);

  // Now 5 consecutive wrong attempts
  for (let i = 0; i < 5; i++) {
    const r = await s.call('/api/admin/login', { method: 'POST', body: { password: 'bad-' + i } });
    assert.equal(r.status, 401);
  }
  const st = loginState(s);
  assert.equal(st.failedCount, 5);
  assert.equal(st.lockedUntil, '2026-12-08T10:15:00.000Z');

  // Even the CORRECT passphrase is rejected with 429 during lockout
  s.advanceMs(14 * 60 * 1000 + 59 * 1000); // 14m59s later
  const locked = await s.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.message, 'しばらくしてからもう一度お試しください');
  assert.equal(locked.setCookie, null);

  // At 15m00s, lockout has expired -> correct passphrase succeeds and resets count
  s.advanceMs(1000);
  const after = await s.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } });
  assert.equal(after.status, 200);
  assert.ok(after.setCookie);
  assert.equal(loginState(s).failedCount, 0);
  assert.equal(loginState(s).lockedUntil, null);
});

test('logout invalidates current cookie and clears cookie; revoking another device invalidates only that device', async t => {
  const s = await start();
  t.after(s.close);

  const origin = { Origin: 'https://booking.example' };
  const iphone = parseSetCookie((await s.call('/api/admin/login', {
    method: 'POST',
    headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
    body: { password: ADMIN_PASSWORD }
  })).setCookie);
  const android = parseSetCookie((await s.call('/api/admin/login', {
    method: 'POST',
    headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 15; Pixel 9)' },
    body: { password: ADMIN_PASSWORD }
  })).setCookie);
  const pc = parseSetCookie((await s.call('/api/admin/login', {
    method: 'POST',
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    body: { password: ADMIN_PASSWORD }
  })).setCookie);

  // List sessions from iPhone
  const listed = await s.call('/api/admin/sessions', { headers: { Cookie: iphone.pair } });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.length, 3);
  const labels = listed.body.map(x => x.label).sort();
  assert.deepEqual(labels, ['Android', 'PC（Mac）', 'iPhone']);
  assert.equal(listed.body.find(x => x.label === 'iPhone').current, true);
  assert.equal(listed.body.find(x => x.label === 'Android').current, false);
  assert.equal(listed.body.find(x => x.label === 'PC（Mac）').current, false);

  // Revoke Android from iPhone
  const androidId = listed.body.find(x => x.label === 'Android').id;
  const rev = await s.call(`/api/admin/sessions/${androidId}/revoke`, {
    method: 'POST',
    headers: { Cookie: iphone.pair, ...origin },
    body: {}
  });
  assert.equal(rev.status, 200);
  assert.deepEqual(rev.body, { ok: true });

  // Android cookie is now 401; iPhone and PC still work
  assert.equal((await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: { Cookie: android.pair } })).status, 401);
  assert.equal((await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: { Cookie: iphone.pair } })).status, 200);
  assert.equal((await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: { Cookie: pc.pair } })).status, 200);

  // Logout from iPhone clears cookie and invalidates iPhone session, leaving PC intact
  const out = await s.call('/api/admin/logout', {
    method: 'POST',
    headers: { Cookie: iphone.pair, ...origin },
    body: {}
  });
  assert.equal(out.status, 200);
  const cleared = parseSetCookie(out.setCookie);
  assert.equal(cleared.name, 'admin_session');
  assert.equal(cleared.value, '');
  assert.equal(cleared.attrs['max-age'], '0');
  assert.equal(cleared.attrs.path, '/api/admin');

  assert.equal((await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: { Cookie: iphone.pair } })).status, 401);
  assert.equal((await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: { Cookie: pc.pair } })).status, 200);
});

test('session expires after 90 days; using it extends expiration by 90 days with at most 1 write per day', async t => {
  const s = await start({ nowIso: '2026-12-08T00:00:00.000Z' });
  t.after(s.close);

  const loginRes = await s.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } });
  const cookie = parseSetCookie(loginRes.setCookie);
  const hash = crypto.createHash('sha256').update(cookie.value, 'utf8').digest('hex');

  const commitsAfterLogin = s.store.stats.commits;

  // Multiple uses within 24h do NOT write to store or extend expiresAt
  s.advanceMs(6 * 60 * 60 * 1000); // +6h
  const r1 = await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: { Cookie: cookie.pair } });
  assert.equal(r1.status, 200);
  assert.equal(r1.setCookie, null);
  assert.equal(s.store.stats.commits, commitsAfterLogin, 'no write within 24h');

  s.advanceMs(17 * 60 * 60 * 1000); // +23h total
  const r2 = await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: { Cookie: cookie.pair } });
  assert.equal(r2.status, 200);
  assert.equal(s.store.stats.commits, commitsAfterLogin, 'still no write at +23h');

  // At +24h, single write extends lastUsedAt and expiresAt by 90 days and refreshes Set-Cookie
  s.advanceMs(1 * 60 * 60 * 1000); // +24h -> 2026-12-09T00:00:00.000Z
  const r3 = await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: { Cookie: cookie.pair } });
  assert.equal(r3.status, 200);
  assert.equal(s.store.stats.commits, commitsAfterLogin + 1, 'exactly 1 write after 24h');
  assert.ok(r3.setCookie, 'refreshed Set-Cookie returned');
  const updatedDoc = s.store.dump()['adminSessions/' + hash];
  assert.equal(updatedDoc.lastUsedAt, '2026-12-09T00:00:00.000Z');
  assert.equal(updatedDoc.expiresAt, '2027-03-09T00:00:00.000Z');

  // Another call 1 hour later does NOT write again
  s.advanceMs(1 * 60 * 60 * 1000);
  const r4 = await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: { Cookie: cookie.pair } });
  assert.equal(r4.status, 200);
  assert.equal(s.store.stats.commits, commitsAfterLogin + 1, 'no second write within new 24h window');

  // Still valid at original +90.5 days (2027-03-08T12:00:00Z) because Day 1 use extended expiresAt to 2027-03-09
  s.setNow('2027-03-08T12:00:00.000Z');
  const extendedStillValid = await s.call('/api/admin/reservations?from=2027-03-01&to=2027-03-31', { headers: { Cookie: cookie.pair } });
  assert.equal(extendedStillValid.status, 200, 'extended session remains valid past original 90-day expiry');

  // An unused session expires at exactly 90 days -> 401
  const freshLogin = await s.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } });
  const freshCookie = parseSetCookie(freshLogin.setCookie);
  s.setNow('2027-06-06T12:00:00.000Z'); // exactly 90 days after 2027-03-08T12:00:00Z
  const expired = await s.call('/api/admin/reservations?from=2027-06-01&to=2027-06-30', { headers: { Cookie: freshCookie.pair } });
  assert.equal(expired.status, 401, 'expired session after 90 days must return 401');
});

test('Bearer ADMIN_TOKEN still works for GET and POST without Origin; Cookie cannot access /api/cron/run-scheduled', async t => {
  const s = await start();
  t.after(s.close);

  // Bearer GET & POST without Origin header
  const bearerHdr = { Authorization: 'Bearer ' + ADMIN_TOKEN };
  assert.equal((await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-31', { headers: bearerHdr })).status, 200);
  const sd = await s.call('/api/admin/special-days', {
    method: 'POST',
    headers: bearerHdr,
    body: { date: '2026-12-15', value: { closed: true } }
  });
  assert.equal(sd.status, 200);

  // Login to get admin_session cookie
  const cookie = parseSetCookie((await s.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } })).setCookie);

  // Cookie MUST NOT work on /api/cron/run-scheduled
  const cronWithCookie = await s.call('/api/cron/run-scheduled', {
    method: 'POST',
    headers: { Cookie: cookie.pair, Origin: 'https://booking.example' }
  });
  assert.equal(cronWithCookie.status, 401);

  // SCHEDULER_TOKEN still works on /api/cron/run-scheduled
  const cronWithToken = await s.call('/api/cron/run-scheduled', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + SCHEDULER_TOKEN }
  });
  assert.equal(cronWithToken.status, 200);
});

test('CSRF protection: Cookie POST with mismatched or missing Origin returns 403; matching PUBLIC_URL Origin returns 200', async t => {
  const s = await start({ env: { PUBLIC_URL: 'https://booking.example' } });
  t.after(s.close);

  const cookie = parseSetCookie((await s.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } })).setCookie);

  // Wrong Origin -> 403 (and must NOT write to store even after 24h)
  s.advanceMs(25 * 60 * 60 * 1000);
  const commitsBefore = s.store.stats.commits;
  const wrongOrigin = await s.call('/api/admin/special-days', {
    method: 'POST',
    headers: { Cookie: cookie.pair, Origin: 'https://evil.example' },
    body: { date: '2026-12-16', value: { closed: true } }
  });
  assert.equal(wrongOrigin.status, 403);
  assert.equal(wrongOrigin.body.code, 'invalid_origin');
  assert.equal(s.store.stats.commits, commitsBefore, 'rejected CSRF request must not touch session or store');

  // Missing Origin -> 403
  const noOrigin = await s.call('/api/admin/special-days', {
    method: 'POST',
    headers: { Cookie: cookie.pair },
    body: { date: '2026-12-16', value: { closed: true } }
  });
  assert.equal(noOrigin.status, 403);

  // Wrong scheme -> 403
  const httpOrigin = await s.call('/api/admin/special-days', {
    method: 'POST',
    headers: { Cookie: cookie.pair, Origin: 'http://booking.example' },
    body: { date: '2026-12-16', value: { closed: true } }
  });
  assert.equal(httpOrigin.status, 403);

  // Matching PUBLIC_URL Origin -> 200
  const okOrigin = await s.call('/api/admin/special-days', {
    method: 'POST',
    headers: { Cookie: cookie.pair, Origin: 'https://booking.example' },
    body: { date: '2026-12-16', value: { closed: true } }
  });
  assert.equal(okOrigin.status, 200);
});

test('ADMIN_PASSWORD unset or <= 7 chars disables /api/admin/login and logs Japanese warning without leaking value', async t => {
  // Unset
  const sUnset = await start({ env: { ADMIN_PASSWORD: '' } });
  t.after(sUnset.close);
  assert.deepEqual((await sUnset.call('/api/admin/login-mode')).body, { passwordEnabled: false });
  assert.ok(sUnset.logs.some(l => l.includes('ADMIN_PASSWORD') && l.includes('8文字以上')), sUnset.logs.join('\n'));
  const rUnset = await sUnset.call('/api/admin/login', { method: 'POST', body: { password: '' } });
  assert.equal(rUnset.status, 503);
  assert.equal(rUnset.setCookie, null);

  // 7 chars (too short)
  const shortPw = '1234567';
  const sShort = await start({ env: { ADMIN_PASSWORD: shortPw } });
  t.after(sShort.close);
  assert.deepEqual((await sShort.call('/api/admin/login-mode')).body, { passwordEnabled: false });
  assert.ok(sShort.logs.some(l => l.includes('ADMIN_PASSWORD') && l.includes('8文字以上')), sShort.logs.join('\n'));
  assert.ok(!sShort.logs.join('\n').includes(shortPw), 'warning must never leak the password value');
  const rShort = await sShort.call('/api/admin/login', { method: 'POST', body: { password: shortPw } });
  assert.equal(rShort.status, 503);
  assert.equal(rShort.setCookie, null);
});

test('Secure cookie flag is set for https PUBLIC_URL and omitted for http://localhost', async t => {
  const sHttps = await start({ env: { PUBLIC_URL: 'https://my-salon.example.com' } });
  t.after(sHttps.close);
  const cHttps = parseSetCookie((await sHttps.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } })).setCookie);
  assert.equal(cHttps.attrs.secure, true);

  const sLocal = await start({ env: { PUBLIC_URL: 'http://localhost:8080' } });
  t.after(sLocal.close);
  const cLocal = parseSetCookie((await sLocal.call('/api/admin/login', { method: 'POST', body: { password: ADMIN_PASSWORD } })).setCookie);
  assert.equal(cLocal.attrs.secure, undefined, 'http://localhost must NOT set Secure');
  assert.equal(cLocal.attrs.httponly, true);
  assert.equal(cLocal.attrs.samesite, 'Strict');
  assert.equal(cLocal.attrs.path, '/api/admin');
});

test('admin.html uses no sessionStorage/localStorage, has autocomplete=current-password, and includes easy-login & device management UI', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'examples', 'line-booking', 'public', 'admin.html'), 'utf8');
  assert.doesNotMatch(html, /\bsessionStorage\b/, 'admin.html must not store tokens in sessionStorage');
  assert.doesNotMatch(html, /\blocalStorage\b/, 'admin.html must not store tokens in localStorage');
  assert.doesNotMatch(html, /\binnerHTML\b/);
  assert.doesNotMatch(html, /\b(window\.)?(confirm|alert)\s*\(/);
  assert.match(html, /id="password"[^>]*autocomplete="current-password"/);
  assert.match(html, /id="token"[^>]*autocomplete="current-password"/);
  assert.match(html, /\/api\/admin\/login-mode/);
  assert.match(html, /\/api\/admin\/login/);
  assert.match(html, /\/api\/admin\/logout/);
  assert.match(html, /\/api\/admin\/sessions/);
  assert.match(html, /ログイン中の端末/);
  assert.match(html, /ログアウトさせる/);

  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new vm.Script(m[1]));
});

test('deviceLabel tells devices apart by system and browser', () => {
  const { deviceLabel } = require('../examples/line-booking/admin-auth.cjs');
  assert.equal(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'), 'PC（Windows・Chrome）');
  assert.equal(deviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'), 'PC（Mac・Safari）');
  assert.equal(deviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'PC（Linux・Firefox）');
  assert.equal(deviceLabel('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'), 'PC（Chromebook・Chrome）');
  assert.equal(deviceLabel('Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'), 'iPad（Safari）');
  assert.equal(deviceLabel('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36 Line/14.20.0'), 'Android（LINE）');
  assert.equal(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'), 'iPhone');
  assert.equal(deviceLabel(''), '不明な端末');
});
