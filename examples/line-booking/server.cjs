'use strict';
// Minimal booking server: WEB page + LINE (LIFF) page + JSON API, no dependencies.
//
//   cd examples/line-booking && cp .env.example .env   # fill in CANCEL_SECRET at least
//   node server.cjs
//
// For real operation put it behind HTTPS (Cloud Run, Render, Fly.io ...) and use Firestore
// (src/store/firestore.cjs) instead of the JSON file store.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createBookingService, createMemoryStore, createFirestoreStore, BookingError } = require('../../src/index.cjs');
const { createLine, messageFor, ownerMessageFor, verifySignature } = require('./line.cjs');
const { createReception, RECEPTION_ACTOR, MAIN_BUTTONS } = require('../../src/ai/reception.cjs');
const { renderHomepage } = require('./homepage.cjs');

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

function createApp({ env = process.env, fetchImpl = globalThis.fetch, now, log = console, firestoreDb = null, anthropicClient = null, aiClient = null } = {}) {
  const config = JSON.parse(fs.readFileSync(path.resolve(__dirname, env.SALON_CONFIG || '../sample-salon/config.json'), 'utf8'));
  // FIRESTORE_ROOT set: save to Firestore (Cloud Run etc.). Otherwise: memory, optionally saved to DATA_FILE.
  const useFirestore = !!env.FIRESTORE_ROOT;
  let store;
  if (useFirestore) {
    let db = firestoreDb;
    if (!db) {
      const { initializeApp, getApps } = require('firebase-admin/app'); // npm install firebase-admin
      const { getFirestore } = require('firebase-admin/firestore');
      if (!getApps().length) initializeApp();
      db = getFirestore();
    }
    store = createFirestoreStore({ db, root: env.FIRESTORE_ROOT });
  } else store = createMemoryStore();
  const dataFile = !useFirestore && env.DATA_FILE ? path.resolve(__dirname, env.DATA_FILE) : null;
  if (dataFile && fs.existsSync(dataFile)) store.load(JSON.parse(fs.readFileSync(dataFile, 'utf8')));
  const save = () => { if (dataFile) fs.writeFileSync(dataFile, JSON.stringify(store.dump(), null, 1), { mode: 0o600 }); };
  const line = createLine({ loginChannelId: env.LINE_LOGIN_CHANNEL_ID, channelAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN, fetchImpl, log });
  if (!env.CANCEL_SECRET || env.CANCEL_SECRET.length < 32) throw new Error('CANCEL_SECRET (32+ characters) is required. See .env.example');

  const svc = createBookingService({
    config, store, cancelSecret: env.CANCEL_SECRET, ...(now ? { now } : {}),
    hooks: {
      // Runs after the booking is saved. A failure here never cancels the booking.
      onCommitted: async event => {
        const userId = event.reservation.customer?.lineUserId;
        const text = messageFor(event, config.salon.name);
        if (userId && text) await line.push(userId, text);
        // The owner gets every customer booking and cancellation on LINE (OWNER_LINE_USER_ID).
        const byCustomer = event.actor?.kind === 'customer' || event.actor?.staffId === RECEPTION_ACTOR.staffId;
        if (env.OWNER_LINE_USER_ID && byCustomer) {
          const ownerText = ownerMessageFor(event);
          if (ownerText) await line.push(env.OWNER_LINE_USER_ID, ownerText);
        }
      },
      onHookError: err => log.error('hook failed:', err.message)
    }
  });

  // AI受付 (features.aiReception in the salon config + ANTHROPIC_API_KEY + LINE_CHANNEL_SECRET).
  // The API key stays on the server: it is read here and never sent to the browser or the model.
  let reception = null;
  if (svc.config.features.aiReception) {
    const ai = svc.config.ai;
    const keyName = { anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', openai: 'OPENAI_API_KEY' }[ai.provider];
    const injected = aiClient || anthropicClient;
    const missing = [keyName, 'LINE_CHANNEL_SECRET', 'LINE_CHANNEL_ACCESS_TOKEN'].filter(k => !env[k] && !(k === keyName && injected));
    if (missing.length) log.error(`AI受付はオフのままです。.env に ${missing.join(', ')} を入れてください`);
    else {
      let client = injected;
      if (!client && ai.provider === 'gemini') client = require('../../src/ai/gemini.cjs').createGeminiClient({ apiKey: env.GEMINI_API_KEY, fetchImpl });
      if (!client && ai.provider === 'openai') client = require('../../src/ai/openai.cjs').createOpenAIClient({ apiKey: env.OPENAI_API_KEY, fetchImpl });
      if (!client) {
        const Anthropic = require('@anthropic-ai/sdk'); // npm install
        client = new (Anthropic.default || Anthropic)({ apiKey: env.ANTHROPIC_API_KEY });
      }
      const model = { anthropic: env.ANTHROPIC_MODEL, gemini: env.GEMINI_MODEL, openai: env.OPENAI_MODEL }[ai.provider] || ai.model;
      reception = createReception({ service: svc, store, client, model, dailyLimitPerUser: ai.dailyLimitPerUser, dailyLimitTotal: ai.dailyLimitTotal,
        ...(now ? { now } : {}), log });
    }
  }
  const readRaw = req => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 256 * 1024) { reject(new BookingError('payload_too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
  async function onLineEvent(ev) {
    if (ev.type !== 'message' || ev.message?.type !== 'text' || ev.source?.type !== 'user' || !ev.source.userId) return;
    if (ev.deliveryContext?.isRedelivery && !ev.webhookEventId) return;
    const out = await reception.respond({ userId: ev.source.userId, text: ev.message.text, eventId: ev.webhookEventId || null });
    save();
    if (out) await line.reply(ev.replyToken, out.text, out.quickReply);
  }

  const PUBLIC = path.join(__dirname, 'public');
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const readBody = req => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 32 * 1024) { reject(new BookingError('payload_too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (_) { reject(new BookingError('invalid_json')); } });
    req.on('error', reject);
  });
  const isAdmin = req => {
    const token = env.ADMIN_TOKEN, got = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!token || token.length < 16) return false;
    const a = Buffer.from(crypto.createHash('sha256').update(token).digest()), b = Buffer.from(crypto.createHash('sha256').update(got).digest());
    return crypto.timingSafeEqual(a, b);
  };
  const STATUS = { forbidden: 403, karte_disabled: 404, customer_not_found: 404, reservation_not_found: 404, request_id_reused: 409, payload_too_large: 413, transaction_contention: 503 };
  const CUSTOMER = { kind: 'customer' };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (req.method === 'GET' && p === '/config.js') {
      // Values the browser may know. Never put tokens or secrets here.
      return send(res, 200, `window.SALON=${JSON.stringify({ name: config.salon.name, timeZone: config.salon.timeZone, liffId: env.LIFF_ID || null, themeColor: svc.config.site?.themeColor || null, homepage: svc.config.features.homepage,
        cancelMinutesBefore: svc.config.booking.customerCancelMinutesBefore, phone: svc.config.site?.phone || '', lineUrl: svc.config.site?.lineUrl || '' }).replace(/</g, '\\u003c')};`, { 'Content-Type': 'text/javascript; charset=utf-8' });
    }
    if (req.method === 'POST' && p === '/api/line/webhook') {
      // LINE Messaging API webhook (AI受付). Only requests signed with the channel secret are accepted.
      const raw = await readRaw(req);
      if (!verifySignature(env.LINE_CHANNEL_SECRET, raw, req.headers['x-line-signature'])) return send(res, 401, { code: 'bad_signature' });
      if (!reception) return send(res, 200, { ok: true, aiReception: false });
      let body; try { body = JSON.parse(raw.toString('utf8')); } catch (_) { return send(res, 400, { code: 'invalid_json' }); }
      for (const ev of body.events || []) {
        try { await onLineEvent(ev); }
        catch (err) {
          log.error('AI受付でエラー:', err.status || '', err.message);
          if (ev.replyToken) await line.reply(ev.replyToken, '申し訳ありません、ただいま自動受付が混み合っています。少し時間をおいてお送りいただくか、お店に直接ご連絡ください。', MAIN_BUTTONS).catch(() => {});
        }
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/menus') return send(res, 200, { salon: config.salon.name, menus: svc.listMenus() });
    if (req.method === 'GET' && p === '/api/availability') {
      const menuIds = (url.searchParams.get('menuIds') || '').split(',').filter(Boolean);
      const variants = Object.fromEntries((url.searchParams.get('variants') || '').split(',').filter(Boolean).map(kv => kv.split(':')));
      const days = await svc.availability({ menuIds, variants, startDate: url.searchParams.get('startDate'), days: Number(url.searchParams.get('days') || 7) }, CUSTOMER);
      // Customers see only what they need for choosing a time.
      return send(res, 200, Object.fromEntries(Object.entries(days).map(([d, e]) => [d, {
        state: e.state, reasons: e.reasons, missingInformation: e.missingInformation, effectiveMenuIds: e.effectiveMenuIds,
        pricing: e.pricing, durationMinutes: e.durationMinutes, closed: e.scheduling?.closed ?? null, closedReason: e.scheduling?.closedReason ?? null,
        open: e.scheduling?.open ?? null, close: e.scheduling?.close ?? null, startIntervalMinutes: e.scheduling?.startIntervalMinutes ?? null,
        availableStartTimes: e.scheduling?.availableStartTimes ?? []
      }])));
    }
    if (req.method === 'POST' && p === '/api/reservations') {
      const body = await readBody(req);
      let customer = body.customer || {};
      if (body.lineIdToken) {
        // LINE: the user id comes only from the verified ID token.
        const who = await line.verifyIdToken(body.lineIdToken);
        customer = { ...customer, lineUserId: who.userId };
      } else delete customer.lineUserId;
      const out = await svc.create({ requestId: body.requestId, menuIds: body.menuIds, variants: body.variants, date: body.date, time: body.time, customer, note: body.note }, CUSTOMER);
      save();
      if (!out.ok) return send(res, 409, { ok: false, code: out.code, reasons: out.evaluation?.reasons || [] });
      const base = (env.PUBLIC_URL || ('https://' + req.headers.host)).replace(/\/$/, '');
      return send(res, 200, { ok: true, reservation: out.reservation,
        cancelUrl: `${base}/cancel.html#id=${encodeURIComponent(out.reservation.id)}&token=${encodeURIComponent(out.cancelToken)}` });
    }
    let m;
    if (req.method === 'GET' && (m = p.match(/^\/api\/reservations\/([\w-]+)$/))) {
      const r = await svc.getReservation(m[1], CUSTOMER, req.headers['x-cancel-token']);
      return r ? send(res, 200, r) : send(res, 404, { code: 'reservation_not_found' });
    }
    if (req.method === 'POST' && (m = p.match(/^\/api\/reservations\/([\w-]+)\/cancel$/))) {
      const body = await readBody(req);
      const out = await svc.cancel({ requestId: body.requestId, reservationId: m[1], cancelToken: body.cancelToken }, CUSTOMER);
      save();
      return send(res, out.ok ? 200 : 409, out);
    }
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return send(res, 401, { code: 'unauthorized' });
      const STAFF = { kind: 'store', staffId: 'admin' };
      if (req.method === 'GET' && p === '/api/admin/features') return send(res, 200, { ...svc.config.features, aiReceptionRunning: !!reception });
      if (req.method === 'GET' && p === '/api/admin/customers') return send(res, 200, await svc.searchCustomers({ query: url.searchParams.get('q') || '' }, STAFF));
      if (req.method === 'GET' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)$/))) {
        const c = await svc.getCustomer(m[1], STAFF);
        return c ? send(res, 200, c) : send(res, 404, { code: 'customer_not_found' });
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/notes$/))) {
        const out = await svc.addCustomerNote({ ...(await readBody(req)), customerId: m[1] }, STAFF); save();
        return send(res, 200, out);
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/profile$/))) {
        const out = await svc.setCustomerProfileNote({ ...(await readBody(req)), customerId: m[1] }, STAFF); save();
        return send(res, out.ok ? 200 : 409, out);
      }
      if (req.method === 'GET' && p === '/api/admin/reservations') {
        return send(res, 200, await svc.listReservations({ from: url.searchParams.get('from'), to: url.searchParams.get('to') }, STAFF));
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/reservations\/([\w-]+)\/(approve|reject|cancel|reschedule)$/))) {
        const body = await readBody(req);
        const out = await svc[m[2]]({ ...body, reservationId: m[1] }, STAFF);
        save();
        return send(res, out.ok ? 200 : 409, out);
      }
      if (req.method === 'POST' && p === '/api/admin/reservations') {
        const out = await svc.create(await readBody(req), STAFF); save();
        return send(res, out.ok ? 200 : 409, out);
      }
      if (req.method === 'POST' && p === '/api/admin/special-days') {
        const body = await readBody(req); const days = await svc.setSpecialDay(body, STAFF); save();
        return send(res, 200, days);
      }
      if (req.method === 'POST' && p === '/api/admin/auto-confirm') { const ids = await svc.autoConfirmDue(); save(); return send(res, 200, { confirmed: ids }); }
      return send(res, 404, { code: 'not_found' });
    }
    if (req.method === 'GET' && p === '/' && svc.config.features.homepage) {
      // A hand-made public/home.html wins; otherwise the page is built from the config.
      const custom = path.join(PUBLIC, 'home.html');
      if (fs.existsSync(custom)) { res.writeHead(200, { 'Content-Type': TYPES['.html'], 'X-Content-Type-Options': 'nosniff' }); return fs.createReadStream(custom).pipe(res); }
      const sd = await store.get('settings/specialDays');
      const html = renderHomepage(svc.config, { specialDays: sd.exists ? sd.data.days : {}, liffId: env.LIFF_ID || '', ...(now ? { now: now() } : {}) });
      res.writeHead(200, { 'Content-Type': TYPES['.html'], 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=300' });
      return res.end(html);
    }
    if (req.method === 'GET') {
      // The booking page answers at /booking.html (use this as the LIFF endpoint URL) and, without a homepage, at / too.
      const file = path.normalize(path.join(PUBLIC, p === '/' || p === '/booking.html' ? 'index.html' : p));
      if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { code: 'not_found' });
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
      return fs.createReadStream(file).pipe(res);
    }
    return send(res, 404, { code: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(err => {
      if (err instanceof BookingError || err.code === 'forbidden') return send(res, STATUS[err.code] || 400, { ok: false, code: err.code });
      log.error(err);
      send(res, 500, { ok: false, code: 'internal_error' });
    });
  });
  return { server, svc, store, reception };
}

if (require.main === module) {
  loadEnv(path.join(__dirname, '.env'));
  const { server } = createApp();
  const port = Number(process.env.PORT || 8080);
  server.listen(port, () => console.log(`booking server: http://localhost:${port}`));
}

module.exports = { createApp };
