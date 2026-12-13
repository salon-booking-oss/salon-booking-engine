'use strict';
// LINE helpers: LIFF ID token verification (LINE Login) and push messages (Messaging API).
// Nothing here is needed for a plain WEB booking page; every function is a no-op without settings.

const VERIFY_URL = 'https://api.line.me/oauth2/v2.1/verify';
const PUSH_URL = 'https://api.line.me/v2/bot/message/push';
const REPLY_URL = 'https://api.line.me/v2/bot/message/reply';
const crypto = require('node:crypto');

// LINE webhook signature: base64(HMAC-SHA256(channel secret, raw body)). Compare in constant time.
function verifySignature(channelSecret, rawBody, signature) {
  if (!channelSecret || typeof signature !== 'string' || !signature) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', channelSecret).update(rawBody).digest('base64'));
  const got = Buffer.from(signature);
  return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}

function createLine({ loginChannelId = '', channelAccessToken = '', fetchImpl = globalThis.fetch, log = console } = {}) {
  // Verifies the ID token that liff.getIDToken() returned in the browser.
  // Returns the LINE user id (sub) or throws. Never trust a user id sent by the browser itself.
  async function verifyIdToken(idToken) {
    if (!loginChannelId) throw Object.assign(new Error('line_login_not_configured'), { code: 'line_login_not_configured' });
    if (typeof idToken !== 'string' || !idToken) throw Object.assign(new Error('line_id_token_missing'), { code: 'forbidden' });
    const res = await fetchImpl(VERIFY_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ id_token: idToken, client_id: loginChannelId }).toString()
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body.sub !== 'string') throw Object.assign(new Error('line_id_token_invalid'), { code: 'forbidden' });
    return { userId: body.sub, name: typeof body.name === 'string' ? body.name : null };
  }

  async function push(userId, text, { retryKey = null } = {}) {
    if (!channelAccessToken || !userId) return false;
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + channelAccessToken };
    if (retryKey) headers['X-Line-Retry-Key'] = String(retryKey);
    const res = await fetchImpl(PUSH_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: userId, messages: [{ type: 'text', text: text.slice(0, 5000) }] })
    });
    if (!res.ok) { log.error('LINE push failed', res.status); return false; }
    return true;
  }

  // Answers a webhook event (free, unlike push). The reply token is valid for a short time only.
  // buttons: quick-reply labels shown under the message (tapping one sends that text). At most 13, 20 characters each.
  async function reply(replyToken, text, buttons = []) {
    if (!channelAccessToken || !replyToken) return false;
    const message = { type: 'text', text: text.slice(0, 5000) };
    if (buttons.length) message.quickReply = { items: buttons.slice(0, 13).map(b => ({ type: 'action', action: { type: 'message', label: b.slice(0, 20), text: b } })) };
    const res = await fetchImpl(REPLY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + channelAccessToken },
      body: JSON.stringify({ replyToken, messages: [message] })
    });
    if (!res.ok) { log.error('LINE reply failed', res.status); return false; }
    return true;
  }

  return { enabled: { login: !!loginChannelId, push: !!channelAccessToken }, verifyIdToken, push, reply };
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

function ownerNoticeFor(event, { publicUrl = '' } = {}) {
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
  const who = `${c.name || ''} 様 ${c.phone || ''}（${how}）`;
  const head = `${md(r.start.date)} ${r.start.time} ${c.name || ''}様`;
  const base = String(publicUrl || '').trim().replace(/\/+$/, '');
  const adminLink = base ? `\n管理画面で開く：${base}/admin.html#r=${encodeURIComponent(r.id)}&d=${encodeURIComponent(r.start.date)}` : '';
  if (event.type === 'created') {
    const title = `新しい予約${r.status === 'pending' ? '・承認待ち' : ''}`;
    const holdLine = r.limitHold ? `\n${LIMIT_HOLD_NOTE}` : '';
    return { subject: `【${title}】${head}`, text: `【${title}】\n${when}\n${menuLine}${couponLine}\n${who}${r.note ? '\nご要望：' + r.note : ''}${holdLine}${adminLink}` };
  }
  if (event.type === 'rescheduled') {
    const p = event.previous;
    const before = p ? `変更前：${p.start.date} ${p.start.time}〜${p.end.time}\n` : '';
    return { subject: `【予約の変更】${head}`, text: `【予約の変更】\n${before}変更後：${when}\n${menuLine}${couponLine}\n${who}${adminLink}` };
  }
  if (event.type === 'cancelled') {
    const reason = event.cancelReason || r.cancelReason;
    if (reason === 'customer_withdrawn') {
      return {
        subject: `【リクエスト取り下げ】${head}`,
        text: `【リクエストが取り下げられました】\n${when}\n${menuLine}${couponLine}\n${who}${adminLink}`
      };
    }
    return { subject: `【キャンセル】${head}`, text: `【キャンセル】\n${when}\n${menuLine}${couponLine}\n${who}${adminLink}` };
  }
  return null;
}
// Text only (LINE).
const ownerMessageFor = (event, opts) => ownerNoticeFor(event, opts)?.text || null;

module.exports = { verifySignature, createLine, messageFor, ownerMessageFor, ownerNoticeFor };
