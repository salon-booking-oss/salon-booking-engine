'use strict';
// Passphrase login, HttpOnly 90-day sessions, brute-force lockout, and CSRF Origin checks for /api/admin/*.
// Uses only Node built-in node:crypto. Sessions live in store at adminSessions/<sha256(token)>;
// brute-force lockout is counted per client IP at adminLogin/ip-<sha256(ip)>, so wrong guesses from
// one IP never lock out another; repeated lockouts of one IP grow longer (15 min, 1 h, 6 h, 24 h)
// until a successful login from that IP. The client IP is the LAST X-Forwarded-For entry, the one
// Cloud Run appends itself; earlier entries come from the caller and can be anything.

const crypto = require('node:crypto');
const net = require('node:net');

const SESSION_COOKIE_NAME = 'admin_session';
const MIN_PASSWORD_LENGTH = 8;
const SESSION_TTL_DAYS = 90;
const SESSION_TTL_SEC = SESSION_TTL_DAYS * 24 * 60 * 60;
const SESSION_TTL_MS = SESSION_TTL_SEC * 1000;
const TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000; // update lastUsedAt/expiresAt at most once per day
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes (the first lockout)
// Each lockout since the last successful login lasts longer: 15 minutes, 1 hour, 6 hours, then 24 hours.
const LOCKOUT_STEPS_MS = Object.freeze([LOCKOUT_MS, 60 * 60 * 1000, 6 * 60 * 60 * 1000, 24 * 60 * 60 * 1000]);

const LOGIN_STATE_PREFIX = 'adminLogin/ip-';
const SESSION_PREFIX = 'adminSessions/';
const SESSION_ID_RE = /^[0-9a-f]{64}$/;

const sha256Hex = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(typeof a === 'string' ? a : '', 'utf8').digest();
  const hb = crypto.createHash('sha256').update(typeof b === 'string' ? b : '', 'utf8').digest();
  const match = crypto.timingSafeEqual(ha, hb);
  return typeof a === 'string' && typeof b === 'string' && match;
}

// The client IP of a request: the last X-Forwarded-For entry (appended by Cloud Run's front end;
// the caller can only add entries before it), or the socket address when there is no header.
function clientIpOf(req) {
  const xff = req?.headers?.['x-forwarded-for'];
  const raw = Array.isArray(xff) ? xff.join(',') : (typeof xff === 'string' ? xff : '');
  const entries = raw.split(',').map(x => x.trim()).filter(Boolean);
  return entries.length ? entries[entries.length - 1] : (req?.socket?.remoteAddress || '');
}

function expandIpv6(ip) {
  let s = ip;
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const b = v4[1].split('.').map(Number);
    s = s.slice(0, -v4[1].length) + ((b[0] << 8) | b[1]).toString(16) + ':' + ((b[2] << 8) | b[3]).toString(16);
  }
  const [head, tail] = s.includes('::') ? s.split('::') : [s, null];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return groups.map(g => parseInt(g || '0', 16));
}

// The key a lockout is counted under: an IPv4 address as is, an IPv6 address by its /64
// (one household or phone line usually gets a whole /64), anything unreadable as one shared key.
function lockKeyOf(ip) {
  let s = String(ip || '').trim().replace(/^\[|\](:\d+)?$/g, '').replace(/%.*$/, '');
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(s)) s = s.slice(7);
  const kind = net.isIP(s);
  if (kind === 4) return s;
  if (kind === 6) return expandIpv6(s.toLowerCase()).slice(0, 4).map(g => g.toString(16)).join(':') + '::/64';
  return 'unknown';
}

// "PC（Windows・Chrome）", "iPhone（LINE）": the kind of device plus, when the User-Agent says so, the system and
// browser, so the owner can tell their devices apart. (An iPad in desktop mode reports itself as a Mac.)
function deviceLabel(userAgent) {
  const ua = String(userAgent || '');
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /\bLine\//i.test(ua) ? 'LINE'
      : /FxiOS|Firefox\//.test(ua) ? 'Firefox'
        : /CriOS|Chrome\//.test(ua) ? 'Chrome'
          : /Version\/[\d.]+.*Safari\//.test(ua) ? 'Safari' : '';
  const withDetail = (kind, ...parts) => {
    const d = parts.filter(Boolean).join('・');
    return d ? `${kind}（${d}）` : kind;
  };
  if (/iPhone/i.test(ua)) return withDetail('iPhone', browser);
  if (/iPad/i.test(ua)) return withDetail('iPad', browser);
  if (/Android/i.test(ua)) return withDetail('Android', browser);
  if (/Macintosh|Mac OS X|Windows|Linux|CrOS/i.test(ua)) {
    const os = /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'Chromebook' : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : 'Linux';
    return withDetail('PC', os, browser);
  }
  return '不明な端末';
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && !(k in out)) out[k] = v;
  }
  return out;
}

function formatSessionCookie(value, { maxAge, secure }) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/api/admin',
    `Max-Age=${maxAge}`
  ];
  if (maxAge === 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function parseOrigin(urlStr) {
  if (!urlStr) return null;
  try {
    return new URL(urlStr).origin;
  } catch (_) {
    return null;
  }
}

function createAdminAuth({ env = {}, store, publicUrl = '', now = () => new Date() }) {
  const rawPassword = typeof env.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD.trim() : '';
  const passwordCharLen = Array.from(rawPassword).length;
  const passwordEnabled = passwordCharLen >= MIN_PASSWORD_LENGTH;
  const adminToken = typeof env.ADMIN_TOKEN === 'string' ? env.ADMIN_TOKEN : '';
  const secureCookie = /^https:\/\//i.test(publicUrl);
  const configuredOrigin = parseOrigin(publicUrl);

  const startupWarnings = [];
  if (!rawPassword) {
    startupWarnings.push('ADMIN_PASSWORD が設定されていないため、合言葉ログインは使えません（8文字以上で設定してください）。管理画面は ADMIN_TOKEN でログインできます');
  } else if (!passwordEnabled) {
    startupWarnings.push('ADMIN_PASSWORD が短すぎます（8文字以上にしてください）。合言葉ログインは使えません');
  }

  function bearerMatches(req) {
    const auth = req.headers.authorization || '';
    if (!adminToken || adminToken.length < 16 || !auth.startsWith('Bearer ')) return false;
    return safeEqual(adminToken, auth.slice(7));
  }

  function expectedOriginOf(req) {
    if (configuredOrigin) return configuredOrigin;
    if (req.headers.host) return `http://${req.headers.host}`;
    return null;
  }

  function originMatches(req) {
    const origin = req.headers.origin;
    if (!origin || typeof origin !== 'string') return false;
    const expected = expectedOriginOf(req);
    return !!expected && origin === expected;
  }

  // For sensitive Cookie-authenticated GET endpoints (e.g. GET /api/admin/backup):
  // rejects cross-site/cross-origin requests via Origin, Referer, or Sec-Fetch-Site.
  function sameOriginAllowed(req) {
    const expected = expectedOriginOf(req);
    const secFetch = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].toLowerCase() : '';
    if (secFetch && secFetch !== 'same-origin' && secFetch !== 'none') return false;
    if (typeof req.headers.origin === 'string' && req.headers.origin) {
      if (!expected || req.headers.origin !== expected) return false;
    }
    if (typeof req.headers.referer === 'string' && req.headers.referer) {
      const refOrigin = parseOrigin(req.headers.referer);
      if (!expected || !refOrigin || refOrigin !== expected) return false;
    }
    return true;
  }

  function clearCookieHeader() {
    return formatSessionCookie('', { maxAge: 0, secure: secureCookie });
  }

  async function login({ password, userAgent, ip }) {
    if (!passwordEnabled) {
      return { ok: false, status: 503, code: 'password_login_disabled', message: '合言葉ログインは設定されていません' };
    }
    const candidate = typeof password === 'string' ? password : '';
    const token = crypto.randomBytes(32).toString('base64url');
    const hash = sha256Hex(token);
    const label = deviceLabel(userAgent);
    const statePath = LOGIN_STATE_PREFIX + sha256Hex(lockKeyOf(ip));

    const outcome = await store.runTransaction(async tx => {
      const doc = await tx.get(statePath);
      const nowMs = now().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const st = doc.exists && doc.data ? doc.data : { failedCount: 0, lockedUntil: null, lockCount: 0 };
      const lockCount = Number.isInteger(st.lockCount) && st.lockCount > 0 ? st.lockCount : 0;
      const lockedUntilMs = st.lockedUntil ? Date.parse(st.lockedUntil) : 0;

      if (lockedUntilMs && nowMs < lockedUntilMs) {
        return { locked: true, retryAfterSec: Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000)) };
      }

      const baseFailedCount = (lockedUntilMs && nowMs >= lockedUntilMs) ? 0 : (st.failedCount || 0);
      const matched = safeEqual(rawPassword, candidate);

      if (!matched) {
        const failedCount = baseFailedCount + 1;
        const locks = failedCount >= MAX_FAILED_ATTEMPTS;
        const stepMs = LOCKOUT_STEPS_MS[Math.min(lockCount, LOCKOUT_STEPS_MS.length - 1)];
        const lockedUntil = locks ? new Date(nowMs + stepMs).toISOString() : null;
        tx.set(statePath, { failedCount, lockedUntil, lockCount: locks ? lockCount + 1 : lockCount, updatedAt: nowIso });
        return { ok: false, wrote: true };
      }

      if (doc.exists || baseFailedCount > 0 || st.lockedUntil) {
        tx.set(statePath, { failedCount: 0, lockedUntil: null, lockCount: 0, updatedAt: nowIso });
      }
      const expiresAt = new Date(nowMs + SESSION_TTL_MS).toISOString();
      tx.set(SESSION_PREFIX + hash, {
        createdAt: nowIso,
        lastUsedAt: nowIso,
        expiresAt,
        label
      });
      return { ok: true, wrote: true, expiresAt };
    });

    if (outcome.locked) {
      return {
        ok: false,
        status: 429,
        code: 'login_locked',
        message: 'しばらくしてからもう一度お試しください',
        retryAfterSec: outcome.retryAfterSec
      };
    }
    if (!outcome.ok) {
      return {
        ok: false,
        status: 401,
        code: 'invalid_password',
        message: '合言葉が違います',
        wrote: outcome.wrote
      };
    }
    return {
      ok: true,
      status: 200,
      setCookie: formatSessionCookie(token, { maxAge: SESSION_TTL_SEC, secure: secureCookie }),
      wrote: true
    };
  }

  // Authenticates an /api/admin/* request via Bearer ADMIN_TOKEN or admin_session cookie.
  // For cookie-authenticated non-GET/HEAD requests, checks Origin before touching the session.
  async function authenticate(req, { skipTouch = false } = {}) {
    if (bearerMatches(req)) {
      return { ok: true, via: 'bearer', sessionId: null, setCookie: null, wrote: false };
    }
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    if (!token || token.length > 256) {
      return { ok: false, status: 401, code: 'unauthorized' };
    }
    const hash = sha256Hex(token);
    const sessionPath = SESSION_PREFIX + hash;
    const doc = await store.get(sessionPath);
    if (!doc.exists || !doc.data) {
      return { ok: false, status: 401, code: 'unauthorized' };
    }

    const nowMs = now().getTime();
    const expiresMs = Date.parse(doc.data.expiresAt);
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
      return { ok: false, status: 401, code: 'unauthorized' };
    }

    const isWrite = req.method !== 'GET' && req.method !== 'HEAD';
    if (isWrite && !originMatches(req)) {
      return { ok: false, status: 403, code: 'invalid_origin' };
    }

    let setCookie = null;
    let wrote = false;
    const lastUsedMs = Date.parse(doc.data.lastUsedAt);
    if (!skipTouch && (!Number.isFinite(lastUsedMs) || (nowMs - lastUsedMs) >= TOUCH_INTERVAL_MS)) {
      const refreshed = await store.runTransaction(async tx => {
        const cur = await tx.get(sessionPath);
        if (!cur.exists || !cur.data) return { gone: true };
        const tMs = now().getTime();
        const curExpiresMs = Date.parse(cur.data.expiresAt);
        if (!Number.isFinite(curExpiresMs) || tMs >= curExpiresMs) return { gone: true };
        const curLastMs = Date.parse(cur.data.lastUsedAt);
        if (Number.isFinite(curLastMs) && (tMs - curLastMs) < TOUCH_INTERVAL_MS) return { updated: false };
        const tIso = new Date(tMs).toISOString();
        const nextExpires = new Date(tMs + SESSION_TTL_MS).toISOString();
        tx.set(sessionPath, { ...cur.data, lastUsedAt: tIso, expiresAt: nextExpires });
        return { updated: true };
      });
      if (refreshed.gone) {
        return { ok: false, status: 401, code: 'unauthorized' };
      }
      if (refreshed.updated) {
        wrote = true;
        setCookie = formatSessionCookie(token, { maxAge: SESSION_TTL_SEC, secure: secureCookie });
      }
    }

    return { ok: true, via: 'cookie', sessionId: hash, setCookie, wrote };
  }

  async function logout(sessionId) {
    let wrote = false;
    if (sessionId && SESSION_ID_RE.test(sessionId)) {
      wrote = await store.runTransaction(async tx => {
        const cur = await tx.get(SESSION_PREFIX + sessionId);
        if (!cur.exists) return false;
        tx.delete(SESSION_PREFIX + sessionId);
        return true;
      });
    }
    return { ok: true, setCookie: clearCookieHeader(), wrote };
  }

  async function listSessions(currentSessionId = null) {
    const nowMs = now().getTime();
    const entries = await store.list(SESSION_PREFIX);
    const out = [];
    for (const { path: p, data } of entries) {
      if (!data) continue;
      const expiresMs = Date.parse(data.expiresAt);
      if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) continue;
      const id = p.slice(SESSION_PREFIX.length);
      out.push({
        id,
        label: data.label || '不明な端末',
        createdAt: data.createdAt,
        lastUsedAt: data.lastUsedAt,
        expiresAt: data.expiresAt,
        current: !!currentSessionId && id === currentSessionId
      });
    }
    out.sort((a, b) => {
      if (a.current !== b.current) return a.current ? -1 : 1;
      return b.lastUsedAt < a.lastUsedAt ? -1 : b.lastUsedAt > a.lastUsedAt ? 1 : 0;
    });
    return out;
  }

  async function revokeSession(id, currentSessionId = null) {
    if (!id || !SESSION_ID_RE.test(id)) {
      return { ok: false, status: 404, code: 'session_not_found', wrote: false };
    }
    const deleted = await store.runTransaction(async tx => {
      const cur = await tx.get(SESSION_PREFIX + id);
      if (!cur.exists) return false;
      tx.delete(SESSION_PREFIX + id);
      return true;
    });
    if (!deleted) {
      return { ok: false, status: 404, code: 'session_not_found', wrote: false };
    }
    const isSelf = !!currentSessionId && id === currentSessionId;
    return { ok: true, status: 200, wrote: true, ...(isSelf ? { setCookie: clearCookieHeader() } : {}) };
  }

  return {
    passwordEnabled,
    startupWarnings,
    login,
    authenticate,
    sameOriginAllowed,
    logout,
    listSessions,
    revokeSession
  };
}

module.exports = {
  createAdminAuth,
  clientIpOf,
  lockKeyOf,
  deviceLabel,
  parseCookies,
  SESSION_COOKIE_NAME,
  SESSION_TTL_DAYS,
  SESSION_TTL_SEC,
  SESSION_TTL_MS,
  TOUCH_INTERVAL_MS,
  MAX_FAILED_ATTEMPTS,
  LOCKOUT_MS,
  LOCKOUT_STEPS_MS
};
