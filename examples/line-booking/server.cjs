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
const { createBookingService, createMemoryStore, createFirestoreStore, BookingError, maskPhone } = require('../../src/index.cjs');
const { createRetailService } = require('../../src/retail.cjs');
const { createLine, ownerNoticeFor, verifySignature } = require('./line.cjs');
const { createOwnerMailer, createMailer } = require('./mail.cjs');
const { createCustomerNotifier } = require('./customer-notify.cjs');
const { createNotificationQueue } = require('./notification-queue.cjs');
const { createAdminAuth, clientIpOf } = require('./admin-auth.cjs');
const { createReception, RECEPTION_ACTOR, RECEPTION_VIA, MAIN_BUTTONS } = require('../../src/ai/reception.cjs');
const { renderHomepage } = require('./homepage.cjs');
const { browserConfigScript, customerAvailability } = require('./public-api.cjs');
const { checkEnv } = require('./env-check.cjs');
const { exportBackup, backupFilename, BACKUP_INFO_PATH, BACKUP_COOLDOWN_MS } = require('../../scripts/backup-lib.cjs');

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

// For hosts without a file system (Cloudflare Workers, see examples/cloudflare): pass config (the salon's
// config.json as an object), store (e.g. createD1Store) and readPublicFile(rel) -> Promise<Uint8Array|string|null>.
function createApp({ env = process.env, fetchImpl = globalThis.fetch, now, log = console, firestoreDb = null, anthropicClient = null, aiClient = null, mailTransport = null, lineTimeoutMs = undefined, extension = undefined, config: configIn = null, store: storeIn = null, readPublicFile = null } = {}) {
  // Brackets / spaces pasted around keys and ids (「（ここにLIFF_ID）」 templates) are removed; odd values are explained.
  const checked = checkEnv(env);
  env = checked.env;
  for (const msg of [...checked.notices, ...checked.warnings]) (log.warn || log.error).call(log, msg);
  const config = configIn || JSON.parse(fs.readFileSync(path.resolve(__dirname, env.SALON_CONFIG || '../sample-salon/config.json'), 'utf8'));
  // FIRESTORE_ROOT set: save to Firestore (Cloud Run etc.). Otherwise: memory, optionally saved to DATA_FILE.
  const useFirestore = !storeIn && !!env.FIRESTORE_ROOT;
  let store;
  if (storeIn) store = storeIn;
  else if (useFirestore) {
    let db = firestoreDb;
    if (!db) {
      const { initializeApp, getApps } = require('firebase-admin/app'); // npm install firebase-admin
      const { getFirestore } = require('firebase-admin/firestore');
      if (!getApps().length) initializeApp();
      db = getFirestore();
    }
    store = createFirestoreStore({ db, root: env.FIRESTORE_ROOT });
  } else store = createMemoryStore();
  const dataFile = !storeIn && !useFirestore && env.DATA_FILE ? path.resolve(__dirname, env.DATA_FILE) : null;
  if (dataFile && fs.existsSync(dataFile)) store.load(JSON.parse(fs.readFileSync(dataFile, 'utf8')));
  const save = () => { if (dataFile) fs.writeFileSync(dataFile, JSON.stringify(store.dump(), null, 1), { mode: 0o600 }); };
  const line = createLine({
    loginChannelId: env.LINE_LOGIN_CHANNEL_ID,
    channelAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN,
    fetchImpl, log,
    ...(lineTimeoutMs !== undefined ? { timeoutMs: lineTimeoutMs } : {})
  });
  if (!env.CANCEL_SECRET || env.CANCEL_SECRET.length < 32) throw new Error('CANCEL_SECRET (32+ characters) is required. See .env.example');

  const publicUrl = (env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  let customerNotifier = { notifyEvent: async () => ({ sent: false, channel: 'none' }), sendReminder: async () => ({ sent: false, channel: 'none' }), channelFor: async () => 'none' };
  let sendOwnerNotice = async () => ({ sent: false, channel: 'none' });
  let notifQueue = null;

  // The salon's own rules and questions (optional): a CommonJS module, path relative to this file like SALON_CONFIG.
  const salonExtension = extension !== undefined ? extension
    : env.SALON_EXTENSION ? require(path.resolve(__dirname, env.SALON_EXTENSION)) : null;
  const svc = createBookingService({
    config, store, cancelSecret: env.CANCEL_SECRET, ...(now ? { now } : {}), extension: salonExtension,
    hooks: {
      // Runs after the booking is saved. A failure here never cancels the booking.
      onCommitted: async event => {
        const fromAi = event.actor?.via === RECEPTION_VIA || event.actor?.staffId === RECEPTION_ACTOR.staffId;
        const r = event.reservation;
        let customerLineNotFriend = false;
        try {
          const retryKey = crypto.randomUUID();
          const res = await customerNotifier.notifyEvent(event, { retryKey });
          if (res && res.error) {
            log.error('お客様への通知に失敗しました（予約はできています）:', res.error);
            if (notifQueue) {
              await notifQueue.recordFailure({
                id: retryKey, reservation: r, target: 'customer', type: event.type,
                channel: res.channel, error: res.error, actorKind: event.actor?.kind || null
              });
            }
          } else if (res && res.noDestination && notifQueue) {
            if (res.reason === 'line_not_friend') customerLineNotFriend = true;
            if (r?.source === 'customer' || (res.reason === 'line_not_friend' && !fromAi)) {
              await notifQueue.recordNoDestination({
                reservation: r, type: event.type, actorKind: event.actor?.kind || 'customer',
                reason: res.reason || null
              });
            }
          }
        } catch (err) {
          log.error('お客様への通知に失敗しました（予約はできています）:', err.message);
        }
        // The owner hears about every customer booking, change and cancellation (effective notify.owner).
        if (event.actor?.kind === 'customer' || fromAi) {
          const notice = ownerNoticeFor(event, { publicUrl, customerLineNotFriend });
          if (notice) {
            const retryKey = crypto.randomUUID();
            try {
              const res = await sendOwnerNotice(notice, { retryKey });
              if (res && res.error) {
                log.error('店主への通知に失敗しました（予約はできています）:', res.error);
                if (notifQueue) {
                  const previousStart = event.previous
                    ? { date: event.previous.start.date, time: event.previous.start.time, endTime: event.previous.end.time }
                    : null;
                  await notifQueue.recordFailure({
                    id: retryKey, reservation: r, target: 'owner', type: event.type,
                    channel: res.channel, error: res.error, actorKind: event.actor?.kind || 'customer',
                    fromAi, previousStart, customerLineNotFriend
                  });
                }
              }
            } catch (err) {
              log.error('店主への通知に失敗しました（予約はできています）:', err.message);
            }
          }
        }
      },
      onHookError: err => log.error('hook failed:', err.message)
    }
  });

  // 物販 (features.retail): catalog, photos and orders; notices are sent here in the server.
  const retail = svc.config.features.retail ? createRetailService({ config: svc.config, store, ...(now ? { now } : {}) }) : null;

  const startupWarnings = [];
  if (!publicUrl) startupWarnings.push('PUBLIC_URL が設定されていないため、通知にキャンセル用リンクや管理画面リンクは入りません');
  const adminAuth = createAdminAuth({ env, store, publicUrl, ...(now ? { now } : {}) });
  startupWarnings.push(...adminAuth.startupWarnings);

  // Customer notices: prepare mailer regardless of initial config so toggling ON in settings works without restart.
  const customerMailInit = createMailer({ env, transport: mailTransport, fromName: svc.config.salon.name, fetchImpl });
  const customerMailer = customerMailInit.mailer || null;
  if (svc.config.notify.customer.email && !customerMailer) {
    if (customerMailInit.noLibrary) startupWarnings.push('お客様へのメール通知はオフです。nodemailer が入っていません（npm install を実行してください）。予約は通常どおり受け付けます');
    else startupWarnings.push(`お客様へのメール通知はオフです。環境変数 ${customerMailInit.missing.join(', ')} を設定してください（Gmailのアドレスとアプリパスワード）。予約は通常どおり受け付けます`);
  }
  customerNotifier = createCustomerNotifier({
    config: svc.config,
    getConfig: () => svc.getEffectiveConfig(),
    line,
    mailer: customerMailer,
    getLineLink: uid => svc.getLineLink(uid),
    publicUrl,
    liffId: env.LIFF_ID || '',
    cancelTokenFor: svc.cancelTokenFor,
    reviewStopLinkFor: svc.reviewStopLinkFor,
    ...(now ? { now } : {})
  });

  // Owner notices: prepare both email and LINE senders so switching notify.owner in settings works without restart.
  const ownerMailInit = createOwnerMailer({ env, transport: mailTransport, fetchImpl });
  const ownerMailer = ownerMailInit.mailer || null;
  const ownerLineMissing = ['OWNER_LINE_USER_ID', 'LINE_CHANNEL_ACCESS_TOKEN'].filter(k => !env[k]);
  const ownerLineReady = !ownerLineMissing.length;
  const ownerMode = svc.config.notify.owner;
  if (ownerMode === 'email' && !ownerMailer) {
    if (ownerMailInit.noLibrary) startupWarnings.push('店主へのメール通知はオフです。nodemailer が入っていません（npm install を実行してください）。予約は通常どおり受け付けます');
    else startupWarnings.push(`店主へのメール通知はオフです。環境変数 ${ownerMailInit.missing.join(', ')} を設定してください（Gmailのアドレスとアプリパスワード）。予約は通常どおり受け付けます`);
  } else if (ownerMode === 'line' && !ownerLineReady) {
    startupWarnings.push(`店主へのLINE通知はオフです。環境変数 ${ownerLineMissing.join(', ')} を設定してください。予約は通常どおり受け付けます`);
  }
  sendOwnerNotice = async (n, { retryKey = null } = {}) => {
    const eff = await svc.getEffectiveConfig();
    const mode = eff.notify.owner;
    if (mode === 'none') return { sent: false, channel: 'none' };
    if (mode === 'email') {
      if (!ownerMailer) return { sent: false, channel: 'none' };
      try { await ownerMailer.send(n.subject, n.text); return { sent: true, channel: 'email' }; }
      catch (err) { return { sent: false, channel: 'email', error: err.message || 'email send failed' }; }
    }
    if (mode === 'line') {
      if (!ownerLineReady) return { sent: false, channel: 'none' };
      try {
        const pushed = await line.push(env.OWNER_LINE_USER_ID, n.text, { retryKey });
        const ok = typeof pushed === 'object' ? !!pushed?.ok : !!pushed;
        return ok ? { sent: true, channel: 'line' } : { sent: false, channel: 'line', error: (typeof pushed === 'object' && pushed?.error) || 'LINE push failed' };
      } catch (err) {
        return { sent: false, channel: 'line', error: err.message || 'LINE push failed' };
      }
    }
    return { sent: false, channel: 'none' };
  };

  notifQueue = createNotificationQueue({
    store, config: svc.config, svc, customerNotifier, sendOwnerNotice, publicUrl,
    ...(now ? { now } : {}), log
  });

  function logScheduledError(stepLabel, err, id = null) {
    const loc = id ? `工程：${stepLabel}、予約ID：${id}` : `工程：${stepLabel}`;
    log.error(`定期処理でエラー（${loc}）: ${err?.message || String(err)}`, err?.stack || '');
  }

  async function sendRetailOwnerNotice(order) {
    let outcome;
    try {
      const res = await sendOwnerNotice(retail.ownerNoticeFor(order, { publicUrl }), { retryKey: crypto.randomUUID() });
      outcome = res && res.sent ? 'sent' : res && res.error ? String(res.error) : 'none';
      if (res && res.error) log.error('物販の注文の店主通知に失敗しました（注文は受け付けています）:', res.error);
    } catch (err) {
      outcome = err.message || 'send_failed';
      log.error('物販の注文の店主通知に失敗しました（注文は受け付けています）:', outcome);
    }
    await retail.recordNotice(order.id, 'owner', outcome);
  }
  // 「ご用意できました」 to the customer (LINE push, once). Outcome: sent / not_friend / not_configured / failed.
  async function sendRetailReadyNotice(order) {
    let outcome = 'failed';
    try {
      if (!line.enabled.push) outcome = 'not_configured';
      else {
        const link = await svc.getLineLink(order.lineUserId);
        const friend = link && link.friend === false ? false : await line.isFriend(order.lineUserId);
        if (friend === false) outcome = 'not_friend';
        else {
          const h = crypto.createHash('sha256').update('retail-ready:' + order.id).digest('hex');
          const retryKey = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
          const out = await line.push(order.lineUserId, retail.readyMessageFor(order, svc.config.salon.name), { retryKey });
          outcome = out && out.ok ? 'sent' : 'failed';
        }
      }
    } catch (err) {
      log.error('物販の「ご用意できました」のLINEに失敗しました:', err.message);
    }
    await retail.recordNotice(order.id, 'ready', outcome);
    return outcome;
  }

  async function runScheduled() {
    const errors = [];
    let confirmed = [];
    try {
      confirmed = await svc.autoConfirmDue();
    } catch (err) {
      logScheduledError('自動確定', err);
      errors.push({ step: 'autoConfirm', message: String(err?.message || err) });
    }

    // Claim each reminder right before sending it: if this run stops partway (instance stopped, timeout),
    // the reminders not yet attempted stay unclaimed and the next run sends them.
    // Two kinds: the usual one (dayBefore) and the same-day one for customers whose カルテ asks for it (sameDay).
    const reminded = [], failed = [];
    for (const kind of ['dayBefore', 'sameDay']) {
      const field = kind === 'sameDay' ? 'sameDayReminder' : 'reminder';
      const kindOpt = kind === 'sameDay' ? { reminderKind: 'sameDay' } : {};
      let dueIds = [];
      try {
        dueIds = await svc.listDueReminders({ kind });
      } catch (err) {
        logScheduledError('リマインド', err);
        errors.push({ step: 'reminder', message: String(err?.message || err) });
      }
      for (const id of dueIds) {
        try {
          const r = await svc.claimReminder(id, { kind });
          if (!r) continue;
          const forKey = r[field].for;
          const retryKey = crypto.randomUUID();
          let res;
          try {
            res = await customerNotifier.sendReminder(r, { retryKey, sameDay: kind === 'sameDay' });
          } catch (sendErr) {
            res = { sent: false, channel: await customerNotifier.channelFor(r), error: sendErr?.message || 'send_failed' };
          }
          if (res.sent) {
            await svc.recordReminderResult(r.id, { forKey, sent: true, kind });
            reminded.push(r.id);
          } else if (res.error) {
            log.error('リマインド送信に失敗しました:', res.error);
            await svc.recordReminderResult(r.id, { forKey, sent: false, error: res.error, kind });
            await notifQueue.recordFailure({
              id: retryKey, reservation: r, target: 'customer', type: 'reminder',
              channel: res.channel, error: res.error, actorKind: 'system', reminderFor: forKey, ...kindOpt
            });
            failed.push(r.id);
          } else if (res.noDestination) {
            await svc.recordReminderResult(r.id, { forKey, skipped: true, kind });
            if (notifQueue && (r.source === 'customer' || res.reason === 'line_not_friend')) {
              await notifQueue.recordNoDestination({
                reservation: r, type: 'reminder', actorKind: 'system',
                reason: res.reason || null, reminderFor: forKey, ...kindOpt
              });
            }
          } else {
            await svc.recordReminderResult(r.id, { forKey, skipped: true, kind });
          }
        } catch (err) {
          logScheduledError('リマインド', err, id);
          errors.push({ step: 'reminder', id, message: String(err?.message || err) });
        }
      }
    }

    // 口コミ案内 (notify.reviewRequest): claimed one by one right before sending, like reminders.
    const reviewed = [], reviewFailed = [];
    let reviewScan = { due: [], stale: [] };
    try {
      reviewScan = await svc.scanReviewRequests();
    } catch (err) {
      logScheduledError('口コミ案内', err);
      errors.push({ step: 'reviewRequest', message: String(err?.message || err) });
    }
    for (const r of reviewScan.stale) {
      try { await notifQueue.recordStaleReviewRequest(r); } catch (err) {
        logScheduledError('口コミ案内', err, r.id);
        errors.push({ step: 'reviewRequest', id: r.id, message: String(err?.message || err) });
      }
    }
    for (const id of reviewScan.due) {
      try {
        const r = await svc.claimReviewRequest(id);
        if (!r || r.reviewRequest.skippedAt) continue;
        const retryKey = crypto.randomUUID();
        let res;
        try {
          res = await customerNotifier.sendReviewRequest(r, { retryKey });
        } catch (sendErr) {
          res = { sent: false, channel: await customerNotifier.channelFor(r), error: sendErr?.message || 'send_failed' };
        }
        if (res.sent) {
          await svc.recordReviewRequestResult(r.id, { sent: true });
          reviewed.push(r.id);
        } else if (res.error) {
          log.error('口コミ案内の送信に失敗しました:', res.error);
          await svc.recordReviewRequestResult(r.id, { sent: false, error: res.error });
          await notifQueue.recordFailure({
            id: retryKey, reservation: r, target: 'customer', type: 'review_request',
            channel: res.channel, error: res.error, actorKind: 'system'
          });
          reviewFailed.push(r.id);
        } else {
          // No route (not a LINE friend, e-mail off ...): nothing is sent and nothing is listed as unresolved.
          await svc.recordReviewRequestResult(r.id, { skipped: true, reason: res.reason || 'no_destination' });
        }
      } catch (err) {
        logScheduledError('口コミ案内', err, id);
        errors.push({ step: 'reviewRequest', id, message: String(err?.message || err) });
      }
    }

    let retryOut = { retried: 0, unresolved: 0, errors: 0, errorDetails: [] };
    try {
      retryOut = await notifQueue.retryDue();
      if (Array.isArray(retryOut.errorDetails) && retryOut.errorDetails.length) {
        errors.push(...retryOut.errorDetails);
      }
    } catch (err) {
      logScheduledError('再送', err);
      errors.push({ step: 'retry', message: String(err?.message || err) });
    }

    // カルテの保存期間 (config.karte.deleteAfterYears): once a day. Errors are logged; they are not counted per step.
    let retention = { ran: false, deleted: [], skipped: 0 };
    try {
      retention = await svc.purgeExpiredCustomers();
      if (retention.deleted.length) log.warn(`保存期間を過ぎたカルテを ${retention.deleted.length} 件削除しました`);
    } catch (err) {
      logScheduledError('カルテの保存期間', err);
      errors.push({ step: 'retention', message: String(err?.message || err) });
    }

    // 物販: owner notices of new orders that could not be sent yet.
    let retailNotices = 0;
    if (retail) {
      try {
        for (const id of await retail.listOwnerNoticesDue()) {
          const o = await retail.getOrder(id);
          if (o) { await sendRetailOwnerNotice(o); retailNotices++; }
        }
      } catch (err) {
        logScheduledError('物販の通知', err);
        errors.push({ step: 'retail', message: String(err?.message || err) });
      }
    }

    save();
    const errorsByStep = { autoConfirm: 0, reminder: 0, reviewRequest: 0, retry: 0, ...(retail ? { retail: 0 } : {}) };
    for (const e of errors) if (e.step in errorsByStep) errorsByStep[e.step]++;
    return {
      confirmed, reminded, failed, reviewed, reviewFailed, karteDeleted: retention.deleted.length, retailNotices,
      notificationsRetried: retryOut.retried,
      notificationsUnresolved: retryOut.unresolved,
      errors,
      errorCount: errors.length,
      errorsByStep
    };
  }

  // AI受付: availability check + lazy initialization so turning features.aiReception ON/OFF in settings works live.
  function checkAiAvailability() {
    const ai = svc.config.ai;
    const keyName = { anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', openai: 'OPENAI_API_KEY' }[ai.provider];
    const injected = aiClient || anthropicClient;
    const missing = [keyName, 'LINE_CHANNEL_SECRET', 'LINE_CHANNEL_ACCESS_TOKEN'].filter(k => !env[k] && !(k === keyName && injected));
    if (missing.length) {
      return { available: false, missing, reason: `環境変数 ${missing.join(', ')} が設定されていないため、AI受付をONにできません。` };
    }
    if (!injected && ai.provider === 'gemini' && env.GEMINI_VERTEX_PROJECT && !require('../../src/ai/gemini.cjs').VERTEX_PROJECT.test(env.GEMINI_VERTEX_PROJECT)) {
      return { available: false, missing: ['GEMINI_VERTEX_PROJECT'], reason: 'GEMINI_VERTEX_PROJECT が Google Cloud のプロジェクトIDの形ではないため、AI受付をONにできません。' };
    }
    if (!injected && ai.provider === 'anthropic') {
      try { require.resolve('@anthropic-ai/sdk'); }
      catch (_) { return { available: false, missing: ['@anthropic-ai/sdk'], reason: '@anthropic-ai/sdk が入っていないため、AI受付をONにできません。' }; }
    }
    return { available: true, missing: [], reason: null };
  }

  let reception = null;
  function ensureReception() {
    if (reception) return reception;
    const avail = checkAiAvailability();
    if (!avail.available) return null;
    const ai = svc.config.ai;
    const injected = aiClient || anthropicClient;
    let client = injected;
    if (!client && ai.provider === 'gemini') client = require('../../src/ai/gemini.cjs').createGeminiClient({ apiKey: env.GEMINI_API_KEY, vertexProject: env.GEMINI_VERTEX_PROJECT || null, fetchImpl });
    if (!client && ai.provider === 'openai') client = require('../../src/ai/openai.cjs').createOpenAIClient({ apiKey: env.OPENAI_API_KEY, fetchImpl });
    if (!client) {
      const Anthropic = require('@anthropic-ai/sdk'); // npm install
      client = new (Anthropic.default || Anthropic)({ apiKey: env.ANTHROPIC_API_KEY });
    }
    const model = { anthropic: env.ANTHROPIC_MODEL, gemini: env.GEMINI_MODEL, openai: env.OPENAI_MODEL }[ai.provider] || ai.model;
    reception = createReception({ service: svc, store, client, model, dailyLimitPerUser: ai.dailyLimitPerUser, dailyLimitTotal: ai.dailyLimitTotal,
      ...(now ? { now } : {}), log });
    return reception;
  }

  if (svc.config.features.aiReception) {
    const avail = checkAiAvailability();
    if (!avail.available) log.error(`AI受付はオフのままです。.env に ${avail.missing.join(', ')} を入れてください`);
    else ensureReception();
  }
  for (const w of startupWarnings) (log.warn || log.error).call(log, w);
  const readRaw = req => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 256 * 1024) { reject(new BookingError('payload_too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
  const AI_CHAT_GREETING = 'ご用件をどうぞ。下のボタンを押すか、メッセージを送ってください。';
  const AI_BUSY = '申し訳ありません、ただいま自動受付が混み合っています。少し時間をおいて、もう一度お送りください。';
  async function onLineEvent(ev, activeReception) {
    if (ev.type !== 'message' || ev.message?.type !== 'text' || ev.source?.type !== 'user' || !ev.source.userId) return;
    if (ev.deliveryContext?.isRedelivery && !ev.webhookEventId) return;
    const out = await activeReception.respond({ userId: ev.source.userId, text: ev.message.text, eventId: ev.webhookEventId || null });
    save();
    if (out) await line.reply(ev.replyToken, out.text, out.quickReply);
  }

  const PUBLIC = readPublicFile ? '' : path.join(__dirname, 'public');
  // Static files from readPublicFile (no file system): same paths and headers as the files in public/.
  const sendPublic = async (res, rel, extraHeaders = {}) => {
    const body = await readPublicFile(rel);
    if (body === null || body === undefined) return false;
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(rel)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', ...extraHeaders });
    res.end(body);
    return true;
  };
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const readBody = (req, limit = 32 * 1024) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new BookingError('payload_too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (_) { reject(new BookingError('invalid_json')); } });
    req.on('error', reject);
  });
  const bearerMatches = (req, token, minLen) => {
    const auth = req.headers.authorization || '';
    if (!token || token.length < minLen || !auth.startsWith('Bearer ')) return false;
    const got = auth.slice(7);
    const a = Buffer.from(crypto.createHash('sha256').update(token).digest()), b = Buffer.from(crypto.createHash('sha256').update(got).digest());
    return crypto.timingSafeEqual(a, b);
  };
  const isScheduler = req => bearerMatches(req, env.SCHEDULER_TOKEN, 32);
  const STATUS = { retail_disabled: 404, forbidden: 403, karte_disabled: 404, customer_not_found: 404, reservation_not_found: 404, request_id_reused: 409, payload_too_large: 413, transaction_contention: 503 };
  const CUSTOMER = { kind: 'customer' };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    let m;
    if (req.method === 'GET' && p === '/config.js') {
      // Values the browser may know. Never put tokens or secrets here.
      const effConfig = await svc.getEffectiveConfig();
      const liveAskEmail = effConfig.notify.customer.email && !!customerMailer;
      return send(res, 200, browserConfigScript(effConfig, { liffId: env.LIFF_ID, askEmail: liveAskEmail }), { 'Content-Type': 'text/javascript; charset=utf-8' });
    }
    if (req.method === 'POST' && p === '/api/line/webhook') {
      // LINE Messaging API webhook (follow/unfollow + AI受付). Only requests signed with the channel secret are accepted.
      const raw = await readRaw(req);
      if (!verifySignature(env.LINE_CHANNEL_SECRET, raw, req.headers['x-line-signature'])) return send(res, 401, { code: 'bad_signature' });
      let body; try { body = JSON.parse(raw.toString('utf8')); } catch (_) { return send(res, 400, { code: 'invalid_json' }); }
      const events = Array.isArray(body.events) ? body.events : [];
      // Record follow / unfollow even when AI受付 is OFF (never send a push on unfollow).
      for (const ev of events) {
        if ((ev.type === 'follow' || ev.type === 'unfollow') && ev.source?.type === 'user' && ev.source.userId) {
          try {
            await svc.setLineFriendship(ev.source.userId, ev.type === 'follow');
            save();
          } catch (err) {
            log.error('LINE follow/unfollow の記録でエラー:', err.message);
          }
        }
      }
      // ai.talk false: the AI answers only on the chat page (ai.html); talk messages are left to the salon.
      if (!svc.config.ai.talk) return send(res, 200, { ok: true, aiTalk: false });
      const effConfig = await svc.getEffectiveConfig();
      const activeReception = effConfig.features.aiReception ? ensureReception() : null;
      if (!activeReception) return send(res, 200, { ok: true, aiReception: false });
      for (const ev of events) {
        if (ev.type === 'follow' || ev.type === 'unfollow') continue;
        try { await onLineEvent(ev, activeReception); }
        catch (err) {
          log.error('AI受付でエラー:', err.status || '', err.message);
          if (ev.replyToken) await line.reply(ev.replyToken, AI_BUSY, MAIN_BUTTONS).catch(() => {});
        }
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/ai/chat') {
      // AI受付 on the chat page (ai.html in LIFF): same reception as the LINE talk; the user id comes only from the verified ID token.
      const body = await readBody(req);
      const effConfig = await svc.getEffectiveConfig();
      const activeReception = effConfig.features.aiReception ? ensureReception() : null;
      if (!activeReception) return send(res, 200, { ok: false, code: 'ai_off' });
      const who = await line.verifyIdToken(body.lineIdToken);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) return send(res, 200, { ok: true, text: AI_CHAT_GREETING, quickReply: MAIN_BUTTONS });
      if (text.length > 500) return send(res, 400, { ok: false, code: 'too_long', message: '500文字以内でお送りください' });
      try {
        const out = await activeReception.respond({ userId: who.userId, text, eventId: null });
        save();
        return send(res, 200, out ? { ok: true, text: out.text, quickReply: out.quickReply || [] } : { ok: true, text: '', quickReply: MAIN_BUTTONS });
      } catch (err) {
        log.error('AI受付（チャット画面）でエラー:', err.status || '', err.message);
        return send(res, 503, { ok: false, code: 'ai_busy', text: AI_BUSY, quickReply: MAIN_BUTTONS });
      }
    }
    if (req.method === 'POST' && p === '/api/line/me') {
      const body = await readBody(req);
      const who = await line.verifyIdToken(body.lineIdToken);
      const link = await svc.getLineLink(who.userId);
      if (!link || !link.name || !link.phone) return send(res, 200, { linked: false });
      return send(res, 200, { linked: true, name: link.name, phone: maskPhone(link.phone) });
    }
    if (req.method === 'POST' && p === '/api/line/my-reservations') {
      const body = await readBody(req);
      const who = await line.verifyIdToken(body.lineIdToken);
      const [reservations, link] = await Promise.all([svc.listLineReservations(who.userId), svc.getLineLink(who.userId)]);
      return send(res, 200, { reservations, linked: !!(link && link.name && link.phone) });
    }
    if (req.method === 'POST' && p === '/api/line/unlink') {
      const body = await readBody(req);
      const who = await line.verifyIdToken(body.lineIdToken);
      const out = await svc.unlinkLine(who.userId);
      save();
      return send(res, 200, out);
    }
    if (req.method === 'POST' && (m = p.match(/^\/api\/line\/my-reservations\/([\w-]+)\/cancel$/))) {
      const body = await readBody(req);
      const who = await line.verifyIdToken(body.lineIdToken);
      const out = await svc.cancel({
        requestId: body.requestId,
        reservationId: m[1],
        lineUserId: who.userId,
        ...(body.expectedStatus ? { expectedStatus: body.expectedStatus } : {})
      }, CUSTOMER);
      save();
      return send(res, out.ok ? 200 : 409, out);
    }
    if (req.method === 'GET' && p === '/api/menus') {
      const effEval = await svc.getEffectiveEvaluator();
      return send(res, 200, { salon: config.salon.name, menus: effEval.listMenus(), coupons: effEval.listCoupons(), questions: effEval.listQuestions() });
    }
    if (req.method === 'GET' && p === '/api/availability') {
      const menuIds = (url.searchParams.get('menuIds') || '').split(',').filter(Boolean);
      const variants = Object.fromEntries((url.searchParams.get('variants') || '').split(',').filter(Boolean).map(kv => kv.split(':')));
      const couponId = url.searchParams.get('couponId') || null;
      const answers = Object.fromEntries((url.searchParams.get('answers') || '').split(',').filter(Boolean).map(kv => kv.split(':')));
      const days = await svc.availability({ menuIds, variants, couponId, answers, startDate: url.searchParams.get('startDate'), days: Number(url.searchParams.get('days') || 7) }, CUSTOMER);
      const firstDay = Object.values(days)[0];
      if (firstDay?.reasons?.some(r => r.code === 'menu_hidden')) {
        return send(res, 400, { ok: false, code: 'menu_hidden', message: '選べないメニューです', reasons: firstDay.reasons });
      }
      return send(res, 200, customerAvailability(days));
    }
    if (req.method === 'POST' && p === '/api/reservations') {
      const body = await readBody(req);
      let customer = body.customer && typeof body.customer === 'object' ? { ...body.customer } : {};
      if (body.lineIdToken) {
        // LINE: the user id comes only from the verified ID token.
        const who = await line.verifyIdToken(body.lineIdToken);
        customer = { ...customer, lineUserId: who.userId };
      } else {
        delete customer.lineUserId;
        const effConfig = await svc.getEffectiveConfig();
        const liveAskEmail = effConfig.notify.customer.email && !!customerMailer;
        if (liveAskEmail && !(typeof customer.email === 'string' && customer.email.trim())) {
          return send(res, 400, { ok: false, code: 'email_required' });
        }
      }
      const answers = body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers) ? body.answers : undefined;
      const out = await svc.create({ requestId: body.requestId, menuIds: body.menuIds, variants: body.variants, couponId: body.couponId || null, ...(answers ? { answers } : {}), date: body.date, time: body.time, customer, note: body.note }, CUSTOMER);
      save();
      if (!out.ok) {
        if (out.code === 'daily_limit_reached') return send(res, 429, { ok: false, code: 'daily_limit_reached' });
        const reasons = out.evaluation?.reasons || [];
        const unselectable = reasons.some(r => r.code === 'menu_hidden' || r.code === 'menu_not_bookable_online' || r.code === 'unknown_menu');
        return send(res, 409, { ok: false, code: out.code, reasons, ...(unselectable ? { message: '選べないメニューです' } : {}) });
      }
      const base = (env.PUBLIC_URL || ('https://' + req.headers.host)).replace(/\/$/, '');
      return send(res, 200, { ok: true, reservation: out.reservation,
        cancelUrl: `${base}/cancel.html#id=${encodeURIComponent(out.reservation.id)}&token=${encodeURIComponent(out.cancelToken)}` });
    }
    if (req.method === 'GET' && (m = p.match(/^\/api\/reservations\/([\w-]+)$/))) {
      const r = await svc.getReservation(m[1], CUSTOMER, req.headers['x-cancel-token']);
      return r ? send(res, 200, r) : send(res, 404, { code: 'reservation_not_found' });
    }
    if (req.method === 'POST' && (m = p.match(/^\/api\/reservations\/([\w-]+)\/cancel$/))) {
      const body = await readBody(req);
      const out = await svc.cancel({
        requestId: body.requestId,
        reservationId: m[1],
        cancelToken: body.cancelToken,
        ...(body.expectedStatus ? { expectedStatus: body.expectedStatus } : {})
      }, CUSTOMER);
      save();
      return send(res, out.ok ? 200 : 409, out);
    }
    // 口コミ案内の「今後不要」: the signed link from the e-mail (review-stop.html posts it here).
    if (req.method === 'POST' && p === '/api/review-request/stop') {
      const body = await readBody(req);
      const out = await svc.stopReviewRequests({ k: body.k, s: body.s });
      if (out.ok) save();
      return send(res, out.ok ? 200 : 400, out);
    }
    // 物販 (features.retail): the LINE shop page (shop.html). Ordering needs a verified LINE login with a LINE link.
    if (p.startsWith('/api/retail/')) {
      if (!retail) return send(res, 404, { ok: false, code: 'retail_disabled' });
      if (req.method === 'GET' && p === '/api/retail/catalog') return send(res, 200, await retail.catalogForCustomer());
      if (req.method === 'GET' && (m = p.match(/^\/api\/retail\/images\/(p[0-9a-f]{12})$/))) {
        const img = await retail.getImage(m[1], { forCustomer: true });
        if (!img) return send(res, 404, { code: 'not_found' });
        const fixed = url.searchParams.get('v') === img.version;
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff',
          'Cache-Control': fixed ? 'public, max-age=31536000, immutable' : 'public, max-age=300' });
        return res.end(img.bytes);
      }
      if (req.method === 'POST' && p === '/api/retail/orders') {
        const body = await readBody(req);
        const who = await line.verifyIdToken(body.lineIdToken);
        const link = await svc.getLineLink(who.userId);
        const out = await retail.placeOrder({ lineUserId: who.userId, link, requestId: body.requestId, items: body.items,
          pickup: body.pickup, payment: body.payment, ...(Number.isSafeInteger(body.expectedTotalYen) ? { expectedTotalYen: body.expectedTotalYen } : {}) });
        if (out.ok && out.created) await sendRetailOwnerNotice(out.order);
        save();
        if (!out.ok) return send(res, out.code === 'retail_daily_limit' ? 429 : 409, out);
        return send(res, 200, { ok: true, order: retail.publicOrder(out.order) });
      }
      if (req.method === 'POST' && p === '/api/retail/my-orders') {
        const body = await readBody(req);
        const who = await line.verifyIdToken(body.lineIdToken);
        const link = await svc.getLineLink(who.userId);
        return send(res, 200, { linked: !!(link && link.name && link.phone), orders: await retail.myOrders(who.userId) });
      }
      return send(res, 404, { code: 'not_found' });
    }
    if (req.method === 'POST' && p === '/api/cron/run-scheduled') {
      if (!isScheduler(req)) return send(res, 401, { code: 'unauthorized' });
      const r = await runScheduled();
      return send(res, 200, {
        autoConfirmed: r.confirmed.length,
        remindersSent: r.reminded.length,
        remindersFailed: r.failed.length,
        reviewRequestsSent: r.reviewed.length,
        reviewRequestsFailed: r.reviewFailed.length,
        notificationsRetried: r.notificationsRetried,
        notificationsUnresolved: r.notificationsUnresolved,
        errors: r.errorCount,
        errorsByStep: r.errorsByStep
      });
    }
    if (p.startsWith('/api/admin/')) {
      if (req.method === 'GET' && p === '/api/admin/login-mode') {
        return send(res, 200, { passwordEnabled: adminAuth.passwordEnabled });
      }
      if (req.method === 'POST' && p === '/api/admin/login') {
        const body = await readBody(req);
        const out = await adminAuth.login({ password: body.password, userAgent: req.headers['user-agent'], ip: clientIpOf(req) });
        if (out.wrote) save();
        if (out.ok) return send(res, 200, { ok: true }, { 'Set-Cookie': out.setCookie });
        const headers = out.retryAfterSec ? { 'Retry-After': String(out.retryAfterSec) } : {};
        return send(res, out.status, { ok: false, code: out.code, message: out.message }, headers);
      }
      const isLogout = req.method === 'POST' && p === '/api/admin/logout';
      const auth = await adminAuth.authenticate(req, { skipTouch: isLogout });
      if (!auth.ok) return send(res, auth.status, { ok: false, code: auth.code });
      if (auth.wrote) save();
      const sendAdmin = (status, body, headers = {}) => send(
        res, status, body,
        auth.setCookie && !headers['Set-Cookie'] ? { 'Set-Cookie': auth.setCookie, ...headers } : headers
      );
      if (isLogout) {
        const out = await adminAuth.logout(auth.sessionId);
        if (out.wrote) save();
        return send(res, 200, { ok: true }, { 'Set-Cookie': out.setCookie });
      }
      if (req.method === 'GET' && p === '/api/admin/sessions') {
        return sendAdmin(200, await adminAuth.listSessions(auth.sessionId));
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/revoke$/))) {
        const out = await adminAuth.revokeSession(m[1], auth.sessionId);
        if (out.wrote) save();
        return sendAdmin(out.status, out.ok ? { ok: true } : { ok: false, code: out.code }, out.setCookie ? { 'Set-Cookie': out.setCookie } : {});
      }
      const STAFF = { kind: 'store', staffId: 'admin' };
      if (req.method === 'GET' && p === '/api/admin/features') {
        const effConfig = await svc.getEffectiveConfig();
        return sendAdmin(200, { ...effConfig.features, aiReceptionRunning: !!(effConfig.features.aiReception && ensureReception()), lineMessage: !!(effConfig.features.karte && line.enabled.push) });
      }
      const readBackupInfo = async () => {
        const d = await store.get(BACKUP_INFO_PATH);
        return { lastDownloadedAt: d.exists && d.data && typeof d.data.lastDownloadedAt === 'string' ? d.data.lastDownloadedAt : null };
      };
      if (req.method === 'GET' && p === '/api/admin/settings') {
        const [data, backupInfo] = await Promise.all([svc.getSettings(STAFF), readBackupInfo()]);
        return sendAdmin(200, {
          ...data,
          backupInfo,
          aiAvailability: checkAiAvailability(),
          channelStatus: {
            customerEmailReady: !!customerMailer,
            customerLineReady: !!line.enabled?.push,
            ownerEmailReady: !!ownerMailer,
            ownerLineReady
          }
        });
      }
      if (req.method === 'GET' && p === '/api/admin/backup') {
        if (auth.via === 'cookie' && !adminAuth.sameOriginAllowed(req)) {
          return sendAdmin(403, { ok: false, code: 'invalid_origin' });
        }
        const nowDate = now ? now() : new Date();
        const nowMs = nowDate.getTime();
        const nowIso = nowDate.toISOString();
        const gate = await store.runTransaction(async tx => {
          const cur = await tx.get(BACKUP_INFO_PATH);
          const lastMs = cur.exists && cur.data?.lastDownloadedAt ? Date.parse(cur.data.lastDownloadedAt) : 0;
          if (Number.isFinite(lastMs) && lastMs > 0 && (nowMs - lastMs) < BACKUP_COOLDOWN_MS) {
            const retryAfterSec = Math.max(1, Math.ceil((BACKUP_COOLDOWN_MS - (nowMs - lastMs)) / 1000));
            return { limited: true, retryAfterSec };
          }
          tx.set(BACKUP_INFO_PATH, { lastDownloadedAt: nowIso });
          return { limited: false };
        });
        if (gate.limited) {
          return sendAdmin(429, {
            ok: false,
            code: 'backup_rate_limited',
            message: 'バックアップは1分に1回までです。少し待ってからもう一度お試しください。',
            retryAfterSec: gate.retryAfterSec
          }, { 'Retry-After': String(gate.retryAfterSec) });
        }
        const backup = await exportBackup({ store, root: env.FIRESTORE_ROOT || '', now: () => nowDate, env });
        const filename = backupFilename(nowDate, svc.config.salon.timeZone, 'salon-backup');
        save();
        return sendAdmin(200, JSON.stringify(backup, null, 2), {
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store'
        });
      }
      if (req.method === 'POST' && p === '/api/admin/settings/preview-business-hours') {
        const out = await svc.previewBusinessHoursChange(await readBody(req), STAFF);
        return sendAdmin(200, out);
      }
      if (req.method === 'POST' && p === '/api/admin/settings') {
        const out = await svc.updateSettings({ ...(await readBody(req)), aiAvailability: checkAiAvailability() }, STAFF);
        if (out.ok) save();
        const backupInfo = out.ok ? await readBackupInfo() : null;
        return sendAdmin(out.ok ? 200 : 409, out.ok ? {
          ...out,
          settings: {
            ...out.settings,
            backupInfo,
            aiAvailability: checkAiAvailability(),
            channelStatus: {
              customerEmailReady: !!customerMailer,
              customerLineReady: !!line.enabled?.push,
              ownerEmailReady: !!ownerMailer,
              ownerLineReady
            }
          }
        } : out);
      }
      if (req.method === 'GET' && p === '/api/admin/customers/delete/search') {
        const limitParam = url.searchParams.get('limit');
        return sendAdmin(200, await svc.searchReservationsForDeletion({
          query: url.searchParams.get('q') || '',
          ...(limitParam !== null ? { limit: Number(limitParam) } : {})
        }, STAFF));
      }
      if (req.method === 'POST' && p === '/api/admin/customers/delete/preview') {
        const out = await svc.previewCustomerDeletion(await readBody(req), STAFF);
        return sendAdmin(out.ok ? 200 : 409, out);
      }
      if (req.method === 'POST' && p === '/api/admin/customers/delete') {
        let out;
        try {
          out = await svc.deleteCustomerData(await readBody(req), STAFF);
        } finally {
          save();
        }
        return sendAdmin(out.ok ? 200 : 409, out);
      }
      if (req.method === 'GET' && p === '/api/admin/customers') {
        const limitParam = url.searchParams.get('limit');
        const offsetParam = url.searchParams.get('offset');
        return sendAdmin(200, await svc.searchCustomers({
          query: url.searchParams.get('q') || '',
          ...(limitParam !== null ? { limit: Number(limitParam) } : {}),
          ...(offsetParam !== null ? { offset: Number(offsetParam) } : {})
        }, STAFF));
      }
      if (req.method === 'POST' && p === '/api/admin/customers') {
        const out = await svc.createCustomer(await readBody(req), STAFF); save();
        return sendAdmin(out.ok ? 200 : 409, out);
      }
      if (req.method === 'GET' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)$/))) {
        const c = await svc.getCustomer(m[1], STAFF);
        return c ? sendAdmin(200, c) : sendAdmin(404, { code: 'customer_not_found' });
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/notes$/))) {
        const out = await svc.addCustomerNote({ ...(await readBody(req)), customerId: m[1] }, STAFF); save();
        return sendAdmin(200, out);
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/profile$/))) {
        const out = await svc.setCustomerProfileNote({ ...(await readBody(req)), customerId: m[1] }, STAFF); save();
        return sendAdmin(out.ok ? 200 : 409, out);
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/visits\/([\w-]+)$/))) {
        const out = await svc.setCustomerVisitRecord({ ...(await readBody(req)), customerId: m[1], reservationId: m[2] }, STAFF); save();
        return sendAdmin(out.ok ? 200 : 409, out);
      }
      // カルテからLINEで個別メッセージ (push; uses the Official Account's monthly message quota).
      // Not sent when the customer has no LINE link, has not added / has blocked the Official Account, or LINE is not set up.
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/line-message$/))) {
        const body = await readBody(req);
        const prep = await svc.prepareCustomerLineMessage({ customerId: m[1], text: body.text, requestId: body.requestId }, STAFF);
        if (!prep.ok) return sendAdmin(409, prep);
        if (prep.alreadySent) return sendAdmin(200, { ok: true, sent: true, duplicate: true });
        if (!line.enabled.push) return sendAdmin(409, { ok: false, code: 'line_push_not_configured' });
        const link = await svc.getLineLink(prep.lineUserId);
        let friend = link && link.friend === false ? false : await line.isFriend(prep.lineUserId);
        if (friend === false) return sendAdmin(409, { ok: false, code: 'line_not_friend' });
        // X-Line-Retry-Key must be a UUID: derive it from the requestId so a resent click is not delivered twice.
        const h = crypto.createHash('sha256').update('line-message:' + m[1] + ':' + prep.requestId).digest('hex');
        const retryKey = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
        const out = await line.push(prep.lineUserId, prep.text, { retryKey });
        await svc.recordCustomerLineMessage({ customerId: m[1], text: prep.text, requestId: prep.requestId, ok: out.ok, error: out.error }, STAFF);
        save();
        return out.ok ? sendAdmin(200, { ok: true, sent: true }) : sendAdmin(409, { ok: false, code: 'line_send_failed' });
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/dismiss-suggestion$/))) {
        const out = await svc.dismissMergeSuggestion({ ...(await readBody(req)), customerId: m[1] }, STAFF); save();
        return sendAdmin(out.ok ? 200 : 409, out);
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/merge$/))) {
        const out = await svc.mergeCustomers({ ...(await readBody(req)), targetId: m[1] }, STAFF); save();
        return sendAdmin(out.ok ? 200 : 409, out);
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/delete$/))) {
        const out = await svc.deleteCustomer({ ...(await readBody(req)), customerId: m[1] }, STAFF); save();
        return sendAdmin(out.ok ? 200 : 409, out);
      }
      if (req.method === 'GET' && p === '/api/admin/business-days') {
        const [days, effConfig, effEval] = await Promise.all([
          svc.listBusinessDays({ from: url.searchParams.get('from'), to: url.searchParams.get('to') }, STAFF),
          svc.getEffectiveConfig(),
          svc.getEffectiveEvaluator()
        ]);
        return sendAdmin(200, {
          days,
          admin: svc.config.admin,
          slotMinutes: svc.config.booking.slotMinutes,
          timeZone: svc.config.salon.timeZone,
          salonName: svc.config.salon.name,
          menus: effEval.listMenus({ includeOffline: true }),
          allMenus: effEval.listMenus({ includeOffline: true, includeHidden: true }),
          coupons: effEval.listCoupons({ includeOffline: true }),
          questions: effEval.listQuestions(),
          cancelReasons: effConfig.booking.cancelReasons || [],
          reviewRequestOn: effConfig.notify.reviewRequest.links.length > 0
        });
      }
      if (req.method === 'GET' && p === '/api/admin/reservations') {
        return sendAdmin(200, await svc.listReservations({ from: url.searchParams.get('from'), to: url.searchParams.get('to'), includeInactive: url.searchParams.get('includeInactive') === '1' }, STAFF));
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/reservations\/([\w-]+)\/(approve|reject|cancel|reschedule)$/))) {
        const body = await readBody(req);
        const out = await svc[m[2]]({ ...body, reservationId: m[1] }, STAFF);
        save();
        return sendAdmin(out.ok ? 200 : 409, out);
      }
      if (req.method === 'POST' && p === '/api/admin/reservations') {
        const out = await svc.create(await readBody(req), STAFF); save();
        return sendAdmin(out.ok ? 200 : 409, out);
      }
      if (req.method === 'POST' && p === '/api/admin/special-days') {
        const body = await readBody(req); const days = await svc.setSpecialDay(body, STAFF); save();
        return sendAdmin(200, days);
      }
      if (req.method === 'GET' && p === '/api/admin/notifications') {
        return sendAdmin(200, await notifQueue.list({ status: url.searchParams.get('status') || 'open' }));
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/notifications\/([\w-]+)\/resend$/))) {
        const out = await notifQueue.resend(m[1]); save();
        return sendAdmin(out.status, out);
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/notifications\/([\w-]+)\/dismiss$/))) {
        const out = await notifQueue.dismiss(m[1]); save();
        return sendAdmin(out.status, out);
      }
      // 物販 (features.retail): products, photos, open/closed and orders.
      if (p.startsWith('/api/admin/retail/')) {
        if (!retail) return sendAdmin(404, { ok: false, code: 'retail_disabled' });
        if (req.method === 'GET' && p === '/api/admin/retail/catalog') return sendAdmin(200, { ...(await retail.getCatalogForStore()), linePushReady: line.enabled.push });
        if (req.method === 'POST' && p === '/api/admin/retail/catalog') {
          const body = await readBody(req, 64 * 1024);
          const out = await retail.saveCatalog({ products: body.products, expectedRevision: body.expectedRevision }); save();
          return sendAdmin(out.ok ? 200 : 409, out);
        }
        if (req.method === 'POST' && p === '/api/admin/retail/open') {
          const out = await retail.setOpen((await readBody(req)).open); save();
          return sendAdmin(200, out);
        }
        if ((m = p.match(/^\/api\/admin\/retail\/images\/(p[0-9a-f]{12})$/))) {
          if (req.method === 'POST') {
            const body = await readBody(req, 320 * 1024);
            const out = await retail.saveImage({ productId: m[1], dataUrl: body.dataUrl === null ? null : body.dataUrl }); save();
            return sendAdmin(out.ok ? 200 : 409, out);
          }
          if (req.method === 'GET') {
            const img = await retail.getImage(m[1]);
            if (!img) return sendAdmin(404, { code: 'not_found' });
            res.writeHead(200, { 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=300',
              ...(auth.setCookie ? { 'Set-Cookie': auth.setCookie } : {}) });
            return res.end(img.bytes);
          }
        }
        if (req.method === 'GET' && p === '/api/admin/retail/orders') {
          return sendAdmin(200, { orders: await retail.listOrdersForStore({ includeClosed: url.searchParams.get('closed') === '1' }) });
        }
        if (req.method === 'POST' && (m = p.match(/^\/api\/admin\/retail\/orders\/(RO\d{8}[0-9a-f]{10})\/state$/))) {
          const body = await readBody(req);
          const out = await retail.updateOrderState({ orderId: m[1], state: body.state, expectedRevision: body.expectedRevision });
          let readyNotice = null;
          if (out.ok && out.readyNoticeDue) readyNotice = await sendRetailReadyNotice(out.raw);
          save();
          if (!out.ok) return sendAdmin(409, out);
          const fresh = await retail.getOrder(m[1]);
          return sendAdmin(200, { ok: true, order: fresh ? retail.storeOrder(fresh) : out.order, readyNotice });
        }
        return sendAdmin(404, { code: 'not_found' });
      }
      if (req.method === 'POST' && p === '/api/admin/auto-confirm') { const ids = await svc.autoConfirmDue(); save(); return sendAdmin(200, { confirmed: ids }); }
      if (req.method === 'POST' && p === '/api/admin/run-scheduled') return sendAdmin(200, await runScheduled());
      return sendAdmin(404, { code: 'not_found' });
    }
    if (req.method === 'GET' && p === '/' && svc.config.features.homepage) {
      // A hand-made public/home.html wins; otherwise the page is built from the config.
      if (readPublicFile && await sendPublic(res, 'home.html')) return;
      const custom = path.join(PUBLIC, 'home.html');
      if (!readPublicFile && fs.existsSync(custom)) { res.writeHead(200, { 'Content-Type': TYPES['.html'], 'X-Content-Type-Options': 'nosniff' }); return fs.createReadStream(custom).pipe(res); }
      const sd = await store.get('settings/specialDays');
      const effConfig = await svc.getEffectiveConfig();
      const html = renderHomepage(effConfig, { specialDays: sd.exists ? sd.data.days : {}, liffId: env.LIFF_ID || '', ...(now ? { now: now() } : {}) });
      res.writeHead(200, { 'Content-Type': TYPES['.html'], 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=300' });
      return res.end(html);
    }
    if (req.method === 'GET') {
      // Reject path traversal before URL normalization and after percent-decoding (e.g. /booking.html/../server.cjs).
      const rawPath = String(req.url || '/').split(/[?#]/, 1)[0];
      let decodedRaw;
      try { decodedRaw = decodeURIComponent(rawPath); } catch (_) { return send(res, 404, { code: 'not_found' }); }
      if (decodedRaw.includes('\0') || decodedRaw.includes('\\') || decodedRaw.split('/').includes('..')) {
        return send(res, 404, { code: 'not_found' });
      }
      // The booking page answers at /booking.html (use this as the LIFF endpoint URL) and, without a homepage, at / too.
      // LIFF sub-paths (e.g. /booking.html/mypage.html, /booking.html/style.css) map to files inside public/.
      let rel;
      if (p === '/' || p === '/booking.html') rel = 'index.html';
      else if (p === '/booking.html/ai' || p === '/booking.html/ai/') rel = 'ai.html'; // LIFF URL …/ai (e.g. from a rich menu)
      else if (p.startsWith('/booking.html/')) rel = p.slice('/booking.html/'.length);
      else rel = p.replace(/^\/+/, '');
      try { rel = decodeURIComponent(rel); } catch (_) { return send(res, 404, { code: 'not_found' }); }
      if (!rel || rel.startsWith('/') || rel.includes('\0') || rel.includes('\\') || rel.split('/').includes('..')) {
        return send(res, 404, { code: 'not_found' });
      }
      if (readPublicFile) return (await sendPublic(res, rel)) ? undefined : send(res, 404, { code: 'not_found' });
      const file = path.resolve(PUBLIC, rel);
      if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { code: 'not_found' });
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
      return fs.createReadStream(file).pipe(res);
    }
    return send(res, 404, { code: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(err => {
      if (err instanceof BookingError || err.code === 'forbidden') {
        return send(res, STATUS[err.code] || 400, {
          ok: false,
          code: err.code,
          ...(typeof err.details === 'string' ? { message: err.details } : {})
        });
      }
      log.error(err);
      send(res, 500, { ok: false, code: 'internal_error' });
    });
  });
  return { server, svc, store, reception, runScheduled };
}

if (require.main === module) {
  loadEnv(path.join(__dirname, '.env'));
  const { server, runScheduled } = createApp();
  const port = Number(process.env.PORT || 8080);
  const rawInterval = process.env.SCHEDULER_INTERVAL_MINUTES;
  const intervalMin = rawInterval === undefined || rawInterval === '' ? 0 : Number(rawInterval);
  if (Number.isFinite(intervalMin) && intervalMin > 0) {
    const timer = setInterval(() => {
      runScheduled().catch(err => console.error('定期処理でエラー（工程：全般）:', err.message, err.stack || ''));
    }, intervalMin * 60 * 1000);
    if (timer.unref) timer.unref();
  }
  server.listen(port, () => console.log(`booking server: http://localhost:${port}`));
}

module.exports = { createApp };
