'use strict';
// LINE helpers: LIFF ID token verification (LINE Login) and push messages (Messaging API).
// Nothing here is needed for a plain WEB booking page; every function is a no-op without settings.

const VERIFY_URL = 'https://api.line.me/oauth2/v2.1/verify';
const PUSH_URL = 'https://api.line.me/v2/bot/message/push';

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

  async function push(userId, text) {
    if (!channelAccessToken || !userId) return false;
    const res = await fetchImpl(PUSH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + channelAccessToken },
      body: JSON.stringify({ to: userId, messages: [{ type: 'text', text: text.slice(0, 5000) }] })
    });
    if (!res.ok) { log.error('LINE push failed', res.status); return false; }
    return true;
  }

  return { enabled: { login: !!loginChannelId, push: !!channelAccessToken }, verifyIdToken, push };
}

// Text of the message sent after each committed change.
function messageFor(event, salonName) {
  const r = event.reservation;
  const when = `${r.start.date} ${r.start.time}`;
  const menus = (r.pricing?.items || []).map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name).join('、');
  const price = r.pricing ? (r.pricing.total.minYen === r.pricing.total.maxYen ? `${r.pricing.total.minYen.toLocaleString('ja-JP')}円`
    : `${r.pricing.total.minYen.toLocaleString('ja-JP')}〜${r.pricing.total.maxYen.toLocaleString('ja-JP')}円`) : '';
  switch (event.type) {
    case 'created': return r.status === 'pending'
      ? `【${salonName}】ご予約リクエストを受け付けました。お店の確認後に確定します。\n${when}\n${menus}\n${price}`
      : `【${salonName}】ご予約が確定しました。\n${when}\n${menus}\n${price}`;
    case 'approved': case 'auto_confirmed': return `【${salonName}】ご予約が確定しました。\n${when}\n${menus}`;
    case 'rejected': return `【${salonName}】申し訳ありません。${when} のご予約はお受けできませんでした。`;
    case 'rescheduled': return `【${salonName}】ご予約の日時を変更しました。\n${when}\n${menus}`;
    case 'cancelled': return `【${salonName}】${when} のご予約をキャンセルしました。`;
    default: return null;
  }
}

module.exports = { createLine, messageFor };
