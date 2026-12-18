'use strict';
// Notification failure log, automatic retry queue (5m -> 15m -> unresolved, max 3 attempts),
// obsolete-notice detection, and owner admin actions (list / resend / dismiss).
//
// Privacy: notifications/<id> never stores customer email, LINE user ID, phone, name, or message text.
// On retry, the message is rebuilt from the latest reservations/<id> document.

const crypto = require('node:crypto');
const T = require('../../src/time.cjs');
const { ownerNoticeFor } = require('./line.cjs');
const { RECEPTION_VIA } = require('../../src/ai/reception.cjs');

const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [5 * 60 * 1000, 15 * 60 * 1000]; // after attempt 1 (+5m), after attempt 2 (+15m)
const STALE_SENDING_MS = 10 * 60 * 1000; // 10 minutes without completion -> status: 'unknown'
const STALE_ERROR = '送信結果が分かりません（途中で止まった可能性）';
const OPEN_STATUSES = ['unresolved', 'unknown', 'no_destination', 'retrying'];
const notifPath = id => 'notifications/' + id;
const resPath = id => 'reservations/' + id;

function createNotificationQueue({
  store, config, svc, customerNotifier, sendOwnerNotice, publicUrl = '',
  now = () => new Date(), log = console
}) {
  const tz = config.salon.timeZone;
  const isoNow = () => now().toISOString();
  const nextAfter = attempt => {
    const delay = RETRY_DELAYS_MS[attempt - 1];
    return delay ? new Date(now().getTime() + delay).toISOString() : null;
  };

  async function recordFailure({
    id = crypto.randomUUID(), reservation, target, type, channel, error,
    actorKind = null, fromAi = false, previousStart = null, reminderFor = null, reminderKind = null, customerLineNotFriend = false
  }) {
    const t = isoNow();
    const doc = {
      id,
      reservationId: reservation.id,
      reservationRevision: reservation.revision,
      target,
      type,
      channel,
      actorKind,
      ...(fromAi ? { fromAi: true } : {}),
      ...(previousStart ? { previousStart } : {}),
      ...(reminderFor ? { reminderFor } : {}),
      ...(reminderKind === 'sameDay' ? { reminderKind } : {}),
      ...(customerLineNotFriend ? { customerLineNotFriend: true } : {}),
      attempts: 1,
      status: 'retrying',
      lastError: String(error || 'send_failed').slice(0, 500),
      nextAttemptAt: nextAfter(1),
      createdAt: t,
      updatedAt: t
    };
    await store.runTransaction(async tx => { tx.set(notifPath(doc.id), doc); });
    return doc;
  }

  async function recordNoDestination({ reservation, type, actorKind = 'customer', reason = null, reminderFor = null, reminderKind = null }) {
    const t = isoNow();
    const doc = {
      id: crypto.randomUUID(),
      reservationId: reservation.id,
      reservationRevision: reservation.revision,
      target: 'customer',
      type,
      channel: 'none',
      actorKind,
      ...(reason ? { reason } : {}),
      ...(reminderFor ? { reminderFor } : {}),
      ...(reminderKind === 'sameDay' ? { reminderKind } : {}),
      attempts: 0,
      status: 'no_destination',
      lastError: null,
      nextAttemptAt: null,
      createdAt: t,
      updatedAt: t
    };
    await store.runTransaction(async tx => { tx.set(notifPath(doc.id), doc); });
    return doc;
  }

  // Checks whether a queued notification is stale because the reservation changed or already passed.
  function isObsolete(doc, reservation) {
    if (!reservation) return true;
    if (doc.type === 'cancelled') return false;
    if (doc.type === 'review_request') return reservation.status !== 'confirmed' || !reservation.customer || !!reservation.customer.deleted;
    if (doc.type === 'rejected') return reservation.revision !== doc.reservationRevision;
    if (doc.type === 'reminder') {
      if (reservation.status !== 'confirmed') return true;
      if (reservation.revision !== doc.reservationRevision) return true;
      if (doc.reminderFor && `${reservation.start.date} ${reservation.start.time}` !== doc.reminderFor) return true;
      const c = T.clockIn(tz, now());
      if (`${reservation.start.date} ${reservation.start.time}` <= `${c.date} ${c.time}`) return true;
      return false;
    }
    if (reservation.status === 'cancelled' || reservation.status === 'rejected') return true;
    if (reservation.revision !== doc.reservationRevision) return true;
    return false;
  }

  function rebuildEvent(doc, reservation) {
    const actor = doc.fromAi
      ? { kind: 'customer', via: RECEPTION_VIA }
      : { kind: doc.actorKind || (doc.type === 'auto_confirmed' ? 'system' : 'customer') };
    const event = { type: doc.type, reservation, actor };
    if (doc.type === 'cancelled' && reservation.cancelReason) event.cancelReason = reservation.cancelReason;
    if (doc.previousStart) {
      event.previous = {
        start: { date: doc.previousStart.date, time: doc.previousStart.time },
        end: { date: doc.previousStart.date, time: doc.previousStart.endTime }
      };
    }
    return event;
  }

  async function deliverDoc(doc, reservation) {
    if (doc.target === 'owner') {
      const event = rebuildEvent(doc, reservation);
      const notice = ownerNoticeFor(event, { publicUrl, customerLineNotFriend: !!doc.customerLineNotFriend });
      if (!notice) return { sent: false, error: 'no_owner_notice' };
      return sendOwnerNotice(notice, { retryKey: doc.id });
    }
    if (doc.type === 'review_request') {
      // The customer may have asked to stop after the first attempt failed.
      if (svc?.reviewRequestAllowed && !(await svc.reviewRequestAllowed(reservation))) return { sent: false, obsolete: true };
      return customerNotifier.sendReviewRequest(reservation, { retryKey: doc.id });
    }
    if (doc.type === 'reminder') {
      return customerNotifier.sendReminder(reservation, { retryKey: doc.id, sameDay: doc.reminderKind === 'sameDay' });
    }
    const event = rebuildEvent(doc, reservation);
    return customerNotifier.notifyEvent(event, { retryKey: doc.id });
  }

  // Keeps the reservation's own record (reminder / reviewRequest) in step with the queue.
  async function recordResult(doc, reservation, outcome) {
    if (!reservation) return;
    if (doc.type === 'reminder' && svc?.recordReminderResult) {
      await svc.recordReminderResult(reservation.id, { forKey: doc.reminderFor, ...outcome });
    } else if (doc.type === 'review_request' && svc?.recordReviewRequestResult) {
      await svc.recordReviewRequestResult(reservation.id, outcome);
    }
  }

  async function saveDoc(id, updater) {
    return store.runTransaction(async tx => {
      const cur = await tx.get(notifPath(id));
      if (!cur.exists) return null;
      const next = updater(cur.data);
      tx.set(notifPath(id), next);
      return next;
    });
  }

  // Marks notifications stuck in 'sending' for >= 10 minutes as 'unknown' (never auto-retried),
  // and records 'unknown' once for reminders whose claim was left without sentAt/error for >= 10 minutes.
  async function recoverStale() {
    const nowIso = isoNow();
    const cutoffIso = new Date(now().getTime() - STALE_SENDING_MS).toISOString();

    for (const { data } of await store.list('notifications/')) {
      if (data.status !== 'sending' || !data.sendingAt || data.sendingAt > cutoffIso) continue;
      await store.runTransaction(async tx => {
        const cur = await tx.get(notifPath(data.id));
        if (!cur.exists) return null;
        const d = cur.data;
        if (d.status !== 'sending' || !d.sendingAt || d.sendingAt > cutoffIso) return null;
        tx.set(notifPath(d.id), {
          ...d, status: 'unknown', lastError: STALE_ERROR, nextAttemptAt: null, updatedAt: nowIso
        });
        return true;
      });
    }

    // Reminders are claimed for bookings from today to a week ahead (notify.reminder.daysBefore is at most 7).
    const c0 = T.clockIn(tz, now());
    const recent = svc && svc.activeReservationsBetween
      ? await svc.activeReservationsBetween(T.addDays(c0.date, -1), T.addDays(c0.date, 8))
      : (await store.list('reservations/')).map(x => x.data);
    for (const [field, reminderKind] of [['reminder', null], ['sameDayReminder', 'sameDay']]) for (const data of recent) {
      const rem = data[field];
      if (!rem || !rem.claimedAt || rem.sentAt || rem.error || rem.skippedAt || rem.unknownRecordedAt) continue;
      if (rem.claimedAt > cutoffIso) continue;
      const ch = customerNotifier.channelFor ? await customerNotifier.channelFor(data) : 'none';
      if (ch === 'none') continue;
      const notifId = crypto.randomUUID();
      await store.runTransaction(async tx => {
        const cur = await tx.get(resPath(data.id));
        if (!cur.exists) return null;
        const r = cur.data;
        const rr = r[field];
        if (!rr || !rr.claimedAt || rr.sentAt || rr.error || rr.skippedAt || rr.unknownRecordedAt || rr.claimedAt > cutoffIso) return null;
        // Mark the reservation's reminder as recorded without incrementing revision,
        // and create the 'unknown' notification atomically in the same transaction.
        tx.set(resPath(r.id), { ...r, [field]: { ...rr, unknownRecordedAt: nowIso } });
        tx.set(notifPath(notifId), {
          id: notifId,
          reservationId: r.id,
          reservationRevision: r.revision,
          target: 'customer',
          type: 'reminder',
          channel: ch,
          actorKind: 'system',
          reminderFor: rr.for,
          ...(reminderKind ? { reminderKind } : {}),
          attempts: 1,
          status: 'unknown',
          lastError: STALE_ERROR,
          nextAttemptAt: null,
          createdAt: nowIso,
          updatedAt: nowIso
        });
        return true;
      });
    }
  }

  // A review request claimed 10+ minutes ago with no result (the run stopped while sending): recorded once as
  // 'unknown' (never retried automatically, so the customer never gets two), shown in the unresolved list.
  async function recordStaleReviewRequest(r) {
    const nowIso = isoNow();
    const cutoffIso = new Date(now().getTime() - STALE_SENDING_MS).toISOString();
    const ch = customerNotifier.channelFor ? await customerNotifier.channelFor(r) : 'none';
    const notifId = crypto.randomUUID();
    return store.runTransaction(async tx => {
      const cur = await tx.get(resPath(r.id));
      if (!cur.exists) return null;
      const d = cur.data;
      const x = d.reviewRequest;
      if (!x || !x.claimedAt || x.sentAt || x.error || x.skippedAt || x.unknownRecordedAt || x.claimedAt > cutoffIso) return null;
      tx.set(resPath(d.id), { ...d, reviewRequest: { ...x, unknownRecordedAt: nowIso } });
      tx.set(notifPath(notifId), {
        id: notifId, reservationId: d.id, reservationRevision: d.revision, target: 'customer', type: 'review_request',
        channel: ch, actorKind: 'system', attempts: 1, status: 'unknown', lastError: STALE_ERROR, nextAttemptAt: null,
        createdAt: nowIso, updatedAt: nowIso
      });
      return true;
    });
  }

  // Retries all due notifications (status === 'retrying' && nextAttemptAt <= now).
  // Atomically claims each record in a transaction before sending to prevent double sends.
  async function retryDue() {
    const errorDetails = [];
    try {
      await recoverStale();
    } catch (err) {
      const msg = String(err?.message || err);
      log.error(`定期処理でエラー（工程：再送）: ${msg}`, err?.stack || '');
      errorDetails.push({ step: 'retry', message: msg });
    }
    const nowIso = isoNow();
    let retried = 0, unresolved = 0;
    let items;
    try {
      items = await store.list('notifications/');
    } catch (err) {
      const msg = String(err?.message || err);
      log.error(`定期処理でエラー（工程：再送）: ${msg}`, err?.stack || '');
      errorDetails.push({ step: 'retry', message: msg });
      return { retried, unresolved, errors: errorDetails.length, errorDetails };
    }
    for (const { data } of items) {
      if (data.status !== 'retrying' || !data.nextAttemptAt || data.nextAttemptAt > nowIso) continue;
      try {
        const claimed = await store.runTransaction(async tx => {
          const cur = await tx.get(notifPath(data.id));
          if (!cur.exists) return null;
          const d = cur.data;
          if (d.status !== 'retrying' || !d.nextAttemptAt || d.nextAttemptAt > nowIso) return null;
          const next = { ...d, status: 'sending', attempts: (d.attempts || 1) + 1, sendingAt: nowIso, updatedAt: nowIso };
          tx.set(notifPath(d.id), next);
          return next;
        });
        if (!claimed) continue;

        const resDoc = await store.get(resPath(claimed.reservationId));
        const reservation = resDoc.exists ? resDoc.data : null;
        if (isObsolete(claimed, reservation)) {
          await saveDoc(claimed.id, d => ({ ...d, status: 'obsolete', nextAttemptAt: null, updatedAt: isoNow() }));
          continue;
        }

        retried++;
        let result;
        try {
          result = await deliverDoc(claimed, reservation);
        } catch (err) {
          result = { sent: false, error: err.message || 'send_failed' };
        }

        if (result && result.sent) {
          await saveDoc(claimed.id, d => ({ ...d, status: 'sent', sentAt: isoNow(), lastError: null, nextAttemptAt: null, updatedAt: isoNow() }));
          await recordResult(claimed, reservation, { sent: true });
        } else if (result && result.obsolete) {
          await saveDoc(claimed.id, d => ({ ...d, status: 'obsolete', nextAttemptAt: null, updatedAt: isoNow() }));
          await recordResult(claimed, reservation, { skipped: true, reason: 'stopped' });
        } else if (result && result.noDestination) {
          await saveDoc(claimed.id, d => ({
            ...d, status: 'no_destination', channel: 'none',
            ...(result.reason ? { reason: result.reason } : {}),
            lastError: null, nextAttemptAt: null, updatedAt: isoNow()
          }));
        } else {
          const errMsg = String(result?.error || 'send_failed').slice(0, 500);
          log.error('通知の再送に失敗しました:', claimed.id, errMsg);
          if (claimed.attempts >= MAX_ATTEMPTS) {
            unresolved++;
            await saveDoc(claimed.id, d => ({ ...d, status: 'unresolved', lastError: errMsg, nextAttemptAt: null, updatedAt: isoNow() }));
          } else {
            await saveDoc(claimed.id, d => ({ ...d, status: 'retrying', lastError: errMsg, nextAttemptAt: nextAfter(claimed.attempts), updatedAt: isoNow() }));
          }
          await recordResult(claimed, reservation, { sent: false, error: errMsg });
        }
      } catch (err) {
        const msg = String(err?.message || err);
        const resId = data.reservationId || data.id;
        log.error(`定期処理でエラー（工程：再送、予約ID：${resId}）: ${msg}`, err?.stack || '');
        errorDetails.push({ step: 'retry', id: resId, message: msg });
      }
    }
    return { retried, unresolved, errors: errorDetails.length, errorDetails };
  }

  async function list({ status = 'open' } = {}) {
    const all = (await store.list('notifications/')).map(x => x.data);
    const filtered = status === 'all'
      ? all
      : status === 'open'
        ? all.filter(n => OPEN_STATUSES.includes(n.status))
        : all.filter(n => n.status === status);
    filtered.sort((a, b) => (b.updatedAt < a.updatedAt ? -1 : b.updatedAt > a.updatedAt ? 1 : (b.createdAt < a.createdAt ? -1 : 1)));
    const out = [];
    for (const n of filtered) {
      const rDoc = await store.get(resPath(n.reservationId));
      const r = rDoc.exists ? rDoc.data : null;
      out.push({
        id: n.id,
        reservationId: n.reservationId,
        reservationRevision: n.reservationRevision,
        target: n.target,
        type: n.type,
        channel: n.channel,
        reason: n.reason || null,
        attempts: n.attempts,
        status: n.status,
        lastError: n.lastError || null,
        nextAttemptAt: n.nextAttemptAt || null,
        createdAt: n.createdAt,
        updatedAt: n.updatedAt,
        reservation: r ? {
          date: r.start.date,
          startTime: r.start.time,
          endTime: r.end.time,
          status: r.status,
          customerName: r.customer?.name || ''
        } : null
      });
    }
    return out;
  }

  async function resend(id) {
    const nowIso = isoNow();
    const claim = await store.runTransaction(async tx => {
      const cur = await tx.get(notifPath(String(id)));
      if (!cur.exists) return { error: { ok: false, status: 404, code: 'notification_not_found' } };
      const d = cur.data;
      if (d.status === 'no_destination') return { error: { ok: false, status: 400, code: 'no_destination' } };
      if (!['unresolved', 'unknown', 'retrying'].includes(d.status)) return { error: { ok: false, status: 409, code: 'invalid_status', currentStatus: d.status } };
      const next = { ...d, status: 'sending', attempts: (d.attempts || 0) + 1, sendingAt: nowIso, updatedAt: nowIso };
      tx.set(notifPath(d.id), next);
      return { doc: next };
    });
    if (claim.error) return claim.error;
    const doc = claim.doc;

    const resDoc = await store.get(resPath(doc.reservationId));
    const reservation = resDoc.exists ? resDoc.data : null;
    if (isObsolete(doc, reservation)) {
      const updated = await saveDoc(doc.id, d => ({ ...d, status: 'obsolete', nextAttemptAt: null, updatedAt: isoNow() }));
      return { ok: false, status: 409, code: 'notification_obsolete', notification: updated };
    }

    let result;
    try {
      result = await deliverDoc(doc, reservation);
    } catch (err) {
      result = { sent: false, error: err.message || 'send_failed' };
    }

    if (result && result.sent) {
      const updated = await saveDoc(doc.id, d => ({ ...d, status: 'sent', sentAt: isoNow(), lastError: null, nextAttemptAt: null, updatedAt: isoNow() }));
      await recordResult(doc, reservation, { sent: true });
      return { ok: true, status: 200, notification: updated };
    }
    if (result && result.obsolete) {
      const updated = await saveDoc(doc.id, d => ({ ...d, status: 'obsolete', nextAttemptAt: null, updatedAt: isoNow() }));
      await recordResult(doc, reservation, { skipped: true, reason: 'stopped' });
      return { ok: false, status: 409, code: 'notification_obsolete', notification: updated };
    }
    if (result && result.noDestination) {
      const updated = await saveDoc(doc.id, d => ({
        ...d, status: 'no_destination', channel: 'none',
        ...(result.reason ? { reason: result.reason } : {}),
        lastError: null, nextAttemptAt: null, updatedAt: isoNow()
      }));
      return { ok: false, status: 409, code: 'no_destination', reason: result.reason || null, notification: updated };
    }
    const errMsg = String(result?.error || 'send_failed').slice(0, 500);
    const updated = await saveDoc(doc.id, d => ({ ...d, status: 'unresolved', lastError: errMsg, nextAttemptAt: null, updatedAt: isoNow() }));
    await recordResult(doc, reservation, { sent: false, error: errMsg });
    return { ok: false, status: 409, code: 'send_failed', error: errMsg, notification: updated };
  }

  async function dismiss(id) {
    const out = await store.runTransaction(async tx => {
      const cur = await tx.get(notifPath(String(id)));
      if (!cur.exists) return null;
      const next = { ...cur.data, status: 'dismissed', nextAttemptAt: null, updatedAt: isoNow() };
      tx.set(notifPath(cur.data.id), next);
      return next;
    });
    if (!out) return { ok: false, status: 404, code: 'notification_not_found' };
    return { ok: true, status: 200, notification: out };
  }

  return { recordFailure, recordNoDestination, recordStaleReviewRequest, isObsolete, recoverStale, retryDue, list, resend, dismiss };
}

module.exports = { createNotificationQueue, MAX_ATTEMPTS, RETRY_DELAYS_MS, STALE_SENDING_MS, STALE_ERROR };
