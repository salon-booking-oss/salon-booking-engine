'use strict';
// LINE helpers: LIFF ID token verification (LINE Login) and push messages (Messaging API).
// Nothing here is needed for a plain WEB booking page; every function is a no-op without settings.

const VERIFY_URL = 'https://api.line.me/oauth2/v2.1/verify';
const PUSH_URL = 'https://api.line.me/v2/bot/message/push';
const REPLY_URL = 'https://api.line.me/v2/bot/message/reply';
const PROFILE_URL = 'https://api.line.me/v2/bot/profile/';
const DEFAULT_TIMEOUT_MS = 10000;
const crypto = require('node:crypto');

// Fetch with AbortController timeout (also races with a timer in case a mock fetch ignores signal).
function fetchWithTimeout(fetchImpl, url, opts = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timer;
  const timeoutErr = Object.assign(new Error('LINE request timeout'), { name: 'AbortError', code: 'ETIMEDOUT' });
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutErr);
    }, ms);
  });
  const fetchPromise = Promise.resolve().then(() => fetchImpl(url, { ...opts, signal: controller.signal }));
  fetchPromise.catch(() => {});
  return Promise.race([fetchPromise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function isTimeoutError(err) {
  return !!(err && (err.name === 'AbortError' || err.code === 'ETIMEDOUT'));
}

// LINE webhook signature: base64(HMAC-SHA256(channel secret, raw body)). Compare in constant time.
function verifySignature(channelSecret, rawBody, signature) {
  if (!channelSecret || typeof signature !== 'string' || !signature) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', channelSecret).update(rawBody).digest('base64'));
  const got = Buffer.from(signature);
  return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}

function createLine({ loginChannelId = '', channelAccessToken = '', fetchImpl = globalThis.fetch, log = console, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  // Verifies the ID token that liff.getIDToken() returned in the browser.
  // Returns the LINE user id (sub) or throws. Never trust a user id sent by the browser itself.
  async function verifyIdToken(idToken) {
    if (!loginChannelId) throw Object.assign(new Error('line_login_not_configured'), { code: 'line_login_not_configured' });
    if (typeof idToken !== 'string' || !idToken) throw Object.assign(new Error('line_id_token_missing'), { code: 'forbidden' });
    const res = await fetchWithTimeout(fetchImpl, VERIFY_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ id_token: idToken, client_id: loginChannelId }).toString()
    }, timeoutMs);
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body.sub !== 'string') throw Object.assign(new Error('line_id_token_invalid'), { code: 'forbidden' });
    return { userId: body.sub, name: typeof body.name === 'string' ? body.name : null };
  }

  // Checks if userId has added the Official Account as a friend (and not blocked it).
  // Messaging API Get profile: 200 -> true, 404 -> false (not friend / blocked), other/error/timeout -> null (unknown).
  // Does not consume monthly message quota.
  async function isFriend(userId) {
    if (!channelAccessToken || !userId) return null;
    try {
      const res = await fetchWithTimeout(fetchImpl, PROFILE_URL + encodeURIComponent(String(userId)), {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + channelAccessToken }
      }, timeoutMs);
      if (res.status === 200) return true;
      if (res.status === 404) return false;
      return null;
    } catch (_) {
      return null;
    }
  }

  async function push(userId, text, { retryKey = null } = {}) {
    if (!channelAccessToken || !userId) return { ok: false, error: 'LINE push not configured' };
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + channelAccessToken };
    if (retryKey) headers['X-Line-Retry-Key'] = String(retryKey);
    try {
      const res = await fetchWithTimeout(fetchImpl, PUSH_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ to: userId, messages: [{ type: 'text', text: text.slice(0, 5000) }] })
      }, timeoutMs);
      if (!res.ok) { log.error('LINE push failed', res.status); return { ok: false, error: 'LINE push failed' }; }
      return { ok: true };
    } catch (err) {
      if (isTimeoutError(err)) {
        log.error('LINE push timeout');
        return { ok: false, error: 'LINE push timeout' };
      }
      log.error('LINE push failed', err.message);
      return { ok: false, error: err.message || 'LINE push failed' };
    }
  }

  // Answers a webhook event (free, unlike push). The reply token is valid for a short time only.
  // buttons: quick-reply labels shown under the message (tapping one sends that text). At most 13, 20 characters each.
  async function reply(replyToken, text, buttons = []) {
    if (!channelAccessToken || !replyToken) return false;
    const message = { type: 'text', text: text.slice(0, 5000) };
    if (buttons.length) message.quickReply = { items: buttons.slice(0, 13).map(b => ({ type: 'action', action: { type: 'message', label: b.slice(0, 20), text: b } })) };
    try {
      const res = await fetchWithTimeout(fetchImpl, REPLY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + channelAccessToken },
        body: JSON.stringify({ replyToken, messages: [message] })
      }, timeoutMs);
      if (!res.ok) { log.error('LINE reply failed', res.status); return false; }
      return true;
    } catch (err) {
      log.error(isTimeoutError(err) ? 'LINE reply timeout' : 'LINE reply failed', err.message);
      return false;
    }
  }

  return { enabled: { login: !!loginChannelId, push: !!channelAccessToken }, verifyIdToken, isFriend, push, reply };
}

// Text of the message sent after each committed change.
function messageFor(event, salonName) {
  const r = event.reservation;
  const when = `${r.start.date} ${r.start.time}`;
  const menus = (r.pricing?.items || []).map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name).join('、');
  const couponLine = r.pricing?.coupon ? `\nクーポン：${r.pricing.coupon.name}（−${r.pricing.coupon.amountYen.toLocaleString('ja-JP')}円）` : '';
  const price = r.pricing ? (r.pricing.total.minYen === r.pricing.total.maxYen ? `${r.pricing.total.minYen.toLocaleString('ja-JP')}円`
    : `${r.pricing.total.minYen.toLocaleString('ja-JP')}〜${r.pricing.total.maxYen.toLocaleString('ja-JP')}円`) : '';
  switch (event.type) {
    case 'created': return r.status === 'pending'
      ? `【${salonName}】ご予約リクエストを受け付けました。お店の確認後に確定します。\n${when}\n${menus}${couponLine}\n${price}`
      : `【${salonName}】ご予約が確定しました。\n${when}\n${menus}${couponLine}\n${price}`;
    case 'approved': case 'auto_confirmed': return `【${salonName}】ご予約が確定しました。\n${when}\n${menus}${couponLine}`;
    case 'rejected': return `【${salonName}】申し訳ありません。${when} のご予約はお受けできませんでした。`;
    case 'rescheduled': return `【${salonName}】ご予約の日時を変更しました。\n${when}\n${menus}${couponLine}`;
    case 'cancelled': return `【${salonName}】${when} のご予約をキャンセルしました。`;
    default: return null;
  }
}

// Notice sent to the owner (by e-mail or LINE, config "notify": {"owner"}) when a customer books, changes or cancels.
// Returns { subject, text } or null. Customer e-mail is intentionally omitted from the owner notice body.
// Shown to the owner when a booking went over the daily anti-abuse limit and waits for approval.
const LIMIT_HOLD_NOTE = '※1日の受付上限を超えたため、承認待ちにしています。内容を見て「承認する」か「お断りする」を選んでください。';
const NOT_FRIEND_NOTE = '※このお客様にはLINE通知が届きません（友だち未追加）';

function ownerNoticeFor(event, { publicUrl = '', customerLineNotFriend = false } = {}) {
  const r = event.reservation, c = r.customer || {};
  const md = d => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;
  const when = `${r.start.date} ${r.start.time}〜${r.end.time}`;
  const menus = (r.pricing?.items || []).map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name).join('、');
  const total = r.pricing?.total
    ? (r.pricing.total.minYen === r.pricing.total.maxYen
      ? `${r.pricing.total.minYen.toLocaleString('ja-JP')}円`
      : `${r.pricing.total.minYen.toLocaleString('ja-JP')}〜${r.pricing.total.maxYen.toLocaleString('ja-JP')}円（目安）`)
    : '';
  const menuLine = total ? `${menus}（${total}）` : menus;
  const couponLine = r.pricing?.coupon ? `\nクーポン：${r.pricing.coupon.name}（−${r.pricing.coupon.amountYen.toLocaleString('ja-JP')}円）` : '';
  const how = c.lineUserId ? (event.actor?.via === 'ai-reception' || event.actor?.staffId === 'ai-reception' ? 'LINE・AI受付' : 'LINE') : 'WEB';
  const who = `${c.name || ''} 様（${how}）`; // phone is left out: mail/LINE are not the place for it (admin screen has it)
  const head = `${md(r.start.date)} ${r.start.time} ${c.name || ''}様`;
  const base = String(publicUrl || '').trim().replace(/\/+$/, '');
  const adminLink = base ? `\n管理画面で開く：${base}/admin.html#r=${encodeURIComponent(r.id)}&d=${encodeURIComponent(r.start.date)}` : '';
  const notFriendLine = customerLineNotFriend ? `\n${NOT_FRIEND_NOTE}` : '';
  if (event.type === 'created') {
    const title = `新しい予約${r.status === 'pending' ? '・承認待ち' : ''}`;
    const holdLine = r.limitHold ? `\n${LIMIT_HOLD_NOTE}` : '';
    return { subject: `【${title}】${head}`, text: `【${title}】\n${when}\n${menuLine}${couponLine}\n${who}${r.note ? '\nご要望：' + r.note : ''}${holdLine}${notFriendLine}${adminLink}` };
  }
  if (event.type === 'rescheduled') {
    const p = event.previous;
    const before = p ? `変更前：${p.start.date} ${p.start.time}〜${p.end.time}\n` : '';
    return { subject: `【予約の変更】${head}`, text: `【予約の変更】\n${before}変更後：${when}\n${menuLine}${couponLine}\n${who}${notFriendLine}${adminLink}` };
  }
  if (event.type === 'cancelled') {
    const reason = event.cancelReason || r.cancelReason;
    if (reason === 'customer_withdrawn') {
      return {
        subject: `【リクエスト取り下げ】${head}`,
        text: `【リクエストが取り下げられました】\n${when}\n${menuLine}${couponLine}\n${who}${notFriendLine}${adminLink}`
      };
    }
    return { subject: `【キャンセル】${head}`, text: `【キャンセル】\n${when}\n${menuLine}${couponLine}\n${who}${notFriendLine}${adminLink}` };
  }
  return null;
}
// Text only (LINE).
const ownerMessageFor = (event, opts) => ownerNoticeFor(event, opts)?.text || null;

module.exports = { verifySignature, createLine, fetchWithTimeout, messageFor, ownerMessageFor, ownerNoticeFor };
