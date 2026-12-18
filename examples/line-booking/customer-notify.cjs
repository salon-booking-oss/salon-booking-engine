'use strict';
// Customer notifications: LINE push (when reservation has lineUserId and notify.customer.line is true)
// or e-mail (when non-LINE reservation has customer.email, notify.customer.email is true, and Gmail is set up).

const T = require('../../src/time.cjs');
const { RECEPTION_ACTOR, RECEPTION_VIA } = require('../../src/ai/reception.cjs');
const { DEFAULT_REVIEW_MESSAGE } = require('../../src/config.cjs');

const WD_JA = { sun: '日', mon: '月', tue: '火', wed: '水', thu: '木', fri: '金', sat: '土' };

function formatWhen(r) {
  const m = Number(r.start.date.slice(5, 7));
  const d = Number(r.start.date.slice(8, 10));
  const wd = WD_JA[T.weekday(r.start.date)];
  return `${m}/${d}(${wd}) ${r.start.time}〜${r.end.time}`;
}

function formatMenus(r) {
  return (r.pricing?.items || []).map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name).join('、');
}

function formatCoupon(r) {
  const c = r.pricing?.coupon;
  if (!c) return '';
  return `クーポン：${c.name}（−${c.amountYen.toLocaleString('ja-JP')}円）`;
}

function formatTotal(r) {
  if (!r.pricing || !r.pricing.total) return '';
  const { minYen, maxYen } = r.pricing.total;
  if (minYen === maxYen) return `${minYen.toLocaleString('ja-JP')}円`;
  return `${minYen.toLocaleString('ja-JP')}〜${maxYen.toLocaleString('ja-JP')}円（目安）`;
}

function formatCancelDeadline(minutes) {
  if (minutes === 'previous_day') return 'ご予約の前日までキャンセル可能です（当日はキャンセルできません）。';
  const cm = Number(minutes) || 0;
  if (!cm) return 'ご予約の開始時刻までキャンセル可能です。';
  if (cm % 1440 === 0) return `ご予約の${cm / 1440}日前の同じ時刻までキャンセル可能です。`;
  if (cm % 60 === 0) return `ご予約の${cm / 60}時間前までキャンセル可能です。`;
  return `ご予約の${cm}分前までキャンセル可能です。`;
}

function cancelUrlOf(r, publicUrl, cancelToken) {
  const base = String(publicUrl || '').trim().replace(/\/+$/, '');
  if (!base || !cancelToken) return '';
  return `${base}/cancel.html#id=${encodeURIComponent(r.id)}&token=${encodeURIComponent(cancelToken)}`;
}

function mypageUrlOf(liffId) {
  const id = String(liffId || '').trim();
  return id ? `https://liff.line.me/${id}/mypage.html` : '';
}

function buildDetails(r, config, { includePrice = false, includeLocation = false, cancelUrl = '', includeDeadline = false } = {}) {
  const lines = [`日時：${formatWhen(r)}`];
  const menus = formatMenus(r);
  if (menus) lines.push(`メニュー：${menus}`);
  const coupon = formatCoupon(r);
  if (coupon) lines.push(coupon);
  if (includePrice) {
    const total = formatTotal(r);
    if (total) lines.push(`合計：${total}`);
  }
  if (includeLocation && config.site) {
    if (config.site.address) lines.push(`住所：${config.site.address}`);
    if (config.site.mapUrl) lines.push(`地図：${config.site.mapUrl}`);
  }
  if (cancelUrl) lines.push('', `キャンセル用リンク：\n${cancelUrl}`);
  if (includeDeadline) lines.push(`キャンセル期限：${formatCancelDeadline(config.booking?.customerCancelMinutesBefore)}`);
  return lines.join('\n');
}

function formatMessage({ salonName, customerName, subject, heading, details, closing = '', mypageUrl = '' }) {
  const greet = customerName ? `${customerName} 様\n\n` : '';
  const tail = closing ? `\n\n${closing}` : '';
  const lineMypage = mypageUrl ? `\n\nマイページ（予約の確認・キャンセル）：\n${mypageUrl}` : '';
  return {
    subject,
    text: `${greet}${heading}\n\n${details}${tail}\n\n--\n${salonName}`,
    lineText: `【${salonName}】${heading}\n\n${details}${lineMypage}${tail}`
  };
}

// Builds { subject, text, lineText } for a booking event or reminder, or null when nothing should be sent.
function customerNoticeFor(event, config, { publicUrl = '', liffId = '', cancelToken = null } = {}) {
  const r = event.reservation;
  if (!r || r.kind !== 'reservation') return null;
  const salonName = config.salon?.name || 'Salon';
  const customerName = r.customer?.name || '';
  const cancelUrl = cancelUrlOf(r, publicUrl, cancelToken);
  const mypageUrl = mypageUrlOf(liffId);

  switch (event.type) {
    case 'created': {
      // Store-created bookings do not notify the customer.
      if (event.actor?.kind !== 'customer') return null;
      const pending = r.status === 'pending';
      return formatMessage({
        salonName, customerName, mypageUrl,
        subject: pending ? `【${salonName}】ご予約リクエストを受け付けました` : `【${salonName}】ご予約確定のお知らせ`,
        heading: pending ? 'ご予約リクエストを受け付けました。お店の確認後に確定します。' : 'ご予約が確定しました。',
        details: buildDetails(r, config, { includePrice: true, includeLocation: true, cancelUrl, includeDeadline: true })
      });
    }
    case 'approved':
    case 'auto_confirmed':
      return formatMessage({
        salonName, customerName, mypageUrl,
        subject: `【${salonName}】ご予約確定のお知らせ`,
        heading: 'ご予約が確定しました。',
        details: buildDetails(r, config, { includePrice: true, includeLocation: true, cancelUrl, includeDeadline: true })
      });
    case 'rejected':
      return formatMessage({
        salonName, customerName,
        subject: `【${salonName}】ご予約についてのお知らせ`,
        heading: '申し訳ありません。以下のご予約はお受けできませんでした。',
        details: buildDetails(r, config)
      });
    case 'rescheduled':
      return formatMessage({
        salonName, customerName, mypageUrl,
        subject: `【${salonName}】ご予約内容変更のお知らせ`,
        heading: 'ご予約の内容を変更しました。',
        details: buildDetails(r, config, { includePrice: true, includeLocation: true, cancelUrl, includeDeadline: true })
      });
    case 'cancelled': {
      const reasonId = event.cancelReason || r.cancelReason || 'customer_request';
      if (reasonId === 'customer_withdrawn') {
        return formatMessage({
          salonName, customerName,
          subject: `【${salonName}】ご予約リクエスト取り下げのお知らせ`,
          heading: 'ご予約リクエストを取り下げました。',
          details: buildDetails(r, config)
        });
      }
      const reasons = config.booking?.cancelReasons || [];
      const matched = reasons.find(x => x.id === reasonId);
      if (matched) {
        if (!matched.notifyCustomer) return null;
        return formatMessage({
          salonName, customerName,
          subject: `【${salonName}】ご予約キャンセルのお知らせ`,
          heading: matched.customerMessage,
          details: buildDetails(r, config)
        });
      }
      const heading = reasonId === 'store'
        ? '店舗都合により、ご予約を取り消しました。ご迷惑をおかけし申し訳ありません。'
        : 'ご予約のキャンセルを承りました。';
      return formatMessage({
        salonName, customerName,
        subject: `【${salonName}】ご予約キャンセルのお知らせ`,
        heading,
        details: buildDetails(r, config)
      });
    }
    case 'reminder': {
      const daysBefore = event.sameDay ? 0 : (config.notify?.reminder?.daysBefore ?? 1);
      const dayLabel = daysBefore === 0 ? '本日' : daysBefore === 1 ? '明日' : `${Number(r.start.date.slice(5, 7))}月${Number(r.start.date.slice(8, 10))}日`;
      return formatMessage({
        salonName, customerName, mypageUrl,
        subject: `【${salonName}】${dayLabel}のご予約のお知らせ`,
        heading: `${dayLabel}のご予約のお知らせです。`,
        details: buildDetails(r, config, { includePrice: true, includeLocation: true, cancelUrl, includeDeadline: true }),
        closing: 'ご来店をお待ちしております。'
      });
    }
    default:
      return null;
  }
}

// 口コミ案内 (notify.reviewRequest): { subject, text, lineText } with the registered links, or null when off.
// stopUrl: the signed "no more of these" link, put at the end of the e-mail only.
// sentOnVisitDay: false when the message goes out on a later day (night hours moved it), so the default text
// does not say 「本日は」.
function reviewRequestNoticeFor(r, config, { stopUrl = '', sentOnVisitDay = true } = {}) {
  const rr = config.notify?.reviewRequest;
  if (!r || r.kind !== 'reservation' || !rr || !rr.links || !rr.links.length) return null;
  const salonName = config.salon?.name || 'Salon';
  const customerName = r.customer?.name || '';
  let message = rr.message || DEFAULT_REVIEW_MESSAGE;
  if (!rr.message && !sentOnVisitDay) message = message.replace(/^本日は/, 'このたびは');
  const links = rr.links.map(l => `▼${l.label}\n${l.url}`).join('\n\n');
  const greet = customerName ? `${customerName} 様\n\n` : '';
  const stop = stopUrl ? `\n\n今後この案内が不要な方はこちら：\n${stopUrl}` : '';
  return {
    subject: `【${salonName}】ご来店ありがとうございました`,
    text: `${greet}${message}\n\n${links}${stop}\n\n--\n${salonName}`,
    lineText: `【${salonName}】${message}\n\n${links}`
  };
}

function createCustomerNotifier({ config, getConfig = null, line, mailer = null, getLineLink = null, publicUrl = '', liffId = '', cancelTokenFor = () => null, reviewStopLinkFor = null, now = () => new Date() } = {}) {
  const resolveConfig = async () => (typeof getConfig === 'function' ? await getConfig() : config);

  async function checkFriend(userId) {
    let friend = typeof line?.isFriend === 'function' ? await line.isFriend(userId) : null;
    if (friend === null && typeof getLineLink === 'function') {
      try {
        const link = await getLineLink(userId);
        if (link && link.friend === false) friend = false;
      } catch (_) {}
    }
    return friend;
  }

  async function channelFor(r, cfg = null) {
    const eff = cfg || await resolveConfig();
    const customerCfg = eff?.notify?.customer || { line: true, email: true };
    if (!r?.customer) return 'none';
    if (r.customer.lineUserId) {
      if (!customerCfg.line || !line?.enabled?.push) return 'none';
      const friend = await checkFriend(r.customer.lineUserId);
      if (friend === false) {
        return r.customer.email && customerCfg.email && mailer ? 'email' : 'none';
      }
      return 'line';
    }
    if (r.customer.email) return customerCfg.email && mailer ? 'email' : 'none';
    return 'none';
  }

  async function deliver(r, notice, { retryKey = null, cfg = config } = {}) {
    const customerCfg = cfg?.notify?.customer || { line: true, email: true };
    if (!notice || !r?.customer) return { sent: false, channel: 'none', applicable: false };
    if (r.customer.lineUserId) {
      if (!customerCfg.line || !line?.enabled?.push) return { sent: false, channel: 'none', applicable: true };
      const friend = await checkFriend(r.customer.lineUserId);
      if (friend === false) {
        if (r.customer.email && customerCfg.email && mailer) {
          try {
            await mailer.sendTo(r.customer.email, notice.subject, notice.text);
            return { sent: true, channel: 'email', applicable: true, fallbackFrom: 'line_not_friend' };
          } catch (err) {
            return { sent: false, channel: 'email', error: err.message || 'email send failed', applicable: true, fallbackFrom: 'line_not_friend' };
          }
        }
        return { sent: false, channel: 'none', applicable: true, noDestination: true, reason: 'line_not_friend' };
      }
      try {
        const pushed = await line.push(r.customer.lineUserId, notice.lineText, { retryKey });
        const ok = typeof pushed === 'object' ? !!pushed?.ok : !!pushed;
        if (!ok) return { sent: false, channel: 'line', error: (typeof pushed === 'object' && pushed?.error) || 'LINE push failed', applicable: true };
        return { sent: true, channel: 'line', applicable: true };
      } catch (err) {
        return { sent: false, channel: 'line', error: err.message || 'LINE push failed', applicable: true };
      }
    }
    if (r.customer.email) {
      if (!customerCfg.email || !mailer) return { sent: false, channel: 'none', applicable: true, noDestination: true };
      try {
        await mailer.sendTo(r.customer.email, notice.subject, notice.text);
        return { sent: true, channel: 'email', applicable: true };
      } catch (err) {
        return { sent: false, channel: 'email', error: err.message || 'email send failed', applicable: true };
      }
    }
    return { sent: false, channel: 'none', applicable: true, noDestination: true };
  }

  async function notifyEvent(event, { retryKey = null } = {}) {
    // AI受付 already answers the customer directly in the LINE chat (free reply), so do not push on top of it.
    const fromAi = event.actor?.via === RECEPTION_VIA || event.actor?.staffId === RECEPTION_ACTOR.staffId;
    if (fromAi) return { sent: false, channel: 'none', applicable: false };
    const r = event.reservation;
    if (!r) return { sent: false, channel: 'none', applicable: false };
    const cfg = await resolveConfig();
    const cancelToken = cancelTokenFor ? cancelTokenFor(r.id) : null;
    const notice = customerNoticeFor(event, cfg, { publicUrl, liffId, cancelToken });
    if (!notice) return { sent: false, channel: 'none', applicable: false };
    return deliver(r, notice, { retryKey, cfg });
  }

  async function sendReminder(reservation, { retryKey = null, sameDay = false } = {}) {
    const cfg = await resolveConfig();
    const cancelToken = cancelTokenFor ? cancelTokenFor(reservation.id) : null;
    const notice = customerNoticeFor({ type: 'reminder', reservation, ...(sameDay ? { sameDay: true } : {}) }, cfg, { publicUrl, liffId, cancelToken });
    if (!notice) return { sent: false, channel: 'none', applicable: false };
    return deliver(reservation, notice, { retryKey, cfg });
  }

  // 口コミ案内. sendBy "line": LINE only (no e-mail, also not when the customer blocked the account).
  async function sendReviewRequest(reservation, { retryKey = null } = {}) {
    const cfg = await resolveConfig();
    const rr = cfg.notify?.reviewRequest;
    if (!rr || !rr.links || !rr.links.length) return { sent: false, channel: 'none', applicable: false };
    const r = reservation;
    if (!r?.customer || r.customer.deleted) return { sent: false, channel: 'none', applicable: false };
    if (rr.sendBy === 'line' && !r.customer.lineUserId) return { sent: false, channel: 'none', applicable: true, noDestination: true };
    const base = String(publicUrl || '').trim().replace(/\/+$/, '');
    const link = base && typeof reviewStopLinkFor === 'function' ? reviewStopLinkFor(r) : null;
    const stopUrl = link ? `${base}/review-stop.html#k=${encodeURIComponent(link.k)}&s=${encodeURIComponent(link.s)}` : '';
    const today = T.clockIn(cfg.salon?.timeZone || 'Asia/Tokyo', now()).date;
    const notice = reviewRequestNoticeFor(r, cfg, { stopUrl, sentOnVisitDay: today === r.end.date });
    if (!notice) return { sent: false, channel: 'none', applicable: false };
    const routeCfg = rr.sendBy === 'line'
      ? { ...cfg, notify: { ...cfg.notify, customer: { ...cfg.notify.customer, email: false } } }
      : cfg;
    return deliver(r, notice, { retryKey, cfg: routeCfg });
  }

  return { notifyEvent, sendReminder, sendReviewRequest, channelFor };
}

module.exports = { customerNoticeFor, reviewRequestNoticeFor, createCustomerNotifier, formatWhen, formatTotal, formatCancelDeadline, mypageUrlOf };
