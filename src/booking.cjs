'use strict';
// Booking service: create / reschedule / cancel / approve on top of a transactional document store.
//
// Why double booking cannot happen:
//   Every operation reads days/{date} for the dates around the booking INSIDE the transaction,
//   evaluates against that occupancy, and writes the same days/{date} documents back. Two
//   operations on the same day therefore conflict at commit; the loser is retried and
//   re-evaluated against the winner's booking.
// Why a retried request never books twice:
//   Each write commits together with operations/{requestId}. A resent request with the same
//   content returns the stored result; the same requestId with different content is refused.
// Why stale edits are refused:
//   Reservations carry a revision; staff edits must send expectedRevision.
//
// Side effects (LINE messages, e-mail, calendar sync ...) belong in hooks.onCommitted, which
// runs after the commit and never inside a transaction.

const crypto = require('node:crypto');
const { fail } = require('./errors.cjs');
const T = require('./time.cjs');
const { normalizeConfig, normalizeSpecialDays, dayHours } = require('./config.cjs');
const { createEvaluator } = require('./evaluate.cjs');

const order = v => Array.isArray(v) ? v.map(order) : v && typeof v === 'object' ?
  Object.fromEntries(Object.keys(v).sort().map(k => [k, order(v[k])])) : v;
const canonical = v => JSON.stringify(order(v));
const sha256 = v => crypto.createHash('sha256').update(canonical(v)).digest('hex');
const ACTIVE = ['confirmed', 'pending'];

// カルテ: one record per customer. LINE customers are matched by LINE user id; others by
// phone number + name (both must match, so a shared family phone does not merge people).
function customerKeyOf(c) {
  if (!c) return null;
  const basis = c.lineUserId ? 'line:' + c.lineUserId : 'tel:' + c.phone + ':' + c.name.replace(/\s+/g, '');
  return 'c' + crypto.createHash('sha256').update(basis).digest('hex').slice(0, 24);
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 4) return '****';
  const tail = digits.slice(-4);
  if (digits.length === 11) return `${digits.slice(0, 3)}-****-${tail}`;
  if (digits.length === 10) return `${digits.slice(0, 2)}-****-${tail}`;
  return `****-${tail}`;
}

function lineLinkPathOf(lineUserId) {
  return 'lineLinks/' + crypto.createHash('sha256').update(String(lineUserId), 'utf8').digest('hex').slice(0, 32);
}

function defaultValidateCustomer(c) {
  if (!c || typeof c !== 'object') fail('invalid_customer');
  const name = typeof c.name === 'string' ? c.name.normalize('NFKC').trim() : '';
  // 40 characters max, no control characters, nothing that looks like a URL.
  if (!name || [...name].length > 40 || /[\u0000-\u001f\u007f]/.test(name) || /(https?:|www\.|\.(com|net|jp|org)\b)/i.test(name)) fail('invalid_customer_name');
  const phone = typeof c.phone === 'string' ? c.phone.normalize('NFKC').replace(/[-\s()]/g, '') : '';
  if (!/^0\d{9,10}$/.test(phone)) fail('invalid_customer_phone');
  const email = c.email === undefined || c.email === null || c.email === '' ? null : String(c.email).trim();
  if (email !== null && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) fail('invalid_customer_email');
  const lineUserId = c.lineUserId ? String(c.lineUserId) : null;
  return { name, phone, email, lineUserId };
}

function createBookingService({
  config: rawConfig, store, now = () => new Date(), uuid = () => crypto.randomUUID(),
  cancelSecret = null, hooks = {}, validateCustomer = defaultValidateCustomer
}) {
  const config = normalizeConfig(rawConfig);
  const evaluator = createEvaluator(config);
  if (!store || typeof store.runTransaction !== 'function') fail('store_required');
  if (cancelSecret !== null && (typeof cancelSecret !== 'string' || cancelSecret.length < 32)) fail('cancel_secret_too_short');
  const tz = config.salon.timeZone;
  const clock = () => T.clockIn(tz, now());
  const isoNow = () => now().toISOString();

  // ---- cancel credentials: HMAC of the reservation id, so a retried create can return it again ----
  const tokenFor = id => cancelSecret ? crypto.createHmac('sha256', cancelSecret).update('cancel:' + id).digest('base64url') : null;
  function tokenMatches(id, token) {
    const expected = tokenFor(id);
    if (!expected || typeof token !== 'string') return false;
    const a = Buffer.from(expected), b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function actorOf(actor) {
    if (!actor || !['customer', 'store'].includes(actor.kind)) fail('invalid_actor');
    if (actor.kind === 'store' && (typeof actor.staffId !== 'string' || !actor.staffId)) fail('invalid_actor');
    // `via` only labels where a customer action came from (e.g. "ai-reception"); it grants nothing.
    if (actor.kind === 'store') return { kind: 'store', staffId: actor.staffId };
    return typeof actor.via === 'string' && /^[\w-]{1,40}$/.test(actor.via) ? { kind: 'customer', via: actor.via } : { kind: 'customer' };
  }
  function requestIdOf(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(value)) fail('invalid_request_id');
    return value;
  }

  const dayPath = date => 'days/' + date;
  const resPath = id => 'reservations/' + id;
  const opPath = id => 'operations/' + id;
  const limitPath = date => 'limits/' + date;
  const hashKey = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
  const SETTINGS = 'settings/specialDays';
  const customerPath = id => 'customers/' + id;
  const lineLinkPath = lineLinkPathOf;
  const normName = s => String(s || '').normalize('NFKC').replace(/\s+/g, '');
  const normPhone = s => String(s || '').normalize('NFKC').replace(/[-\s()]/g, '');

  // Reads (inside tx) the occupancy around `date` and returns the evaluation snapshot.
  async function readDays(tx, date) {
    const dates = [T.addDays(date, -1), date, T.addDays(date, 1)];
    const [prev, cur, next, settings] = await tx.getAll([...dates.map(dayPath), SETTINGS]);
    const days = Object.fromEntries([prev, cur, next].map((d, i) => [dates[i], d.exists ? d.data.items : []]));
    const occupancy = Object.values(days).flat().filter((r, i, all) => all.findIndex(x => x.id === r.id) === i);
    return { days, snapshot: { now: clock(), occupancy, specialDays: settings.exists ? settings.data.days : {} } };
  }
  function datesOf(start, end) {
    const out = [];
    for (let d = start.date; d <= end.date; d = T.addDays(d, 1)) { out.push(d); if (end.time === '00:00' && T.addDays(d, 1) === end.date) break; }
    return out;
  }
  function occupancyItem(r) { return { id: r.id, startDate: r.start.date, startTime: r.start.time, endDate: r.end.date, endTime: r.end.time }; }
  // Writes the reservation's new interval into days docs (removing it from old ones).
  function writeDays(tx, days, id, oldItem, newItem) {
    const touched = new Set();
    if (oldItem) datesOf({ date: oldItem.startDate }, { date: oldItem.endDate, time: oldItem.endTime }).forEach(d => touched.add(d));
    if (newItem) datesOf({ date: newItem.startDate }, { date: newItem.endDate, time: newItem.endTime }).forEach(d => touched.add(d));
    for (const d of touched) {
      if (!(d in days)) fail('internal_day_not_read', d);
      const items = days[d].filter(x => x.id !== id);
      if (newItem && datesOf({ date: newItem.startDate }, { date: newItem.endDate, time: newItem.endTime }).includes(d)) items.push(newItem);
      items.sort((a, b) => (a.startDate + a.startTime < b.startDate + b.startTime ? -1 : 1));
      tx.set(dayPath(d), { date: d, items });
    }
  }

  // Idempotency: returns the stored result for a resent request, refuses a reused id.
  async function receipt(tx, requestId, kind, content) {
    const hash = sha256({ kind, content });
    const op = await tx.get(opPath(requestId));
    if (!op.exists) return { hash, replay: null };
    if (op.data.contentHash !== hash) fail('request_id_reused');
    return { hash, replay: op.data.result };
  }

  const view = (r, actor) => {
    if (!r) return null;
    const v = JSON.parse(JSON.stringify(r));
    if (actor.kind === 'customer') { delete v.customer; delete v.customerId; delete v.staffNote; delete v.history; delete v.reminder; }
    return v;
  };

    async function emit(events) {
    for (const e of events) {
      if (typeof hooks.onCommitted !== 'function') continue;
      try { await hooks.onCommitted(e); }
      catch (err) { if (typeof hooks.onHookError === 'function') hooks.onHookError(err, e); }
    }
  }

  function evaluationFailure(e) {
    return { ok: false, code: e.state === 'needs_store_confirmation' ? 'needs_store_confirmation' : e.state === 'needs_information' ? 'needs_information' : 'not_bookable', evaluation: e };
  }

  // ------------------------------------------------------------------ create
  async function create(input, actorInput) {
    const actor = actorOf(actorInput);
    const requestId = requestIdOf(input.requestId);
    let rawCustomer = input.customer;
    if (input.kind !== 'block' && actor.kind === 'customer' && rawCustomer && typeof rawCustomer === 'object' && rawCustomer.lineUserId && !rawCustomer.name && !rawCustomer.phone) {
      const linkDoc = await store.get(lineLinkPath(rawCustomer.lineUserId));
      if (linkDoc.exists && linkDoc.data) {
        rawCustomer = {
          ...rawCustomer,
          name: linkDoc.data.name,
          phone: linkDoc.data.phone,
          ...(rawCustomer.email ? {} : (linkDoc.data.email ? { email: linkDoc.data.email } : {}))
        };
      }
    }
    const customer = input.kind === 'block' ? null : validateCustomer(rawCustomer);
    if (input.kind === 'block' && actor.kind !== 'store') fail('unauthorized_store_operation');
    // For features.karte: resolve the target customer karte (ignoring merged-away records and following mergedInto).
    let karteCandidateId = null;
    if (config.features.karte && customer) {
      const allCust = (await store.list('customers/')).map(x => x.data);
      const byId = new Map(allCust.map(c => [c.id, c]));
      const activeCust = allCust.filter(c => !c.mergedInto);
      const resolveMerged = id => {
        const seen = new Set();
        let cur = id;
        while (cur && !seen.has(cur)) {
          seen.add(cur);
          const doc = byId.get(cur);
          if (!doc || !doc.mergedInto) break;
          cur = doc.mergedInto;
        }
        return cur;
      };
      if (actor.kind === 'store' && input.customerId) {
        const picked = byId.get(String(input.customerId));
        if (picked && !picked.mergedInto) karteCandidateId = picked.id;
      }
      if (!karteCandidateId && customer.lineUserId) {
        const byLine = activeCust.find(c => c.lineUserId === customer.lineUserId);
        if (byLine) {
          karteCandidateId = byLine.id;
        } else {
          const tn = normName(customer.name), tp = normPhone(customer.phone);
          const unlinked = activeCust.filter(c => !c.lineUserId && normName(c.name) === tn && normPhone(c.phone) === tp);
          karteCandidateId = unlinked.length === 1 ? unlinked[0].id : resolveMerged(customerKeyOf(customer));
        }
      } else if (!karteCandidateId) {
        const keyId = resolveMerged(customerKeyOf(customer));
        if (byId.has(keyId) && !byId.get(keyId).mergedInto) {
          karteCandidateId = keyId;
        } else {
          const tn = normName(customer.name), tp = normPhone(customer.phone);
          const matched = activeCust.filter(c => normName(c.name) === tn && normPhone(c.phone) === tp);
          karteCandidateId = matched.length === 1 ? matched[0].id : keyId;
        }
      }
    }
    const content = {
      kind: input.kind === 'block' ? 'block' : 'reservation', menuIds: input.menuIds || null, variants: input.variants || null,
      couponId: input.couponId || null,
      date: input.date, time: input.time, customer, note: typeof input.note === 'string' ? input.note.slice(0, 500) : null,
      ...(actor.kind === 'store' && input.customerId ? { customerId: String(input.customerId) } : {}),
      title: input.kind === 'block' ? String(input.title || '').slice(0, 80) : null,
      endTime: input.kind === 'block' ? input.endTime : null,
      durationOverrideMinutes: input.durationOverrideMinutes, force: input.force === true, actor
    };
    const id = uuid();
    const events = [];
    const out = await store.runTransaction(async tx => {
      events.length = 0;
      const r = await receipt(tx, requestId, 'create', content);
      if (r.replay) return { ...r.replay, replayed: true };
      if (!T.isDate(content.date)) return { ok: false, code: 'not_bookable', evaluation: null, reason: 'invalid_date' };
      const { days, snapshot } = await readDays(tx, content.date);
      let start, end, evaluation = null;
      if (content.kind === 'block') {
        if (!T.isDate(content.date) || !T.isTime(content.time) || !T.isTime(content.endTime) || content.endTime <= content.time) fail('invalid_block');
        start = { date: content.date, time: content.time }; end = { date: content.date, time: content.endTime };
      } else {
        evaluation = evaluator.evaluate({ menuIds: content.menuIds, variants: content.variants, couponId: content.couponId, date: content.date, time: content.time,
          durationOverrideMinutes: content.durationOverrideMinutes, force: content.force }, snapshot, actor.kind);
        if (!evaluation.bookable) {
          const result = evaluationFailure(evaluation);
          return result; // nothing written: a later retry with the same id may succeed once the slot frees up
        }
        start = evaluation.scheduling.start; end = evaluation.scheduling.end;
        if (end.date > T.addDays(start.date, 1)) fail('duration_too_long');
      }
      let nextLimits = null;
      const todayDate = snapshot.now.date;
      if (actor.kind === 'customer' && content.kind === 'reservation') {
        const dl = config.booking.dailyLimits;
        const limDoc = await tx.get(limitPath(todayDate));
        const base = limDoc.exists ? limDoc.data : { date: todayDate, total: 0, phones: {}, emails: {} };
        const phones = { ...(base.phones || {}) };
        const emails = { ...(base.emails || {}) };
        const total = base.total || 0;
        const normP = String(customer.phone || '').normalize('NFKC').replace(/\D/g, '');
        const phoneKey = hashKey('phone:' + normP);
        const normEmail = customer.email ? String(customer.email).trim().toLowerCase() : null;
        const emailKey = normEmail ? hashKey('email:' + normEmail) : null;
        if (dl.perPhone > 0 && (phones[phoneKey] || 0) >= dl.perPhone) return { ok: false, code: 'daily_limit_reached', limit: 'phone' };
        if (emailKey && dl.perEmail > 0 && (emails[emailKey] || 0) >= dl.perEmail) return { ok: false, code: 'daily_limit_reached', limit: 'email' };
        if (dl.total > 0 && total >= dl.total) return { ok: false, code: 'daily_limit_reached', limit: 'total' };
        phones[phoneKey] = (phones[phoneKey] || 0) + 1;
        if (emailKey) emails[emailKey] = (emails[emailKey] || 0) + 1;
        nextLimits = { date: todayDate, total: total + 1, phones, emails };
      }
      const approval = config.booking.approval;
      const startAbs = T.absolute(start.date, start.time), nowAbs = T.absolute(snapshot.now.date, snapshot.now.time);
      const needsApproval = content.kind === 'reservation' && actor.kind === 'customer' && approval.enabled && startAbs - nowAbs > approval.autoConfirmMinutesBefore;
      const nowIso = isoNow();
      const reservation = {
        id, kind: content.kind, revision: 1, status: needsApproval ? 'pending' : 'confirmed', source: actor.kind,
        menuIds: evaluation ? evaluation.inputMenuIds : content.menuIds, effectiveMenuIds: evaluation ? evaluation.effectiveMenuIds : null,
        variants: content.variants, couponId: evaluation && evaluation.pricing?.coupon ? evaluation.pricing.coupon.id : null,
        start, end, durationMinutes: evaluation ? evaluation.durationMinutes : T.toMinutes(end.time) - T.toMinutes(start.time),
        pricing: evaluation ? evaluation.pricing : null, customer, note: content.note, title: content.title,
        approvalDeadline: needsApproval ? { date: T.addDays(start.date, Math.floor((T.toMinutes(start.time) - approval.autoConfirmMinutesBefore) / 1440)), time: T.toTime(T.toMinutes(start.time) - approval.autoConfirmMinutesBefore) } : null,
        warnings: evaluation ? evaluation.warnings : [], scheduledAt: nowIso, createdAt: nowIso, updatedAt: nowIso, requestId
      };
      let lineLinkWrite = null;
      if (actor.kind === 'customer' && content.kind === 'reservation' && customer && customer.lineUserId) {
        const lPath = lineLinkPath(customer.lineUserId);
        const curLink = await tx.get(lPath);
        const savedEmail = customer.email || (curLink.exists ? curLink.data?.email : null) || null;
        lineLinkWrite = {
          path: lPath,
          data: {
            name: customer.name,
            phone: customer.phone,
            ...(savedEmail ? { email: savedEmail } : {}),
            linkedAt: curLink.exists && curLink.data?.linkedAt ? curLink.data.linkedAt : nowIso,
            updatedAt: nowIso
          }
        };
      }
      let karteWrite = null;
      if (config.features.karte && customer && karteCandidateId) {
        // Same transaction as the booking: the カルテ never misses a booking and never gets a phantom one.
        const cur = await tx.get(customerPath(karteCandidateId));
        const base = cur.exists ? cur.data : { id: karteCandidateId, revision: 0, createdAt: isoNow(), notes: [], visits: {}, reservationIds: [] };
        reservation.customerId = karteCandidateId;
        karteWrite = { path: customerPath(karteCandidateId), data: { ...base, visits: base.visits || {}, name: customer.name, phone: customer.phone, email: customer.email || base.email || null,
          lineUserId: customer.lineUserId || base.lineUserId || null, revision: (base.revision || 0) + 1, reservationIds: [...base.reservationIds, id].slice(-500), updatedAt: isoNow() } };
      }
      if (nextLimits) tx.set(limitPath(todayDate), nextLimits);
      if (lineLinkWrite) tx.set(lineLinkWrite.path, lineLinkWrite.data);
      if (karteWrite) tx.set(karteWrite.path, karteWrite.data);
      tx.set(resPath(id), reservation);
      writeDays(tx, days, id, null, occupancyItem(reservation));
      const result = { ok: true, reservation: view(reservation, actor), cancelToken: actor.kind === 'customer' ? tokenFor(id) : null };
      tx.set(opPath(requestId), { requestId, kind: 'create', contentHash: r.hash, result, at: isoNow() });
      events.push({ type: 'created', reservation, actor });
      return { ...result, replayed: false };
    });
    if (!out.replayed) await emit(events);
    return out;
  }

  // ------------------------------------------------------------------ reschedule (store)
  async function reschedule(input, actorInput) {
    const actor = actorOf(actorInput);
    if (actor.kind !== 'store') fail('unauthorized_store_operation');
    const requestId = requestIdOf(input.requestId);
    const hasCouponField = 'couponId' in input;
    const content = { reservationId: input.reservationId, expectedRevision: input.expectedRevision, date: input.date, time: input.time,
      menuIds: input.menuIds || null, variants: input.variants || null,
      ...(hasCouponField ? { couponId: input.couponId || null } : {}),
      durationOverrideMinutes: input.durationOverrideMinutes, force: input.force === true };
    const events = [];
    const out = await store.runTransaction(async tx => {
      events.length = 0;
      const r = await receipt(tx, requestId, 'reschedule', content);
      if (r.replay) return { ...r.replay, replayed: true };
      if (!T.isDate(content.date)) fail('invalid_date');
      const cur = await tx.get(resPath(String(content.reservationId)));
      if (!cur.exists) fail('reservation_not_found');
      const old = cur.data;
      if (!ACTIVE.includes(old.status) || old.kind !== 'reservation') fail('reservation_not_active');
      if (old.revision !== content.expectedRevision) return { ok: false, code: 'revision_conflict', currentRevision: old.revision };
      const { days: newDays, snapshot } = await readDays(tx, content.date);
      const oldRead = await tx.getAll([T.addDays(old.start.date, -1), old.start.date, old.end.date].map(dayPath));
      const days = { ...newDays };
      [T.addDays(old.start.date, -1), old.start.date, old.end.date].forEach((d, i) => { if (!(d in days)) days[d] = oldRead[i].exists ? oldRead[i].data.items : []; });
      const nextCouponId = hasCouponField ? content.couponId : (old.couponId || null);
      const evaluation = evaluator.evaluate({ menuIds: content.menuIds || old.menuIds, variants: content.variants || old.variants, couponId: nextCouponId, date: content.date, time: content.time,
        excludeReservationId: old.id, durationOverrideMinutes: content.durationOverrideMinutes, force: content.force }, snapshot, 'store');
      if (!evaluation.bookable) return evaluationFailure(evaluation);
      const nowIso = isoNow();
      const timeChanged = old.start.date !== evaluation.scheduling.start.date || old.start.time !== evaluation.scheduling.start.time;
      const next = { ...old, revision: old.revision + 1, menuIds: evaluation.inputMenuIds, variants: content.variants || old.variants,
        couponId: evaluation.pricing?.coupon ? evaluation.pricing.coupon.id : null,
        effectiveMenuIds: evaluation.effectiveMenuIds, start: evaluation.scheduling.start, end: evaluation.scheduling.end,
        durationMinutes: evaluation.durationMinutes, pricing: evaluation.pricing, warnings: evaluation.warnings,
        scheduledAt: timeChanged ? nowIso : (old.scheduledAt || old.createdAt), updatedAt: nowIso };
      if (timeChanged) delete next.reminder;
      tx.set(resPath(old.id), next);
      writeDays(tx, days, old.id, occupancyItem(old), occupancyItem(next));
      const result = { ok: true, reservation: view(next, actor) };
      tx.set(opPath(requestId), { requestId, kind: 'reschedule', contentHash: r.hash, result, at: isoNow() });
      events.push({ type: 'rescheduled', reservation: next, previous: old, actor });
      return { ...result, replayed: false };
    });
    if (!out.replayed) await emit(events);
    return out;
  }

  // ------------------------------------------------------------------ status transitions
  // cancel (customer with cancelToken, or store with expectedRevision), approve / reject (store).
  async function transition(input, actorInput, kind) {
    const actor = actorOf(actorInput);
    if (kind !== 'cancel' && actor.kind !== 'store') fail('unauthorized_store_operation');
    const requestId = requestIdOf(input.requestId);
    let cancelReason = null;
    if (kind === 'cancel' && actor.kind === 'store') {
      cancelReason = input.reason === undefined || input.reason === null || input.reason === '' ? 'customer_request' : input.reason;
      if (!['store', 'customer_request'].includes(cancelReason)) fail('invalid_cancel_reason');
    }
    const content = { reservationId: input.reservationId, expectedRevision: input.expectedRevision ?? null, by: actor.kind, ...(cancelReason ? { reason: cancelReason } : {}) };
    const events = [];
    const out = await store.runTransaction(async tx => {
      events.length = 0;
      const r = await receipt(tx, requestId, kind, content);
      if (r.replay) return { ...r.replay, replayed: true };
      const cur = await tx.get(resPath(String(content.reservationId)));
      if (!cur.exists) fail(actor.kind === 'customer' ? 'forbidden' : 'reservation_not_found');
      const old = cur.data;
      if (actor.kind === 'customer') {
        if (input.lineUserId) {
          if (!old.customer?.lineUserId || old.customer.lineUserId !== String(input.lineUserId)) fail('forbidden');
        } else if (!tokenMatches(old.id, input.cancelToken)) {
          fail('forbidden');
        }
      } else if (old.revision !== content.expectedRevision) {
        return { ok: false, code: 'revision_conflict', currentRevision: old.revision };
      }
      const allowed = { cancel: ACTIVE, approve: ['pending'], reject: ['pending'] }[kind];
      if (!allowed.includes(old.status)) return { ok: false, code: 'invalid_status', status: old.status };
      if (actor.kind === 'customer') {
        const limit = config.booking.customerCancelMinutesBefore ?? 0, c = clock();
        if (T.absolute(old.start.date, old.start.time) - T.absolute(c.date, c.time) < limit) return { ok: false, code: 'cancel_deadline_passed' };
      }
      const status = { cancel: 'cancelled', approve: 'confirmed', reject: 'rejected' }[kind];
      const frees = status !== 'confirmed';
      let days = null;
      if (frees) {
        const dates = datesOf(old.start, old.end);
        const docs = await tx.getAll(dates.map(dayPath));
        days = Object.fromEntries(dates.map((d, i) => [d, docs[i].exists ? docs[i].data.items : []]));
      }
      const next = { ...old, revision: old.revision + 1, status, approvalDeadline: null, ...(cancelReason ? { cancelReason } : {}), updatedAt: isoNow() };
      tx.set(resPath(old.id), next);
      if (frees) writeDays(tx, days, old.id, occupancyItem(old), null);
      const result = { ok: true, reservation: view(next, actor) };
      tx.set(opPath(requestId), { requestId, kind, contentHash: r.hash, result, at: isoNow() });
      events.push({ type: { cancel: 'cancelled', approve: 'approved', reject: 'rejected' }[kind], reservation: next, actor, ...(cancelReason ? { cancelReason } : {}) });
      return { ...result, replayed: false };
    });
    if (out.ok && !out.replayed) await emit(events);
    return out;
  }
  const cancel = (input, actor) => transition(input, actor, 'cancel');
  const approve = (input, actor) => transition(input, actor, 'approve');
  const reject = (input, actor) => transition(input, actor, 'reject');

  // Pending customer bookings become confirmed automatically shortly before the start.
  // Call this from a scheduler (cron, Cloud Scheduler, GAS time trigger ...).
  async function autoConfirmDue() {
    const c = clock(), nowKey = c.date + ' ' + c.time, done = [];
    for (const { data } of await store.list('reservations/')) {
      if (data.status !== 'pending' || !data.approvalDeadline) continue;
      if (data.approvalDeadline.date + ' ' + data.approvalDeadline.time > nowKey) continue;
      const events = [];
      const next = await store.runTransaction(async tx => {
        events.length = 0;
        const cur = await tx.get(resPath(data.id));
        if (!cur.exists || cur.data.status !== 'pending') return null;
        const n = { ...cur.data, revision: cur.data.revision + 1, status: 'confirmed', approvalDeadline: null, updatedAt: isoNow() };
        tx.set(resPath(n.id), n);
        events.push({ type: 'auto_confirmed', reservation: n, actor: { kind: 'system' } });
        return n;
      });
      if (next) { done.push(next.id); await emit(events); }
    }
    return done;
  }

  // Claims confirmed reservations due for a reminder (config.notify.reminder).
  // Writes reminder: { for, claimedAt } inside a transaction before sending, without incrementing revision.
  async function claimDueReminders() {
    const rem = config.notify.reminder;
    if (!rem || !rem.enabled) return [];
    const c = clock();
    if (c.time < rem.time) return [];
    const targetDate = T.addDays(c.date, rem.daysBefore);
    const triggerKey = c.date + ' ' + rem.time;
    const nowKey = c.date + ' ' + c.time;
    const isDue = r => {
      if (!r || r.status !== 'confirmed' || r.kind !== 'reservation') return false;
      if (r.start.date !== targetDate) return false;
      const forKey = r.start.date + ' ' + r.start.time;
      if (forKey <= nowKey) return false;
      if (r.reminder && r.reminder.for === forKey) return false;
      const basis = r.scheduledAt || r.createdAt;
      if (basis) {
        const sc = T.clockIn(tz, new Date(basis));
        if (sc.date + ' ' + sc.time >= triggerKey) return false;
      }
      return true;
    };
    const claimed = [];
    for (const { data } of await store.list('reservations/')) {
      if (!isDue(data)) continue;
      const rec = await store.runTransaction(async tx => {
        const cur = await tx.get(resPath(data.id));
        if (!cur.exists || !isDue(cur.data)) return null;
        const r = cur.data;
        const next = { ...r, reminder: { for: r.start.date + ' ' + r.start.time, claimedAt: isoNow() } };
        tx.set(resPath(r.id), next);
        return next;
      });
      if (rec) claimed.push(rec);
    }
    return claimed;
  }

  // Records whether a claimed reminder succeeded (sentAt), failed (error), or was skipped (skippedAt). Never increments revision.
  async function recordReminderResult(reservationId, { forKey, sent = false, skipped = false, error = null } = {}) {
    return store.runTransaction(async tx => {
      const cur = await tx.get(resPath(String(reservationId)));
      if (!cur.exists) return null;
      const r = cur.data;
      if (!r.reminder || (forKey && r.reminder.for !== forKey)) return null;
      const reminder = sent
        ? { for: r.reminder.for, claimedAt: r.reminder.claimedAt, sentAt: isoNow() }
        : skipped
          ? { for: r.reminder.for, claimedAt: r.reminder.claimedAt, skippedAt: isoNow() }
          : { ...r.reminder, error: String(error || 'send_failed').slice(0, 500) };
      const next = { ...r, reminder };
      tx.set(resPath(r.id), next);
      return next;
    });
  }

  // ------------------------------------------------------------------ reads
  // excludeReservationId: leave one booking out of the occupancy (moving that booking to another time).
  async function availability({ menuIds, variants, couponId = null, startDate, days = 7, excludeReservationId = null }, actorInput) {
    const actor = actorOf(actorInput);
    if (!T.isDate(startDate) || !Number.isSafeInteger(days) || days < 1 || days > 31) fail('invalid_range');
    const dates = Array.from({ length: days + 2 }, (_, i) => T.addDays(startDate, i - 1));
    const docs = await Promise.all(dates.map(d => store.get(dayPath(d))));
    const settings = await store.get(SETTINGS);
    const occupancy = docs.flatMap(d => d.exists ? d.data.items : []).filter((r, i, all) => all.findIndex(x => x.id === r.id) === i && r.id !== excludeReservationId);
    const snapshot = { now: clock(), occupancy, specialDays: settings.exists ? settings.data.days : {} };
    return evaluator.evaluateDays({ menuIds, variants, couponId, startDate }, snapshot, days, actor.kind);
  }

  async function getReservation(id, actorInput, cancelToken) {
    const actor = actorOf(actorInput);
    const d = await store.get(resPath(String(id)));
    if (!d.exists) return null;
    if (actor.kind === 'customer' && !tokenMatches(d.data.id, cancelToken)) fail('forbidden');
    return view(d.data, actor);
  }

  async function listReservations({ from, to, includeInactive = false }, actorInput) {
    const actor = actorOf(actorInput);
    if (actor.kind !== 'store') fail('unauthorized_store_operation');
    if (!T.isDate(from) || !T.isDate(to) || to < from) fail('invalid_range');
    return (await store.list('reservations/')).map(x => x.data)
      .filter(r => r.start.date >= from && r.start.date <= to && (includeInactive || ACTIVE.includes(r.status)))
      .sort((a, b) => (a.start.date + a.start.time < b.start.date + b.start.time ? -1 : 1));
  }

  // Business hours for a date range (store only): merges weekly hours, closedRules, config specialDays and saved specialDays.
  async function listBusinessDays({ from, to }, actorInput) {
    const actor = actorOf(actorInput);
    if (actor.kind !== 'store') fail('unauthorized_store_operation');
    if (!T.isDate(from) || !T.isDate(to) || to < from || T.dayNumber(to) - T.dayNumber(from) > 90) fail('invalid_range');
    const settings = await store.get(SETTINGS);
    const specialDays = settings.exists ? settings.data.days : {};
    const out = {};
    for (let d = from; d <= to; d = T.addDays(d, 1)) out[d] = dayHours(config, d, specialDays);
    return out;
  }

  // 臨時休業・臨時営業. value: {closed:true} | {open, close} | null (remove).
  async function setSpecialDay({ date, value }, actorInput) {
    const actor = actorOf(actorInput);
    if (actor.kind !== 'store') fail('unauthorized_store_operation');
    if (!T.isDate(date)) fail('invalid_date');
    return store.runTransaction(async tx => {
      const cur = await tx.get(SETTINGS);
      const days = { ...(cur.exists ? cur.data.days : {}) };
      if (value === null) delete days[date];
      else Object.assign(days, normalizeSpecialDays({ [date]: value }));
      tx.set(SETTINGS, { days });
      return days;
    });
  }

  // ------------------------------------------------------------------ LINE links & self-service
  async function getLineLink(lineUserId) {
    if (!lineUserId || typeof lineUserId !== 'string') return null;
    const d = await store.get(lineLinkPath(lineUserId));
    return d.exists && d.data ? { ...d.data } : null;
  }

  async function unlinkLine(lineUserId) {
    if (!lineUserId || typeof lineUserId !== 'string') return { ok: true, unlinked: false };
    const p = lineLinkPath(lineUserId);
    const removed = await store.runTransaction(async tx => {
      const cur = await tx.get(p);
      if (!cur.exists) return false;
      tx.delete(p);
      return true;
    });
    return { ok: true, unlinked: removed };
  }

  async function listLineReservations(lineUserId) {
    if (!lineUserId || typeof lineUserId !== 'string') return [];
    const c = clock();
    const nowKey = c.date + ' ' + c.time;
    const limit = config.booking.customerCancelMinutesBefore ?? 0;
    const nowAbs = T.absolute(c.date, c.time);
    return (await store.list('reservations/'))
      .map(x => x.data)
      .filter(r => r && r.kind === 'reservation' && ACTIVE.includes(r.status) && r.customer?.lineUserId === lineUserId && (r.start.date + ' ' + r.start.time) >= nowKey)
      .sort((a, b) => (a.start.date + a.start.time < b.start.date + b.start.time ? -1 : 1))
      .map(r => ({
        ...view(r, { kind: 'customer' }),
        canCancel: T.absolute(r.start.date, r.start.time) - nowAbs >= limit
      }));
  }

  // ------------------------------------------------------------------ カルテ (store only, features.karte)
  function karteActor(actorInput) {
    const actor = actorOf(actorInput);
    if (actor.kind !== 'store') fail('unauthorized_store_operation');
    if (!config.features.karte) fail('karte_disabled');
    return actor;
  }
  const customerSummary = c => ({
    id: c.id, name: c.name, phone: c.phone, email: c.email || null,
    line: !!c.lineUserId, visits: (c.reservationIds || []).length,
    noteCount: (c.notes || []).length,
    firstVisitBefore: c.firstVisitBefore || null,
    revision: c.revision || 0, updatedAt: c.updatedAt
  });

  function validateFirstVisitBefore(value) {
    if (value === null || value === '') return null;
    if (typeof value !== 'string') fail('invalid_first_visit_before');
    const trimmed = value.normalize('NFKC').trim();
    if (!trimmed) return null;
    if (trimmed.length > 40 || /[\u0000-\u001f\u007f]/.test(trimmed)) fail('invalid_first_visit_before');
    return trimmed;
  }

  function validateVisitText(value) {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') fail('invalid_visit_record');
    const trimmed = value.trim();
    if (trimmed.length > 2000) fail('invalid_visit_record');
    return trimmed;
  }

  // Search by name (partial, spaces ignored) or phone (digits). Empty query: most recent first.
  // Supports offset/limit pagination and excludes merged-away records.
  async function searchCustomers({ query = '', limit = 50, offset = 0 } = {}, actorInput) {
    karteActor(actorInput);
    const q = String(query).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    const phoneQuery = /^[\d-]{3,}$/.test(q) ? q.replace(/-/g, '') : null;
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const off = Math.max(Math.floor(Number(offset) || 0), 0);
    return (await store.list('customers/')).map(x => x.data)
      .filter(c => c && !c.mergedInto)
      .filter(c => !q || (phoneQuery ? c.phone.includes(phoneQuery) : c.name.replace(/\s+/g, '').toLowerCase().includes(q)))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(off, off + lim)
      .map(customerSummary);
  }

  // Register a new customer karte without creating a reservation.
  // If an active karte with the same name + phone already exists, returns customer_already_exists with that customer.
  async function createCustomer({ name, phone, email = null, firstVisitBefore = null } = {}, actorInput) {
    karteActor(actorInput);
    const customer = validateCustomer({ name, phone, email });
    const fvb = validateFirstVisitBefore(firstVisitBefore);
    const tn = normName(customer.name), tp = normPhone(customer.phone);
    const allCust = (await store.list('customers/')).map(x => x.data);
    const dup = allCust.find(c => c && !c.mergedInto && normName(c.name) === tn && normPhone(c.phone) === tp);
    if (dup) return { ok: false, code: 'customer_already_exists', existingCustomer: customerSummary(dup) };

    let id = customerKeyOf(customer);
    const existingById = allCust.find(c => c && c.id === id);
    if (existingById && existingById.mergedInto) {
      id = 'c' + crypto.createHash('sha256').update('cust:' + uuid()).digest('hex').slice(0, 24);
    }

    return store.runTransaction(async tx => {
      const cur = await tx.get(customerPath(id));
      if (cur.exists && !cur.data.mergedInto) {
        return { ok: false, code: 'customer_already_exists', existingCustomer: customerSummary(cur.data) };
      }
      const nowIso = isoNow();
      const doc = {
        id, revision: 1, createdAt: nowIso, updatedAt: nowIso,
        name: customer.name, phone: customer.phone, email: customer.email || null,
        lineUserId: null, profileNote: '', firstVisitBefore: fvb,
        notes: [], visits: {}, reservationIds: []
      };
      tx.set(customerPath(id), doc);
      return { ok: true, customer: customerSummary(doc) };
    });
  }

  // One customer: profile, visit stats (computed dynamically from history), upcoming/past bookings, visit records, and notes.
  async function getCustomer(customerId, actorInput) {
    karteActor(actorInput);
    const d = await store.get(customerPath(String(customerId)));
    if (!d.exists || d.data.mergedInto) return null;
    const c = d.data;
    const cNow = clock();
    const nowKey = cNow.date + ' ' + cNow.time;
    const uniqueIds = [...new Set(c.reservationIds || [])];
    const res = await Promise.all(uniqueIds.map(id => store.get(resPath(id))));
    const rawReservations = res.filter(x => x.exists && x.data).map(x => x.data);

    // Completed visits: confirmed reservations whose start time has already passed (salon timeZone).
    const completedVisits = rawReservations
      .filter(r => r.kind === 'reservation' && r.status === 'confirmed' && (r.start.date + ' ' + r.start.time) < nowKey)
      .sort((a, b) => (a.start.date + ' ' + a.start.time < b.start.date + ' ' + b.start.time ? -1 : 1));
    const visitCount = completedVisits.length;
    const firstVisitDate = visitCount ? completedVisits[0].start.date : null;
    const lastVisitDate = visitCount ? completedVisits[visitCount - 1].start.date : null;

    const visitMap = c.visits && typeof c.visits === 'object' ? c.visits : {};
    const toItem = r => ({
      id: r.id, date: r.start.date, time: r.start.time, endTime: r.end.time,
      status: r.status, cancelReason: r.cancelReason || null,
      menus: (r.pricing?.items || []).map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name),
      coupon: r.pricing?.coupon || null, total: r.pricing?.total || null, note: r.note || null,
      visitRecord: visitMap[r.id] || null
    });

    const sortedDesc = [...rawReservations].sort((a, b) => (a.start.date + ' ' + a.start.time < b.start.date + ' ' + b.start.time ? 1 : -1));
    const history = sortedDesc.map(toItem);
    const upcoming = rawReservations
      .filter(r => ACTIVE.includes(r.status) && (r.start.date + ' ' + r.start.time) >= nowKey)
      .sort((a, b) => (a.start.date + ' ' + a.start.time < b.start.date + ' ' + b.start.time ? -1 : 1))
      .map(toItem);
    const upcomingIds = new Set(upcoming.map(u => u.id));
    const past = sortedDesc.filter(r => !upcomingIds.has(r.id)).map(toItem);

    return {
      ...customerSummary(c),
      email: c.email || null,
      profileNote: c.profileNote || '',
      firstVisitBefore: c.firstVisitBefore || null,
      visitCount,
      firstVisitDate,
      lastVisitDate,
      visitRecords: visitMap,
      notes: [...(c.notes || [])].reverse(),
      upcoming,
      past,
      history
    };
  }

  // 施術メモ: appended, never rewritten. requestId makes a resent request harmless.
  async function addCustomerNote({ requestId, customerId, text, reservationId = null }, actorInput) {
    const actor = karteActor(actorInput);
    requestIdOf(requestId);
    const body = typeof text === 'string' ? text.trim() : '';
    if (!body || body.length > 2000) fail('invalid_note');
    return store.runTransaction(async tx => {
      const cur = await tx.get(customerPath(String(customerId)));
      if (!cur.exists || cur.data.mergedInto) fail('customer_not_found');
      if (cur.data.notes.some(n => n.requestId === requestId)) return { ok: true, replayed: true };
      const note = { id: uuid(), requestId, at: isoNow(), staffId: actor.staffId, text: body, reservationId: reservationId ? String(reservationId) : null };
      tx.set(customerPath(cur.data.id), { ...cur.data, notes: [...cur.data.notes, note].slice(-300), revision: (cur.data.revision || 0) + 1, updatedAt: isoNow() });
      return { ok: true, replayed: false, note };
    });
  }

  // お客様の基本メモ (アレルギー・好みなど、上書き) & システム導入前からの来店歴メモ. expectedRevision guards against concurrent edits.
  async function setCustomerProfileNote({ customerId, profileNote, firstVisitBefore, expectedRevision }, actorInput) {
    karteActor(actorInput);
    const hasNote = profileNote !== undefined;
    const hasBefore = firstVisitBefore !== undefined;
    let body;
    if (hasNote) {
      body = typeof profileNote === 'string' ? profileNote.trim() : '';
      if (body.length > 2000) fail('invalid_note');
    }
    const fvb = hasBefore ? validateFirstVisitBefore(firstVisitBefore) : undefined;
    return store.runTransaction(async tx => {
      const cur = await tx.get(customerPath(String(customerId)));
      if (!cur.exists || cur.data.mergedInto) fail('customer_not_found');
      if ((cur.data.revision || 0) !== expectedRevision) return { ok: false, code: 'revision_conflict', currentRevision: cur.data.revision || 0 };
      const next = {
        ...cur.data,
        ...(hasNote ? { profileNote: body } : {}),
        ...(hasBefore ? { firstVisitBefore: fvb } : {}),
        revision: (cur.data.revision || 0) + 1,
        updatedAt: isoNow()
      };
      tx.set(customerPath(cur.data.id), next);
      return { ok: true, revision: next.revision, firstVisitBefore: next.firstVisitBefore || null };
    });
  }

  // 来店ごとの施術記録: stored under customers/<id>.visits[<reservationId>], overwritten with revision check.
  // Cannot be recorded for cancelled (or rejected) reservations.
  async function setCustomerVisitRecord({ customerId, reservationId, treatment = '', recipe = '', memo = '', expectedRevision }, actorInput) {
    const actor = karteActor(actorInput);
    const cid = String(customerId || '');
    const ridStr = String(reservationId || '');
    if (!cid || !ridStr) fail('reservation_not_found');
    const cleanTreatment = validateVisitText(treatment);
    const cleanRecipe = validateVisitText(recipe);
    const cleanMemo = validateVisitText(memo);
    return store.runTransaction(async tx => {
      const [curDoc, resDoc] = await tx.getAll([customerPath(cid), resPath(ridStr)]);
      if (!curDoc.exists || curDoc.data.mergedInto) fail('customer_not_found');
      if (!resDoc.exists) fail('reservation_not_found');
      const cur = curDoc.data;
      const resData = resDoc.data;
      const belongs = resData.customerId === cur.id || (cur.reservationIds || []).includes(resData.id);
      if (!belongs) fail('reservation_not_found');
      if (resData.status === 'cancelled' || resData.status === 'rejected') {
        return { ok: false, code: 'cannot_record_cancelled_visit', status: resData.status };
      }
      if ((cur.revision || 0) !== expectedRevision) {
        return { ok: false, code: 'revision_conflict', currentRevision: cur.revision || 0 };
      }
      const nowIso = isoNow();
      const visit = {
        treatment: cleanTreatment,
        recipe: cleanRecipe,
        memo: cleanMemo,
        updatedAt: nowIso,
        staffId: actor.staffId
      };
      const visits = { ...(cur.visits && typeof cur.visits === 'object' ? cur.visits : {}), [resData.id]: visit };
      const next = { ...cur, visits, revision: (cur.revision || 0) + 1, updatedAt: nowIso };
      tx.set(customerPath(cur.id), next);
      return { ok: true, revision: next.revision, visit };
    });
  }

  // 同じ人のカルテを統合: targetId (残す方) <- sourceId (消す方).
  // Phase 1 merges customer data & records mergeState on source atomically; Phase 2 rewrites source's reservations
  // in batches so an interrupted merge can be resumed safely without duplicating notes or profileNote.
  async function mergeCustomers({ targetId, sourceId, batchSize = 20 }, actorInput) {
    karteActor(actorInput);
    const tId = String(targetId || '');
    const sId = String(sourceId || '');
    if (!tId || !sId) fail('customer_not_found');
    if (tId === sId) fail('same_customer');
    const chunkSize = Math.min(Math.max(Math.floor(Number(batchSize) || 20), 1), 100);

    // Scan any reservations pointing to sourceId in case reservationIds was ever truncated.
    const extraSourceResIds = (await store.list('reservations/'))
      .map(x => x.data)
      .filter(r => r && r.customerId === sId)
      .map(r => r.id);

    const phase1 = await store.runTransaction(async tx => {
      const [targetDoc, sourceDoc] = await tx.getAll([customerPath(tId), customerPath(sId)]);
      if (!targetDoc.exists || !sourceDoc.exists) fail('customer_not_found');
      const target = targetDoc.data;
      const source = sourceDoc.data;
      if (target.mergedInto) return { ok: false, code: 'customer_already_merged' };

      // Resume path: source was already merged into target in Phase 1.
      if (source.mergedInto) {
        if (source.mergedInto !== target.id) return { ok: false, code: 'customer_already_merged' };
        const st = source.mergeState;
        if (st && st.status === 'in_progress') {
          const pending = [...new Set([...(st.pendingReservationIds || []), ...extraSourceResIds])];
          return { ok: true, resumed: true, pending };
        }
        // Already completed; check if any stray reservation still points to source.
        if (extraSourceResIds.length) {
          const nowIso = isoNow();
          tx.set(customerPath(source.id), {
            ...source,
            mergeState: { targetId: target.id, status: 'in_progress', pendingReservationIds: extraSourceResIds, startedAt: st?.startedAt || nowIso },
            updatedAt: nowIso
          });
          return { ok: true, resumed: true, pending: extraSourceResIds };
        }
        return { ok: true, alreadyCompleted: true, pending: [] };
      }

      // Fresh merge: forbid merging two different LINE users.
      if (target.lineUserId && source.lineUserId && target.lineUserId !== source.lineUserId) {
        return { ok: false, code: 'different_line_users' };
      }

      const nowIso = isoNow();
      const sourceResIds = [...new Set([...(source.reservationIds || []), ...extraSourceResIds])];
      const mergedResIds = [...new Set([...(target.reservationIds || []), ...sourceResIds])];

      // Merge visit records: preserve target's newer or equal record on key collision.
      const mergedVisits = { ...(source.visits && typeof source.visits === 'object' ? source.visits : {}) };
      const targetVisits = target.visits && typeof target.visits === 'object' ? target.visits : {};
      for (const [k, v] of Object.entries(targetVisits)) {
        if (!mergedVisits[k] || (v.updatedAt || '') >= (mergedVisits[k].updatedAt || '')) {
          mergedVisits[k] = v;
        }
      }

      // Merge notes chronologically without duplicates.
      const noteMap = new Map();
      for (const n of [...(target.notes || []), ...(source.notes || [])]) {
        const key = n.id || n.requestId || `${n.at}:${n.text}`;
        if (!noteMap.has(key)) noteMap.set(key, n);
      }
      const mergedNotes = [...noteMap.values()].sort((a, b) => ((a.at || '') < (b.at || '') ? -1 : (a.at || '') > (b.at || '') ? 1 : 0));

      // Merge profileNote: concatenate if both are non-empty and distinct.
      const tNote = (target.profileNote || '').trim();
      const sNote = (source.profileNote || '').trim();
      const mergedProfileNote = tNote && sNote ? (tNote === sNote ? tNote : `${tNote}\n\n${sNote}`) : (tNote || sNote || '');

      const nextTarget = {
        ...target,
        email: target.email || source.email || null,
        lineUserId: target.lineUserId || source.lineUserId || null,
        profileNote: mergedProfileNote,
        firstVisitBefore: target.firstVisitBefore || source.firstVisitBefore || null,
        visits: mergedVisits,
        notes: mergedNotes,
        reservationIds: mergedResIds,
        revision: (target.revision || 0) + 1,
        updatedAt: nowIso
      };

      const mergeState = {
        targetId: target.id,
        status: sourceResIds.length ? 'in_progress' : 'completed',
        pendingReservationIds: sourceResIds,
        startedAt: nowIso,
        ...(sourceResIds.length ? {} : { completedAt: nowIso })
      };

      const nextSource = {
        ...source,
        mergedInto: target.id,
        mergeState,
        revision: (source.revision || 0) + 1,
        updatedAt: nowIso
      };

      tx.set(customerPath(target.id), nextTarget);
      tx.set(customerPath(source.id), nextSource);
      return { ok: true, resumed: false, pending: sourceResIds };
    });

    if (!phase1.ok) return phase1;
    if (phase1.alreadyCompleted) {
      return { ok: true, targetId: tId, sourceId: sId, rewrittenReservations: 0, alreadyCompleted: true };
    }

    // Phase 2: rewrite customerId on source's reservations in batches, updating mergeState atomically per batch.
    let remaining = [...phase1.pending];
    let rewritten = 0;
    while (remaining.length > 0) {
      const chunk = remaining.slice(0, chunkSize);
      const batchResult = await store.runTransaction(async tx => {
        const docs = await tx.getAll([customerPath(sId), ...chunk.map(resPath)]);
        const srcDoc = docs[0];
        if (!srcDoc.exists || srcDoc.data.mergedInto !== tId) fail('customer_not_found');
        const src = srcDoc.data;
        const nowIso = isoNow();
        let changed = 0;
        for (let i = 0; i < chunk.length; i++) {
          const rDoc = docs[i + 1];
          if (rDoc.exists && rDoc.data && rDoc.data.customerId !== tId) {
            tx.set(resPath(chunk[i]), { ...rDoc.data, customerId: tId, updatedAt: nowIso });
            changed++;
          }
        }
        const doneSet = new Set(chunk);
        const curPending = Array.isArray(src.mergeState?.pendingReservationIds) ? src.mergeState.pendingReservationIds : remaining;
        const nextPending = curPending.filter(id => !doneSet.has(id));
        const nextState = nextPending.length
          ? { ...(src.mergeState || { targetId: tId }), targetId: tId, status: 'in_progress', pendingReservationIds: nextPending }
          : { ...(src.mergeState || { targetId: tId }), targetId: tId, status: 'completed', pendingReservationIds: [], completedAt: nowIso };
        tx.set(customerPath(sId), { ...src, mergeState: nextState, updatedAt: nowIso });
        return { changed, nextPending };
      });
      rewritten += batchResult.changed;
      remaining = batchResult.nextPending;
    }

    return { ok: true, targetId: tId, sourceId: sId, rewrittenReservations: rewritten, resumed: !!phase1.resumed };
  }

  // このお客様を削除: refuses if any active upcoming reservation exists.
  // Anonymizes customer PII on all past/inactive reservations (preserving date/menu/pricing as sales records),
  // deletes the karte (and any merged-into-it source kartes) and deletes lineLinks.
  async function deleteCustomer({ customerId, confirmName }, actorInput) {
    karteActor(actorInput);
    const cid = String(customerId || '');
    if (!cid) fail('customer_not_found');
    const cDoc = await store.get(customerPath(cid));
    if (!cDoc.exists || cDoc.data.mergedInto) fail('customer_not_found');
    const c = cDoc.data;

    if (confirmName !== undefined && normName(confirmName) !== normName(c.name)) {
      return { ok: false, code: 'confirm_name_mismatch' };
    }

    const cNow = clock();
    const nowKey = cNow.date + ' ' + cNow.time;
    const allCustomers = (await store.list('customers/')).map(x => x.data).filter(Boolean);
    const mergedSources = allCustomers.filter(x => x.mergedInto === cid);
    const lineUserIds = [...new Set([c.lineUserId, ...mergedSources.map(x => x.lineUserId)].filter(Boolean))];

    const allRes = (await store.list('reservations/')).map(x => x.data).filter(Boolean);
    const linkedIds = new Set(c.reservationIds || []);
    for (const ms of mergedSources) for (const rid of (ms.reservationIds || [])) linkedIds.add(rid);
    const relatedRes = allRes.filter(r =>
      linkedIds.has(r.id) ||
      r.customerId === cid ||
      mergedSources.some(ms => r.customerId === ms.id) ||
      (r.customer?.lineUserId && lineUserIds.includes(r.customer.lineUserId))
    );

    const upcoming = relatedRes.filter(r =>
      r.kind === 'reservation' && ACTIVE.includes(r.status) && (r.start.date + ' ' + r.start.time) >= nowKey
    );
    if (upcoming.length > 0) {
      return { ok: false, code: 'has_upcoming_reservations', upcomingCount: upcoming.length };
    }

    // Anonymize reservations in batches (20 per transaction).
    const resIdsToClean = [...new Set(relatedRes.map(r => r.id))];
    let anonymized = 0;
    const chunkSize = 20;
    for (let i = 0; i < resIdsToClean.length; i += chunkSize) {
      const chunk = resIdsToClean.slice(i, i + chunkSize);
      const out = await store.runTransaction(async tx => {
        const docs = await tx.getAll([customerPath(cid), ...chunk.map(resPath)]);
        if (!docs[0].exists) fail('customer_not_found');
        const nowIso = isoNow();
        const checkNow = clock();
        const checkKey = checkNow.date + ' ' + checkNow.time;
        const toWrite = [];
        for (let j = 0; j < chunk.length; j++) {
          const rDoc = docs[j + 1];
          if (!rDoc.exists || !rDoc.data) continue;
          const r = rDoc.data;
          if (r.kind === 'reservation' && ACTIVE.includes(r.status) && (r.start.date + ' ' + r.start.time) >= checkKey) {
            return { blocked: true };
          }
          const next = {
            ...r,
            customer: { name: '削除済みのお客様', phone: '', email: null, lineUserId: null },
            updatedAt: nowIso
          };
          delete next.customerId;
          toWrite.push({ path: resPath(r.id), data: next });
        }
        for (const w of toWrite) tx.set(w.path, w.data);
        return { blocked: false, count: toWrite.length };
      });
      if (out.blocked) return { ok: false, code: 'has_upcoming_reservations', upcomingCount: 1 };
      anonymized += out.count;
    }

    // Delete karte, any merged source kartes, and associated lineLinks atomically.
    const linkPaths = lineUserIds.map(lineLinkPath);
    const delOut = await store.runTransaction(async tx => {
      const paths = [customerPath(cid), ...mergedSources.map(m => customerPath(m.id)), ...linkPaths];
      const docs = await tx.getAll(paths);
      if (!docs[0].exists) fail('customer_not_found');
      const curIds = docs[0].data.reservationIds || [];
      const missed = curIds.filter(id => !resIdsToClean.includes(id));
      if (missed.length) return { retryNeeded: true };
      tx.delete(customerPath(cid));
      for (let i = 0; i < mergedSources.length; i++) {
        if (docs[1 + i].exists) tx.delete(customerPath(mergedSources[i].id));
      }
      let deletedLinks = 0;
      for (let i = 0; i < linkPaths.length; i++) {
        if (docs[1 + mergedSources.length + i].exists) {
          tx.delete(linkPaths[i]);
          deletedLinks++;
        }
      }
      return { retryNeeded: false, deletedLinks };
    });
    if (delOut.retryNeeded) {
      return { ok: false, code: 'has_upcoming_reservations', upcomingCount: 1 };
    }

    return { ok: true, deletedCustomerId: cid, anonymizedReservations: anonymized, deletedLineLink: delOut.deletedLinks > 0 };
  }

  return Object.freeze({ config, evaluator, listMenus: evaluator.listMenus, listCoupons: evaluator.listCoupons, create, reschedule, cancel, approve, reject,
    autoConfirmDue, claimDueReminders, recordReminderResult, cancelTokenFor: tokenFor,
    availability, getReservation, listReservations, listBusinessDays, setSpecialDay,
    getLineLink, unlinkLine, listLineReservations,
    searchCustomers, createCustomer, getCustomer, addCustomerNote, setCustomerProfileNote, setCustomerVisitRecord, mergeCustomers, deleteCustomer });
}

module.exports = { createBookingService, defaultValidateCustomer, customerKeyOf, maskPhone, lineLinkPathOf, canonical, sha256 };
