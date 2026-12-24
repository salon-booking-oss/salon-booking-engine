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
const { normalizeConfig, mergeMenusWithConfig, assertMenusKeepReferencedIds, normalizeSpecialDays, normalizeBusinessHoursSchedule, normalizeOverrides, applyConfigOverrides, businessHoursForDate, dayHours } = require('./config.cjs');
const { createEvaluator, cleanAnswers } = require('./evaluate.cjs');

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

function conversationPathOf(lineUserId) {
  return 'conversations/' + crypto.createHash('sha256').update('line:' + String(lineUserId), 'utf8').digest('hex').slice(0, 40);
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

// Where each reminder kind keeps its claim on a reservation.
const REMINDER_FIELD = Object.freeze({ dayBefore: 'reminder', sameDay: 'sameDayReminder' });

function createBookingService({
  config: rawConfig, store, now = () => new Date(), uuid = () => crypto.randomUUID(),
  cancelSecret = null, hooks = {}, validateCustomer = defaultValidateCustomer, extension = null
}) {
  const config = normalizeConfig(rawConfig);
  const evaluator = createEvaluator(config, { extension });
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
  const notifPath = id => 'notifications/' + id;
  const deletionPath = id => 'deletions/' + id;
  const limitPath = date => 'limits/' + date;
  const hashKey = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
  const SETTINGS = 'settings/specialDays';
  const OVERRIDES = 'settings/overrides';
  // 口コミ案内: when links were (last) registered, and per-customer state (last sent / stopped), keyed by customerKeyOf.
  const REVIEW_STATE = 'settings/reviewRequestState';
  const reviewPath = key => 'reviewRequests/' + key;
  const customerPath = id => 'customers/' + id;
  const lineLinkPath = lineLinkPathOf;
  const convPath = conversationPathOf;
  const normName = s => String(s || '').normalize('NFKC').replace(/\s+/g, '');
  const normPhone = s => String(s || '').normalize('NFKC').replace(/[-\s()]/g, '');
  const normEmail = s => (s === undefined || s === null || s === '' ? '' : String(s).trim().toLowerCase());

  // Effective config = config.json + settings/overrides (single-entry cache keyed by canonical values).
  let cachedOvKey = '';
  let cachedOvRes = { effConfig: config, effEvaluator: evaluator };
  function resolveEffective(overrideDoc) {
    const vals = overrideDoc && overrideDoc.exists && overrideDoc.data && overrideDoc.data.values ? overrideDoc.data.values : null;
    if (!vals || !Object.keys(vals).length) return { effConfig: config, effEvaluator: evaluator };
    const key = canonical(vals);
    if (key === cachedOvKey) return cachedOvRes;
    const effConfig = applyConfigOverrides(rawConfig, vals);
    const effEvaluator = createEvaluator(effConfig, { extension });
    cachedOvKey = key;
    cachedOvRes = { effConfig, effEvaluator };
    return cachedOvRes;
  }

  // Reads (inside tx) the occupancy around `date`, specialDays, and overrides so stale settings can never book.
  async function readDays(tx, date) {
    const dates = [T.addDays(date, -1), date, T.addDays(date, 1)];
    const [prev, cur, next, settings, overrides] = await tx.getAll([...dates.map(dayPath), SETTINGS, OVERRIDES]);
    const days = Object.fromEntries([prev, cur, next].map((d, i) => [dates[i], d.exists ? d.data.items : []]));
    const occupancy = Object.values(days).flat().filter((r, i, all) => all.findIndex(x => x.id === r.id) === i);
    const { effConfig, effEvaluator } = resolveEffective(overrides);
    return { days, snapshot: { now: clock(), occupancy, specialDays: settings.exists ? settings.data.days : {} }, effConfig, effEvaluator };
  }
  function datesOf(start, end) {
    const out = [];
    for (let d = start.date; d <= end.date; d = T.addDays(d, 1)) { out.push(d); if (end.time === '00:00' && T.addDays(d, 1) === end.date) break; }
    return out;
  }
  function occupancyItem(r) { return { id: r.id, startDate: r.start.date, startTime: r.start.time, endDate: r.end.date, endTime: r.end.time }; }
  // Active (pending / confirmed) reservations that touch fromDate..toDate, found through the days docs:
  // reads one days doc per date and one document per reservation instead of every reservation ever made.
  async function activeReservationsBetween(fromDate, toDate) {
    const dates = [];
    for (let d = fromDate; d <= toDate; d = T.addDays(d, 1)) dates.push(d);
    const days = await Promise.all(dates.map(d => store.get(dayPath(d))));
    const ids = [...new Set(days.flatMap(d => (d.exists && Array.isArray(d.data.items) ? d.data.items.map(x => x.id) : [])))];
    const docs = await Promise.all(ids.map(id => store.get(resPath(id))));
    return docs.filter(d => d.exists && d.data && d.data.kind === 'reservation').map(d => d.data);
  }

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
    if (actor.kind === 'customer') { delete v.customer; delete v.customerId; delete v.staffNote; delete v.history; delete v.reminder; delete v.sameDayReminder; delete v.reviewRequest; delete v.limitHold; }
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
      if (linkDoc.exists && linkDoc.data && linkDoc.data.name && linkDoc.data.phone) {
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
    let pendingSuggestionIds = [];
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
        } else if (actor.kind === 'store') {
          const tn = normName(customer.name), tp = normPhone(customer.phone);
          const unlinked = activeCust.filter(c => !c.lineUserId && normName(c.name) === tn && normPhone(c.phone) === tp);
          karteCandidateId = unlinked.length === 1 ? unlinked[0].id : resolveMerged(customerKeyOf(customer));
        } else {
          // Customer LINE booking: never auto-attach LINE to an existing unlinked karte by name+phone.
          // Create a separate LINE karte and record matching unlinked kartes as mergeSuggestion for owner review.
          karteCandidateId = resolveMerged(customerKeyOf(customer));
          const tn = normName(customer.name), tp = normPhone(customer.phone);
          const unlinked = activeCust.filter(c => !c.lineUserId && c.id !== karteCandidateId && normName(c.name) === tn && normPhone(c.phone) === tp);
          if (unlinked.length) pendingSuggestionIds = unlinked.map(c => c.id);
        }
      } else if (!karteCandidateId) {
        const keyId = resolveMerged(customerKeyOf(customer));
        const keyDoc = byId.get(keyId);
        if (actor.kind === 'store') {
          if (keyDoc && !keyDoc.mergedInto) {
            karteCandidateId = keyId;
          } else {
            const tn = normName(customer.name), tp = normPhone(customer.phone);
            const matched = activeCust.filter(c => normName(c.name) === tn && normPhone(c.phone) === tp);
            karteCandidateId = matched.length === 1 ? matched[0].id : keyId;
          }
        } else {
          // Customer WEB booking: merge into matching unlinked karte, but never into a LINE-linked karte.
          if (keyDoc && !keyDoc.mergedInto && !keyDoc.lineUserId) {
            karteCandidateId = keyId;
          } else {
            const tn = normName(customer.name), tp = normPhone(customer.phone);
            const sameAll = activeCust.filter(c => normName(c.name) === tn && normPhone(c.phone) === tp);
            const unlinked = sameAll.filter(c => !c.lineUserId);
            const linked = sameAll.filter(c => !!c.lineUserId);
            if (unlinked.length === 1) {
              karteCandidateId = unlinked[0].id;
            } else if (linked.length > 0) {
              karteCandidateId = (keyDoc && !keyDoc.mergedInto)
                ? 'c' + crypto.createHash('sha256').update('web:' + uuid()).digest('hex').slice(0, 24)
                : keyId;
              pendingSuggestionIds = linked.map(c => c.id);
            } else {
              karteCandidateId = keyId;
            }
          }
        }
      }
    }
    const content = {
      kind: input.kind === 'block' ? 'block' : 'reservation', menuIds: input.menuIds || null, variants: input.variants || null,
      couponId: input.couponId || null, answers: cleanAnswers(input.answers),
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
      const { days, snapshot, effConfig, effEvaluator } = await readDays(tx, content.date);
      let start, end, evaluation = null;
      if (content.kind === 'block') {
        if (!T.isDate(content.date) || !T.isTime(content.time) || !T.isTime(content.endTime) || content.endTime <= content.time) fail('invalid_block');
        start = { date: content.date, time: content.time }; end = { date: content.date, time: content.endTime };
      } else {
        evaluation = effEvaluator.evaluate({ menuIds: content.menuIds, variants: content.variants, couponId: content.couponId, answers: content.answers, date: content.date, time: content.time,
          durationOverrideMinutes: content.durationOverrideMinutes, force: content.force }, snapshot, actor.kind);
        if (!evaluation.bookable) {
          const result = evaluationFailure(evaluation);
          return result; // nothing written: a later retry with the same id may succeed once the slot frees up
        }
        start = evaluation.scheduling.start; end = evaluation.scheduling.end;
        if (end.date > T.addDays(start.date, 1)) fail('duration_too_long');
      }
      let nextLimits = null, limitHold = null;
      const todayDate = snapshot.now.date;
      if (actor.kind === 'customer' && content.kind === 'reservation') {
        const dl = effConfig.booking.dailyLimits;
        const limDoc = await tx.get(limitPath(todayDate));
        const base = limDoc.exists ? limDoc.data : { date: todayDate, total: 0, phones: {}, emails: {} };
        const phones = { ...(base.phones || {}) };
        const emails = { ...(base.emails || {}) };
        const total = base.total || 0;
        const normP = String(customer.phone || '').normalize('NFKC').replace(/\D/g, '');
        const phoneKey = hashKey('phone:' + normP);
        const normEmail = customer.email ? String(customer.email).trim().toLowerCase() : null;
        const emailKey = normEmail ? hashKey('email:' + normEmail) : null;
        // Over a limit, the booking is not refused: it waits for the owner's approval (limitHold).
        // Only at twice the limit is it refused, so a flood still stops while real customers get through.
        const checks = [
          ['phone', dl.perPhone, phones[phoneKey] || 0],
          ...(emailKey ? [['email', dl.perEmail, emails[emailKey] || 0]] : []),
          ['total', dl.total, total]
        ];
        for (const [kind, max, count] of checks) {
          if (max > 0 && count >= max * 2) return { ok: false, code: 'daily_limit_reached', limit: kind };
        }
        for (const [kind, max, count] of checks) {
          if (max > 0 && count >= max) { limitHold = kind; break; }
        }
        phones[phoneKey] = (phones[phoneKey] || 0) + 1;
        if (emailKey) emails[emailKey] = (emails[emailKey] || 0) + 1;
        nextLimits = { date: todayDate, total: total + 1, phones, emails };
      }
      const approval = effConfig.booking.approval;
      const startAbs = T.absolute(start.date, start.time), nowAbs = T.absolute(snapshot.now.date, snapshot.now.time);
      const needsApproval = content.kind === 'reservation' && actor.kind === 'customer' && approval.enabled && startAbs - nowAbs > approval.autoConfirmMinutesBefore;
      // A booking held by the daily limit never confirms by itself: the owner approves or rejects it.
      const held = limitHold !== null;
      const nowIso = isoNow();
      const reservation = {
        id, kind: content.kind, revision: 1, status: needsApproval || held ? 'pending' : 'confirmed', source: actor.kind,
        ...(held ? { limitHold } : {}),
        menuIds: evaluation ? evaluation.inputMenuIds : content.menuIds, effectiveMenuIds: evaluation ? evaluation.effectiveMenuIds : null,
        variants: content.variants, couponId: evaluation && evaluation.pricing?.coupon ? evaluation.pricing.coupon.id : null,
        ...(Object.keys(content.answers).length ? { answers: content.answers } : {}),
        start, end, durationMinutes: evaluation ? evaluation.durationMinutes : T.toMinutes(end.time) - T.toMinutes(start.time),
        pricing: evaluation ? evaluation.pricing : null, customer, note: content.note, title: content.title,
        approvalDeadline: needsApproval && !held ? { date: T.addDays(start.date, Math.floor((T.toMinutes(start.time) - approval.autoConfirmMinutesBefore) / 1440)), time: T.toTime(T.toMinutes(start.time) - approval.autoConfirmMinutesBefore) } : null,
        warnings: evaluation ? evaluation.warnings : [], scheduledAt: nowIso, createdAt: nowIso, updatedAt: nowIso, requestId
      };
      let lineLinkWrite = null;
      if (actor.kind === 'customer' && content.kind === 'reservation' && customer && customer.lineUserId) {
        const lPath = lineLinkPath(customer.lineUserId);
        const curLink = await tx.get(lPath);
        const prev = curLink.exists && curLink.data ? curLink.data : null;
        const savedEmail = customer.email || prev?.email || null;
        lineLinkWrite = {
          path: lPath,
          data: {
            ...(typeof prev?.friend === 'boolean' ? { friend: prev.friend } : {}),
            ...(prev?.friendUpdatedAt ? { friendUpdatedAt: prev.friendUpdatedAt } : {}),
            name: customer.name,
            phone: customer.phone,
            ...(savedEmail ? { email: savedEmail } : {}),
            linkedAt: prev?.linkedAt ? prev.linkedAt : nowIso,
            updatedAt: nowIso
          }
        };
      }
      let karteWrite = null;
      if (config.features.karte && customer && karteCandidateId) {
        // Same transaction as the booking: the カルテ never misses a booking and never gets a phantom one.
        const cur = await tx.get(customerPath(karteCandidateId));
        const base = cur.exists ? cur.data : { id: karteCandidateId, revision: 0, createdAt: nowIso, notes: [], visits: {}, reservationIds: [] };
        reservation.customerId = karteCandidateId;
        const isStore = actor.kind === 'store';
        const nextEmail = isStore
          ? (customer.email || base.email || null)
          : (base.email || customer.email || null);
        const nextLineUserId = isStore
          ? (customer.lineUserId || base.lineUserId || null)
          : (base.lineUserId || customer.lineUserId || null);
        let nextSuggestion = base.mergeSuggestion || null;
        if (!cur.exists && pendingSuggestionIds.length) {
          nextSuggestion = { candidateIds: pendingSuggestionIds, reason: 'same_name_phone', at: nowIso };
        }
        const nextKarte = {
          ...base,
          visits: base.visits || {},
          name: customer.name,
          phone: customer.phone,
          email: nextEmail,
          lineUserId: nextLineUserId,
          ...(nextSuggestion ? { mergeSuggestion: nextSuggestion } : {}),
          revision: (base.revision || 0) + 1,
          reservationIds: [...base.reservationIds, id].slice(-500),
          lastBookedOn: base.lastBookedOn && base.lastBookedOn > content.date ? base.lastBookedOn : content.date,
          updatedAt: nowIso
        };
        karteWrite = { path: customerPath(karteCandidateId), data: nextKarte };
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
      ...('answers' in input ? { answers: cleanAnswers(input.answers) } : {}),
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
      const { days: newDays, snapshot, effEvaluator } = await readDays(tx, content.date);
      const oldRead = await tx.getAll([T.addDays(old.start.date, -1), old.start.date, old.end.date].map(dayPath));
      const days = { ...newDays };
      [T.addDays(old.start.date, -1), old.start.date, old.end.date].forEach((d, i) => { if (!(d in days)) days[d] = oldRead[i].exists ? oldRead[i].data.items : []; });
      const nextCouponId = hasCouponField ? content.couponId : (old.couponId || null);
      const evaluation = effEvaluator.evaluate({ menuIds: content.menuIds || old.menuIds, variants: content.variants || old.variants, couponId: nextCouponId, answers: content.answers || old.answers, date: content.date, time: content.time,
        excludeReservationId: old.id, durationOverrideMinutes: content.durationOverrideMinutes, force: content.force }, snapshot, 'store');
      if (!evaluation.bookable) return evaluationFailure(evaluation);
      const nowIso = isoNow();
      const timeChanged = old.start.date !== evaluation.scheduling.start.date || old.start.time !== evaluation.scheduling.start.time;
      const next = { ...old, revision: old.revision + 1, menuIds: evaluation.inputMenuIds, variants: content.variants || old.variants,
        ...(content.answers ? { answers: content.answers } : {}),
        couponId: evaluation.pricing?.coupon ? evaluation.pricing.coupon.id : null,
        effectiveMenuIds: evaluation.effectiveMenuIds, start: evaluation.scheduling.start, end: evaluation.scheduling.end,
        durationMinutes: evaluation.durationMinutes, pricing: evaluation.pricing, warnings: evaluation.warnings,
        scheduledAt: timeChanged ? nowIso : (old.scheduledAt || old.createdAt), updatedAt: nowIso };
      if (timeChanged) { delete next.reminder; delete next.sameDayReminder; }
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
  // A customer may cancel with the LINE account that booked it, or with the cancel token.
  const customerMayTouch = (reservation, input) => (input.lineUserId
    ? !!reservation.customer?.lineUserId && reservation.customer.lineUserId === String(input.lineUserId)
    : tokenMatches(reservation.id, input.cancelToken));

  async function transition(input, actorInput, kind) {
    const actor = actorOf(actorInput);
    if (kind !== 'cancel' && actor.kind !== 'store') fail('unauthorized_store_operation');
    const requestId = requestIdOf(input.requestId);
    let requestedReason = null;
    if (kind === 'cancel' && actor.kind === 'store') {
      requestedReason = input.reason === undefined || input.reason === null || input.reason === '' ? 'customer_request' : String(input.reason);
    }
    let expectedStatus = null;
    if (kind === 'cancel' && actor.kind === 'customer' && input.expectedStatus !== undefined && input.expectedStatus !== null && input.expectedStatus !== '') {
      if (!ACTIVE.includes(input.expectedStatus)) fail('invalid_expected_status');
      expectedStatus = input.expectedStatus;
    }
    const content = {
      reservationId: input.reservationId,
      expectedRevision: input.expectedRevision ?? null,
      by: actor.kind,
      ...(requestedReason ? { reason: requestedReason } : {}),
      ...(expectedStatus ? { expectedStatus } : {})
    };
    const events = [];
    const out = await store.runTransaction(async tx => {
      events.length = 0;
      const r = await receipt(tx, requestId, kind, content);
      if (r.replay) {
        // The stored result is only for whoever may touch this reservation (the receipt hash leaves the token out).
        if (actor.kind === 'customer') {
          const cur = await tx.get(resPath(String(content.reservationId)));
          if (!cur.exists || !customerMayTouch(cur.data, input)) fail('forbidden');
        }
        return { ...r.replay, replayed: true };
      }
      const [cur, ovDoc] = await tx.getAll([resPath(String(content.reservationId)), OVERRIDES]);
      if (!cur.exists) fail(actor.kind === 'customer' ? 'forbidden' : 'reservation_not_found');
      const old = cur.data;
      const { effConfig } = resolveEffective(ovDoc);
      let cancelReason = null;
      if (kind === 'cancel' && actor.kind === 'store') {
        const validIds = (effConfig.booking.cancelReasons || []).map(x => x.id);
        if (!validIds.includes(requestedReason)) fail('invalid_cancel_reason');
        cancelReason = requestedReason;
      }
      if (actor.kind === 'customer') {
        if (!customerMayTouch(old, input)) fail('forbidden');
      } else if (old.revision !== content.expectedRevision) {
        return {
          ok: false,
          code: 'revision_conflict',
          currentRevision: old.revision,
          status: old.status,
          ...(old.cancelReason ? { cancelReason: old.cancelReason } : {})
        };
      }
      const allowed = { cancel: ACTIVE, approve: ['pending'], reject: ['pending'] }[kind];
      if (!allowed.includes(old.status)) {
        return {
          ok: false,
          code: 'invalid_status',
          status: old.status,
          ...(old.cancelReason ? { cancelReason: old.cancelReason } : {})
        };
      }
      if (kind === 'cancel' && actor.kind === 'customer') {
        if (expectedStatus === 'pending' && old.status === 'confirmed') {
          return {
            ok: false,
            code: 'already_confirmed',
            status: old.status,
            message: 'すでに確定しています。キャンセルの場合は通常のキャンセルになります。'
          };
        }
        const isWithdraw = old.status === 'pending';
        cancelReason = isWithdraw ? 'customer_withdrawn' : 'customer_request';
        if (!isWithdraw) {
          if (T.cancelTooLate(effConfig.booking.customerCancelMinutesBefore, old.start, clock())) {
            return { ok: false, code: 'cancel_deadline_passed' };
          }
        }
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
      const result = {
        ok: true,
        reservation: view(next, actor),
        ...(kind === 'cancel' && cancelReason === 'customer_withdrawn' ? { withdrawn: true } : {})
      };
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
  // Reads only the days around now (a deadline is shortly before the start); a pending booking whose start
  // passed more than a week ago is left as it is.
  async function autoConfirmDue() {
    const c = clock(), nowKey = c.date + ' ' + c.time, done = [];
    const { effConfig } = resolveEffective(await store.get(OVERRIDES));
    const ahead = Math.ceil((effConfig.booking.approval?.autoConfirmMinutesBefore || 0) / 1440) + 1;
    for (const data of await activeReservationsBetween(T.addDays(c.date, -7), T.addDays(c.date, ahead))) {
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

  // Reminders (config.notify.reminder): which confirmed reservations are due now.
  // kind 'dayBefore' (default): the usual reminder, daysBefore at time.
  // kind 'sameDay': on the day at sameDayTime, only for customers whose カルテ has sameDayReminder (forgetful ones).
  // Each kind keeps its own claim on the reservation (reminder / sameDayReminder).
  // Returns null when reminders are off or it is not yet the reminder time today.
  async function reminderRule(kind = 'dayBefore') {
    const { effConfig } = resolveEffective(await store.get(OVERRIDES));
    const rem = effConfig.notify.reminder;
    if (!rem || !rem.enabled) return null;
    const sameDay = kind === 'sameDay';
    const time = sameDay ? rem.sameDayTime : rem.time;
    if (!time || (sameDay && rem.daysBefore === 0)) return null;
    const c = clock();
    if (c.time < time) return null;
    const targetDate = sameDay ? c.date : T.addDays(c.date, rem.daysBefore);
    const triggerKey = c.date + ' ' + time;
    const nowKey = c.date + ' ' + c.time;
    const field = REMINDER_FIELD[kind];
    // Only the customers who have a booking on the day are read.
    const dayReservations = await activeReservationsBetween(targetDate, targetDate);
    let asked = null;
    if (sameDay) {
      const custIds = [...new Set(dayReservations.map(r => r.customerId).filter(Boolean))];
      const custs = await Promise.all(custIds.map(id => store.get(customerPath(String(id)))));
      asked = new Set(custs.filter(d => d.exists && d.data.sameDayReminder === true && !d.data.mergedInto).map(d => d.data.id));
    }
    const isDue = r => {
      if (!r || r.status !== 'confirmed' || r.kind !== 'reservation') return false;
      if (r.start.date !== targetDate) return false;
      if (asked && !(r.customerId && asked.has(r.customerId))) return false;
      const forKey = r.start.date + ' ' + r.start.time;
      if (forKey <= nowKey) return false;
      if (r[field] && r[field].for === forKey) return false;
      const basis = r.scheduledAt || r.createdAt;
      if (basis) {
        const sc = T.clockIn(tz, new Date(basis));
        if (sc.date + ' ' + sc.time >= triggerKey) return false;
      }
      return true;
    };
    isDue.candidates = dayReservations;
    return isDue;
  }

  async function claimWith(isDue, id, kind = 'dayBefore') {
    return store.runTransaction(async tx => {
      const cur = await tx.get(resPath(String(id)));
      if (!cur.exists || !isDue(cur.data)) return null;
      const r = cur.data;
      const next = { ...r, [REMINDER_FIELD[kind]]: { for: r.start.date + ' ' + r.start.time, claimedAt: isoNow() } };
      tx.set(resPath(r.id), next);
      return next;
    });
  }

  // Ids of reservations due for a reminder now, without claiming them.
  async function listDueReminders({ kind = 'dayBefore' } = {}) {
    const isDue = await reminderRule(kind);
    if (!isDue) return [];
    return isDue.candidates.filter(isDue).map(r => r.id);
  }

  // Claims one reservation's reminder right before sending it: writes reminder: { for, claimedAt }
  // in a transaction without incrementing revision. Returns the claimed reservation, or null if not due
  // (already claimed by another run, moved, cancelled ...).
  async function claimReminder(id, { kind = 'dayBefore' } = {}) {
    const isDue = await reminderRule(kind);
    if (!isDue) return null;
    return claimWith(isDue, id, kind);
  }

  // Claims every confirmed reservation due for a reminder at once.
  // Prefer listDueReminders + claimReminder one by one, so a run that stops partway leaves the rest unclaimed.
  async function claimDueReminders() {
    const isDue = await reminderRule();
    if (!isDue) return [];
    const claimed = [];
    for (const data of isDue.candidates) {
      if (!isDue(data)) continue;
      const rec = await claimWith(isDue, data.id);
      if (rec) claimed.push(rec);
    }
    return claimed;
  }

  // Records whether a claimed reminder succeeded (sentAt), failed (error), or was skipped (skippedAt). Never increments revision.
  async function recordReminderResult(reservationId, { forKey, sent = false, skipped = false, error = null, kind = 'dayBefore' } = {}) {
    const field = REMINDER_FIELD[kind];
    return store.runTransaction(async tx => {
      const cur = await tx.get(resPath(String(reservationId)));
      if (!cur.exists) return null;
      const r = cur.data;
      const rem = r[field];
      if (!rem || (forKey && rem.for !== forKey)) return null;
      const reminder = sent
        ? { for: rem.for, claimedAt: rem.claimedAt, sentAt: isoNow() }
        : skipped
          ? { for: rem.for, claimedAt: rem.claimedAt, skippedAt: isoNow() }
          : { ...rem, error: String(error || 'send_failed').slice(0, 500) };
      const next = { ...r, [field]: reminder };
      tx.set(resPath(r.id), next);
      return next;
    });
  }

  // ------------------------------------------------------------------ 口コミ案内 (notify.reviewRequest)
  // One message per visit, some time after the end (delayMinutes, moved out of quietHours), to customers who booked
  // themselves and whose booking is confirmed. Uses the scheduled run and the notification queue like reminders.
  // Nothing goes out for visits that ended before the links were registered (activeSince), nor more than
  // REVIEW_LATE_DAYS after the send time (a scheduler that was stopped for days does not send stale thanks).
  const REVIEW_LATE_DAYS = 2;
  const REVIEW_STALE_MS = 10 * 60 * 1000;
  const reviewStopTokenFor = key => cancelSecret ? crypto.createHmac('sha256', cancelSecret).update('review-stop:' + key).digest('base64url') : null;

  // Wall-clock minutes (salon time) when the request for a visit ending at endAbs is due.
  function reviewDueAbs(endAbs, rr) {
    let due = endAbs + rr.delayMinutes;
    const q = rr.quietHours;
    if (!q || q.start === q.end) return due;
    const qs = T.toMinutes(q.start), qe = T.toMinutes(q.end);
    const m = ((due % 1440) + 1440) % 1440;
    if (qs > qe) { // across midnight, e.g. 21:00-09:00
      if (m >= qs) due += 1440 - m + qe;
      else if (m < qe) due += qe - m;
    } else if (m >= qs && m < qe) due += qe - m;
    return due;
  }

  const reviewKeyOf = r => {
    try { return r && r.customer && !r.customer.deleted ? customerKeyOf(r.customer) : null; } catch (_) { return null; }
  };

  // Keeps settings/reviewRequestState.activeSince in step with whether links are registered.
  // Returns the wall-clock key "YYYY-MM-DD HH:MM" from which visits count, or null when off.
  async function reviewActiveSince(rr) {
    const st = await store.get(REVIEW_STATE);
    const since = st.exists ? st.data.activeSince || null : null;
    if (!rr.links.length) {
      if (since) await store.runTransaction(async tx => { tx.set(REVIEW_STATE, { activeSince: null, updatedAt: isoNow() }); });
      return null;
    }
    if (since) return since;
    const c = clock();
    return store.runTransaction(async tx => {
      const cur = await tx.get(REVIEW_STATE);
      if (cur.exists && cur.data.activeSince) return cur.data.activeSince;
      const key = c.date + ' ' + c.time;
      tx.set(REVIEW_STATE, { activeSince: key, updatedAt: isoNow() });
      return key;
    });
  }

  async function reviewRequestRule() {
    const { effConfig } = resolveEffective(await store.get(OVERRIDES));
    const rr = effConfig.notify.reviewRequest;
    const since = await reviewActiveSince(rr);
    if (!since) return null;
    const sinceAbs = T.absolute(since.slice(0, 10), since.slice(11, 16));
    const c = clock();
    const nowAbs = T.absolute(c.date, c.time);
    const isTarget = r => {
      if (!r || r.kind !== 'reservation' || r.status !== 'confirmed' || r.source !== 'customer') return false;
      if (!r.customer || r.customer.deleted) return false;
      if (rr.sendBy === 'line' ? !r.customer.lineUserId : !(r.customer.lineUserId || r.customer.email)) return false;
      return T.absolute(r.end.date, r.end.time) >= sinceAbs;
    };
    const isDue = r => {
      if (!isTarget(r) || r.reviewRequest) return false;
      const due = reviewDueAbs(T.absolute(r.end.date, r.end.time), rr);
      return nowAbs >= due && nowAbs - due <= REVIEW_LATE_DAYS * 1440;
    };
    const back = Math.ceil(rr.delayMinutes / 1440) + REVIEW_LATE_DAYS + 1;
    isDue.candidates = await activeReservationsBetween(T.addDays(c.date, -back), c.date);
    isDue.isTarget = isTarget;
    isDue.rr = rr;
    return isDue;
  }

  // Ids due now, and claims left without a result for 10+ minutes (the run stopped while sending).
  async function scanReviewRequests() {
    const isDue = await reviewRequestRule();
    if (!isDue) return { due: [], stale: [] };
    const cutoff = new Date(now().getTime() - REVIEW_STALE_MS).toISOString();
    const stale = isDue.candidates.filter(r => {
      const x = r.reviewRequest;
      return x && x.claimedAt && !x.sentAt && !x.error && !x.skippedAt && !x.unknownRecordedAt && x.claimedAt <= cutoff;
    });
    return { due: isDue.candidates.filter(isDue).map(r => r.id), stale };
  }

  // Claims one reservation's review request: reviewRequest: { claimedAt } on the reservation (revision unchanged),
  // and lastAt on the customer's reviewRequests doc, in one transaction, so two runs at once send one message.
  // A customer who asked to stop, or who got one within intervalDays, is marked skipped instead.
  async function claimReviewRequest(id) {
    const isDue = await reviewRequestRule();
    if (!isDue) return null;
    const rr = isDue.rr;
    return store.runTransaction(async tx => {
      const cur = await tx.get(resPath(String(id)));
      if (!cur.exists || !isDue(cur.data)) return null;
      const r = cur.data;
      const key = reviewKeyOf(r);
      if (!key) return null;
      const kd = await tx.get(reviewPath(key));
      const k = kd.exists ? kd.data : {};
      const t = isoNow();
      let skip = null;
      if (k.stoppedAt) skip = 'stopped';
      else if (k.lastAt && rr.intervalDays > 0 && now().getTime() - Date.parse(k.lastAt) < rr.intervalDays * 86400000) skip = 'recent';
      const next = { ...r, reviewRequest: skip ? { claimedAt: t, skippedAt: t, reason: skip } : { claimedAt: t } };
      tx.set(resPath(r.id), next);
      if (!skip) tx.set(reviewPath(key), { ...k, lastAt: t });
      return next;
    });
  }

  // Records the result of a claimed review request (sentAt / error / skippedAt). Never increments revision.
  async function recordReviewRequestResult(reservationId, { sent = false, skipped = false, error = null, reason = null, unknown = false } = {}) {
    return store.runTransaction(async tx => {
      const cur = await tx.get(resPath(String(reservationId)));
      if (!cur.exists || !cur.data.reviewRequest) return null;
      const r = cur.data;
      const x = r.reviewRequest;
      const t = isoNow();
      const rec = sent ? { claimedAt: x.claimedAt, sentAt: t }
        : skipped ? { claimedAt: x.claimedAt, skippedAt: t, ...(reason ? { reason } : {}) }
          : unknown ? { ...x, unknownRecordedAt: t }
            : { ...x, error: String(error || 'send_failed').slice(0, 500) };
      const next = { ...r, reviewRequest: rec };
      tx.set(resPath(r.id), next);
      return next;
    });
  }

  // For retries: false once the booking is no longer a confirmed booking of a customer who still wants it.
  async function reviewRequestAllowed(r) {
    if (!r || r.status !== 'confirmed' || !r.customer || r.customer.deleted) return false;
    const key = reviewKeyOf(r);
    if (!key) return false;
    const kd = await store.get(reviewPath(key));
    return !(kd.exists && kd.data.stoppedAt);
  }

  // The signed "stop" link in review request e-mails: k = customer key (a hash, no personal data), s = HMAC.
  function reviewStopLinkFor(r) {
    const key = reviewKeyOf(r);
    const sig = key ? reviewStopTokenFor(key) : null;
    return key && sig ? { k: key, s: sig } : null;
  }

  async function stopReviewRequests({ k, s } = {}) {
    if (typeof k !== 'string' || !/^c[0-9a-f]{24}$/.test(k) || typeof s !== 'string' || s.length > 100) return { ok: false, code: 'invalid_link' };
    const want = reviewStopTokenFor(k);
    if (!want) return { ok: false, code: 'invalid_link' };
    const a = crypto.createHash('sha256').update(want).digest(), b = crypto.createHash('sha256').update(s).digest();
    if (!crypto.timingSafeEqual(a, b)) return { ok: false, code: 'invalid_link' };
    await store.runTransaction(async tx => {
      const cur = await tx.get(reviewPath(k));
      const d = cur.exists ? cur.data : {};
      if (!d.stoppedAt) tx.set(reviewPath(k), { ...d, stoppedAt: isoNow() });
    });
    return { ok: true };
  }

  // ------------------------------------------------------------------ reads
  // excludeReservationId: leave one booking out of the occupancy (moving that booking to another time).
  async function availability({ menuIds, variants, couponId = null, answers = null, startDate, days = 7, excludeReservationId = null }, actorInput) {
    const actor = actorOf(actorInput);
    if (!T.isDate(startDate) || !Number.isSafeInteger(days) || days < 1 || days > 31) fail('invalid_range');
    const dates = Array.from({ length: days + 2 }, (_, i) => T.addDays(startDate, i - 1));
    const [docs, settings, overrides] = await Promise.all([
      Promise.all(dates.map(d => store.get(dayPath(d)))),
      store.get(SETTINGS),
      store.get(OVERRIDES)
    ]);
    const occupancy = docs.flatMap(d => d.exists ? d.data.items : []).filter((r, i, all) => all.findIndex(x => x.id === r.id) === i && r.id !== excludeReservationId);
    const snapshot = { now: clock(), occupancy, specialDays: settings.exists ? settings.data.days : {} };
    const { effEvaluator } = resolveEffective(overrides);
    return effEvaluator.evaluateDays({ menuIds, variants, couponId, answers: cleanAnswers(answers), startDate }, snapshot, days, actor.kind);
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
    const [settings, overrides] = await Promise.all([store.get(SETTINGS), store.get(OVERRIDES)]);
    const { effConfig } = resolveEffective(overrides);
    const specialDays = settings.exists ? settings.data.days : {};
    const out = {};
    for (let d = from; d <= to; d = T.addDays(d, 1)) out[d] = dayHours(effConfig, d, specialDays);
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

  async function setLineFriendship(lineUserId, friend) {
    if (!lineUserId || typeof lineUserId !== 'string') return null;
    const p = lineLinkPath(lineUserId);
    const nowIso = isoNow();
    return store.runTransaction(async tx => {
      const cur = await tx.get(p);
      const base = cur.exists && cur.data ? cur.data : {};
      const next = { ...base, friend: !!friend, friendUpdatedAt: nowIso };
      tx.set(p, next);
      return next;
    });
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
    const { effConfig } = resolveEffective(await store.get(OVERRIDES));
    const c = clock();
    const nowKey = c.date + ' ' + c.time;
    const limit = effConfig.booking.customerCancelMinutesBefore;
    return (await store.list('reservations/'))
      .map(x => x.data)
      .filter(r => r && r.kind === 'reservation' && ACTIVE.includes(r.status) && r.customer?.lineUserId === lineUserId && (r.start.date + ' ' + r.start.time) >= nowKey)
      .sort((a, b) => (a.start.date + a.start.time < b.start.date + b.start.time ? -1 : 1))
      .map(r => ({
        ...view(r, { kind: 'customer' }),
        canCancel: r.status === 'pending' ? true : !T.cancelTooLate(limit, r.start, c)
      }));
  }

  // マイページの「これまでのご来店」: the LINE user's own past visits, newest first, at most config.karte.customerPastVisits.
  // Only the date, start time and menu names go out (no price, notes or visit records).
  // A visit = a confirmed reservation whose start has passed. With features.karte the customer's karte
  // (found by lineUserId, following merges) is used, so bookings the store entered on that karte count too,
  // plus customers/<id>.legacyVisits ([{ date, time?, menus: [..] }], filled by an importer from an old system).
  // Without the karte (or no karte linked yet) it falls back to reservations booked with this LINE account.
  // Nothing is returned unless the LINE account is linked (lineLinks has name + phone).
  async function listLinePastVisits(lineUserId) {
    const limit = config.karte?.customerPastVisits || 0;
    if (!limit || !lineUserId || typeof lineUserId !== 'string') return [];
    // Only while the LINE account is linked (name + phone): after 「LINE連携を解除する」 nothing is shown.
    const link = await getLineLink(lineUserId);
    if (!link || !link.name || !link.phone) return [];
    const c = clock();
    const nowKey = c.date + ' ' + c.time;
    let reservations = null;
    let legacy = [];
    if (config.features.karte) {
      const all = (await store.list('customers/')).map(x => x.data).filter(Boolean);
      let cust = all.find(x => !x.mergedInto && x.lineUserId === lineUserId) || null;
      if (!cust) {
        // A karte merged away still carries its lineUserId only if the target did not take it over: follow mergedInto.
        let cur = all.find(x => x.mergedInto && x.lineUserId === lineUserId) || null;
        for (let i = 0; cur && cur.mergedInto && i < 10; i++) cur = all.find(x => x.id === cur.mergedInto) || null;
        if (cur && !cur.mergedInto && (!cur.lineUserId || cur.lineUserId === lineUserId)) cust = cur;
      }
      if (cust) {
        const ids = [...new Set(cust.reservationIds || [])];
        reservations = (await Promise.all(ids.map(id => store.get(resPath(id))))).filter(d => d.exists && d.data).map(d => d.data);
        legacy = Array.isArray(cust.legacyVisits) ? cust.legacyVisits : [];
      }
    }
    if (!reservations) {
      reservations = (await store.list('reservations/')).map(x => x.data)
        .filter(r => r && r.customer?.lineUserId === lineUserId);
    }
    const items = reservations
      .filter(r => r.kind === 'reservation' && r.status === 'confirmed' && (r.start.date + ' ' + r.start.time) < nowKey)
      .map(r => ({
        date: r.start.date,
        time: r.start.time,
        menus: (r.pricing?.items || []).map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name)
      }));
    const seen = new Set(items.map(v => v.date + ' ' + v.time));
    for (const v of legacy) {
      if (!v || !T.isDate(v.date) || v.date > c.date) continue;
      const time = typeof v.time === 'string' && T.isTime(v.time) ? v.time : '';
      if (seen.has(v.date + ' ' + time) || (!time && items.some(x => x.date === v.date))) continue;
      seen.add(v.date + ' ' + time);
      const menus = (Array.isArray(v.menus) ? v.menus : []).filter(m => typeof m === 'string' && m.trim()).map(m => m.trim().slice(0, 60)).slice(0, 10);
      items.push({ date: v.date, time, menus });
    }
    return items
      .sort((a, b) => (a.date + ' ' + a.time < b.date + ' ' + b.time ? 1 : -1))
      .slice(0, limit);
  }

  // ------------------------------------------------------------------ カルテ (store only, features.karte)
  function karteActor(actorInput) {
    const actor = actorOf(actorInput);
    if (actor.kind !== 'store') fail('unauthorized_store_operation');
    if (!config.features.karte) fail('karte_disabled');
    return actor;
  }
  const customerSummary = (c, activeIds = null) => {
    const sugIds = Array.isArray(c.mergeSuggestion?.candidateIds) ? c.mergeSuggestion.candidateIds : [];
    const hasMergeSuggestion = activeIds
      ? sugIds.some(cid => cid !== c.id && activeIds.has(cid))
      : sugIds.some(cid => cid !== c.id);
    return {
      id: c.id, name: c.name, phone: c.phone, email: c.email || null,
      line: !!c.lineUserId, visits: (c.reservationIds || []).length,
      noteCount: (c.notes || []).length,
      firstVisitBefore: c.firstVisitBefore || null,
      hasMergeSuggestion,
      revision: c.revision || 0, updatedAt: c.updatedAt
    };
  };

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
    const active = (await store.list('customers/')).map(x => x.data).filter(c => c && !c.mergedInto);
    const activeIds = new Set(active.map(c => c.id));
    return active
      .filter(c => !q || (phoneQuery ? c.phone.includes(phoneQuery) : c.name.replace(/\s+/g, '').toLowerCase().includes(q)))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(off, off + lim)
      .map(c => customerSummary(c, activeIds));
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

    // Resolve mergeSuggestion candidates (active kartes only, with visit counts).
    let mergeSuggestion = null;
    const rawSugIds = Array.isArray(c.mergeSuggestion?.candidateIds) ? c.mergeSuggestion.candidateIds : [];
    if (rawSugIds.length) {
      const candDocs = await Promise.all([...new Set(rawSugIds)].map(cid => store.get(customerPath(String(cid)))));
      const candidates = [];
      for (const cd of candDocs) {
        if (!cd.exists || !cd.data || cd.data.mergedInto || cd.data.id === c.id) continue;
        const cand = cd.data;
        const candResIds = [...new Set(cand.reservationIds || [])];
        const candResDocs = await Promise.all(candResIds.map(rid => store.get(resPath(rid))));
        const candVisitCount = candResDocs
          .filter(x => x.exists && x.data)
          .map(x => x.data)
          .filter(r => r.kind === 'reservation' && r.status === 'confirmed' && (r.start.date + ' ' + r.start.time) < nowKey)
          .length;
        candidates.push({
          id: cand.id,
          name: cand.name,
          phone: cand.phone,
          email: cand.email || null,
          line: !!cand.lineUserId,
          visits: candResIds.length,
          visitCount: candVisitCount,
          noteCount: (cand.notes || []).length,
          createdAt: cand.createdAt || null
        });
      }
      if (candidates.length) {
        mergeSuggestion = {
          candidateIds: candidates.map(x => x.id),
          reason: c.mergeSuggestion.reason || 'same_name_phone',
          at: c.mergeSuggestion.at || null,
          candidates
        };
      }
    }

    return {
      ...customerSummary(c),
      hasMergeSuggestion: !!mergeSuggestion,
      mergeSuggestion,
      email: c.email || null,
      profileNote: c.profileNote || '',
      firstVisitBefore: c.firstVisitBefore || null,
      sameDayReminder: c.sameDayReminder === true,
      lineMessages: (Array.isArray(c.lineMessages) ? c.lineMessages : []).slice().reverse().map(m => ({ at: m.at, text: m.text, ok: !!m.ok })),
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
  async function setCustomerProfileNote({ customerId, profileNote, firstVisitBefore, sameDayReminder, expectedRevision }, actorInput) {
    karteActor(actorInput);
    if (sameDayReminder !== undefined && typeof sameDayReminder !== 'boolean') fail('invalid_request');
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
        ...(sameDayReminder !== undefined ? { sameDayReminder } : {}),
        revision: (cur.data.revision || 0) + 1,
        updatedAt: isoNow()
      };
      tx.set(customerPath(cur.data.id), next);
      return { ok: true, revision: next.revision, firstVisitBefore: next.firstVisitBefore || null, sameDayReminder: next.sameDayReminder === true };
    });
  }

  // カルテからのLINE個別メッセージ: the store writes a free text, the server pushes it to the customer's linked LINE
  // and the result is kept on the karte (customers/<id>.lineMessages, newest last, at most LINE_MESSAGE_LOG_MAX).
  // The log does not change revision/updatedAt, so an open karte form never conflicts with a sent message.
  const LINE_MESSAGE_MAX_CHARS = 1000;
  const LINE_MESSAGE_LOG_MAX = 30;
  function validateLineMessageText(value) {
    if (typeof value !== 'string') fail('invalid_line_message');
    const text = value.replace(/\r\n?/g, '\n').trim();
    if (!text || text.length > LINE_MESSAGE_MAX_CHARS || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) fail('invalid_line_message');
    return text;
  }
  // Returns { ok: true, lineUserId, text, requestId, alreadySent } or { ok: false, code } (line_not_linked).
  // alreadySent: the same requestId was already logged as sent (a resend of the same click), so do not push again.
  async function prepareCustomerLineMessage({ customerId, text, requestId } = {}, actorInput) {
    karteActor(actorInput);
    const reqId = requestIdOf(requestId);
    const clean = validateLineMessageText(text);
    const d = await store.get(customerPath(String(customerId || '')));
    if (!d.exists || !d.data || d.data.mergedInto) fail('customer_not_found');
    const c = d.data;
    if (!c.lineUserId) return { ok: false, code: 'line_not_linked' };
    const prev = (Array.isArray(c.lineMessages) ? c.lineMessages : []).find(m => m && m.requestId === reqId);
    if (prev && prev.text !== clean) fail('request_id_reused');
    return { ok: true, lineUserId: String(c.lineUserId), text: clean, requestId: reqId, alreadySent: !!(prev && prev.ok) };
  }
  async function recordCustomerLineMessage({ customerId, text, requestId, ok, error = null } = {}, actorInput) {
    const actor = karteActor(actorInput);
    const reqId = requestIdOf(requestId);
    const clean = validateLineMessageText(text);
    return store.runTransaction(async tx => {
      const cur = await tx.get(customerPath(String(customerId || '')));
      if (!cur.exists || !cur.data || cur.data.mergedInto) fail('customer_not_found');
      const log = (Array.isArray(cur.data.lineMessages) ? cur.data.lineMessages : []).filter(m => m && m.requestId !== reqId);
      const entry = { at: isoNow(), text: clean, ok: !!ok, requestId: reqId, by: actor.staffId || null, ...(ok ? {} : { error: String(error || 'send_failed').slice(0, 80) }) };
      log.push(entry);
      tx.set(customerPath(cur.data.id), { ...cur.data, lineMessages: log.slice(-LINE_MESSAGE_LOG_MAX) });
      return entry;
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

  // Dismiss one candidate from a customer's mergeSuggestion (optimistic lock via expectedRevision).
  // Removes mergeSuggestion completely once no candidateIds remain.
  async function dismissMergeSuggestion({ customerId, candidateId, expectedRevision }, actorInput) {
    karteActor(actorInput);
    const candId = typeof candidateId === 'string' ? candidateId.trim() : '';
    if (!candId) fail('invalid_candidate_id');
    return store.runTransaction(async tx => {
      const cur = await tx.get(customerPath(String(customerId)));
      if (!cur.exists || cur.data.mergedInto) fail('customer_not_found');
      if ((cur.data.revision || 0) !== expectedRevision) {
        return { ok: false, code: 'revision_conflict', currentRevision: cur.data.revision || 0 };
      }
      const prevIds = Array.isArray(cur.data.mergeSuggestion?.candidateIds) ? cur.data.mergeSuggestion.candidateIds : [];
      const remaining = prevIds.filter(id => id !== candId);
      const next = {
        ...cur.data,
        revision: (cur.data.revision || 0) + 1,
        updatedAt: isoNow()
      };
      if (remaining.length) {
        next.mergeSuggestion = { ...cur.data.mergeSuggestion, candidateIds: remaining };
      } else {
        delete next.mergeSuggestion;
      }
      tx.set(customerPath(cur.data.id), next);
      return { ok: true, revision: next.revision, mergeSuggestion: next.mergeSuggestion || null };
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
        ...((Array.isArray(target.legacyVisits) || Array.isArray(source.legacyVisits))
          ? { legacyVisits: [...(Array.isArray(target.legacyVisits) ? target.legacyVisits : []), ...(Array.isArray(source.legacyVisits) ? source.legacyVisits : [])] }
          : {}),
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

  // ------------------------------------------------------------------ お客様データ削除（カルテON/OFF両対応・再開可能・冪等）
  function storeActor(actorInput) {
    const actor = actorOf(actorInput);
    if (actor.kind !== 'store') fail('unauthorized_store_operation');
    return actor;
  }

  function isUpcomingActive(r, nowKey) {
    return !!(r && r.kind === 'reservation' && ACTIVE.includes(r.status) && (r.start.date + ' ' + r.start.time) >= nowKey);
  }

  function formatMenusOf(r) {
    return (r.pricing?.items || []).map(i => i.variantLabel ? `${i.name}（${i.variantLabel}）` : i.name);
  }

  function formatUpcomingItem(r) {
    return {
      id: r.id,
      date: r.start.date,
      startTime: r.start.time,
      endTime: r.end.time,
      status: r.status,
      menus: formatMenusOf(r)
    };
  }

  function anonymizeReservationDoc(r, nowIso) {
    const next = {
      ...r,
      customer: { name: '削除済みのお客様', deleted: true },
      note: null,
      updatedAt: nowIso
    };
    delete next.customerId;
    delete next.staffNote;
    delete next.reminder;
    delete next.sameDayReminder;
    delete next.history;
    return next;
  }

  function anonymizeOperationReservation(r) {
    const next = { ...r, note: null };
    if ('customer' in next && next.customer !== null) {
      next.customer = { name: '削除済みのお客様', deleted: true };
    }
    delete next.customerId;
    delete next.staffNote;
    delete next.reminder;
    delete next.sameDayReminder;
    delete next.history;
    return next;
  }

  function phoneNameKey(phone, name) {
    const p = normPhone(phone);
    const n = normName(name);
    return p && n ? `${p}:${n}` : '';
  }

  function reservationMatchesFingerprints(r, fp) {
    if (!r || r.kind !== 'reservation' || r.customer?.deleted) return false;
    if (r.customerId && fp.customerIds.includes(r.customerId)) return true;
    const c = r.customer;
    if (!c) return false;
    if (c.lineUserId && fp.lineHashes.includes(sha256('delmatch:line:' + String(c.lineUserId)))) return true;
    const pn = phoneNameKey(c.phone, c.name);
    if (pn && fp.phoneNameHashes.includes(sha256('delmatch:pn:' + pn))) return true;
    const em = normEmail(c.email);
    if (em && fp.emailHashes.includes(sha256('delmatch:email:' + em))) return true;
    return false;
  }

  // Search non-deleted reservations by phone, email, or name (works even when features.karte is OFF).
  // Expands candidates to also include any other reservations matching the phone or email of direct hits.
  async function searchReservationsForDeletion({ query = '', limit = 200 } = {}, actorInput) {
    storeActor(actorInput);
    const rawQ = String(query || '').normalize('NFKC').trim();
    if (!rawQ) return { ok: true, candidates: [] };
    const qLower = rawQ.toLowerCase();
    const qNoSpace = qLower.replace(/\s+/g, '');
    const qDigits = rawQ.replace(/[-\s()]/g, '');
    const isPhoneQ = /^\d{3,}$/.test(qDigits);
    const lim = Math.min(Math.max(Math.floor(Number(limit) || 200), 1), 500);

    const cNow = clock();
    const nowKey = cNow.date + ' ' + cNow.time;
    const allRes = (await store.list('reservations/'))
      .map(x => x.data)
      .filter(r => r && r.kind === 'reservation' && !r.customer?.deleted);

    const directHits = allRes.filter(r => {
      const c = r.customer || {};
      if (isPhoneQ && normPhone(c.phone).includes(qDigits)) return true;
      if (c.email && normEmail(c.email).includes(qLower)) return true;
      if (c.name && normName(c.name).toLowerCase().includes(qNoSpace)) return true;
      return false;
    });
    if (!directHits.length) return { ok: true, candidates: [] };

    const directSet = new Set(directHits.map(r => r.id));
    const phones = new Set();
    const emails = new Set();
    const lineIds = new Set();
    const custIds = new Set();
    for (const r of directHits) {
      const p = normPhone(r.customer?.phone); if (p) phones.add(p);
      const e = normEmail(r.customer?.email); if (e) emails.add(e);
      if (r.customer?.lineUserId) lineIds.add(r.customer.lineUserId);
      if (r.customerId) custIds.add(r.customerId);
    }

    const candidates = allRes
      .filter(r => {
        if (directSet.has(r.id)) return true;
        const c = r.customer || {};
        if (phones.size && phones.has(normPhone(c.phone))) return true;
        if (emails.size && emails.has(normEmail(c.email))) return true;
        if (c.lineUserId && lineIds.has(c.lineUserId)) return true;
        if (r.customerId && custIds.has(r.customerId)) return true;
        return false;
      })
      .sort((a, b) => (a.start.date + ' ' + a.start.time < b.start.date + ' ' + b.start.time ? 1 : -1))
      .slice(0, lim)
      .map(r => ({
        id: r.id,
        date: r.start.date,
        startTime: r.start.time,
        endTime: r.end.time,
        status: r.status,
        cancelReason: r.cancelReason || null,
        upcoming: isUpcomingActive(r, nowKey),
        menus: formatMenusOf(r),
        total: r.pricing?.total || null,
        customer: {
          name: r.customer?.name || '',
          phone: r.customer?.phone || '',
          email: r.customer?.email || null,
          line: !!r.customer?.lineUserId
        },
        customerId: r.customerId || null,
        directMatch: directSet.has(r.id)
      }));

    return { ok: true, candidates };
  }

  function normalizeDeletionTarget({ customerId = null, reservationIds = null } = {}) {
    const cid = customerId ? String(customerId).trim() : null;
    const rids = Array.isArray(reservationIds)
      ? [...new Set(reservationIds.map(x => String(x || '').trim()).filter(Boolean))].sort()
      : null;
    if (!cid && (!rids || !rids.length)) fail('invalid_deletion_target');
    return { cid, rids: rids && rids.length ? rids : null };
  }

  async function collectDeletionPlan({ cid, rids, confirmName = undefined }) {
    const [rawCustomers, rawReservations, rawOps, rawNotifs] = await Promise.all([
      store.list('customers/'),
      store.list('reservations/'),
      store.list('operations/'),
      store.list('notifications/')
    ]);
    const allCustomers = rawCustomers.map(x => x.data).filter(Boolean);
    const custById = new Map(allCustomers.map(c => [c.id, c]));
    const allRes = rawReservations.map(x => x.data).filter(Boolean);
    const activeNonDeletedRes = allRes.filter(r => r.kind === 'reservation' && !r.customer?.deleted);
    const resById = new Map(activeNonDeletedRes.map(r => [r.id, r]));

    const collectMergedChain = seedIds => {
      const set = new Set(seedIds);
      let grew = true;
      while (grew) {
        grew = false;
        for (const c of allCustomers) {
          if (c.mergedInto && set.has(c.mergedInto) && !set.has(c.id)) {
            set.add(c.id);
            grew = true;
          }
        }
      }
      return set;
    };

    const targetCustIdSet = new Set();
    const referencedCustIds = new Set();
    const lineUserIdSet = new Set();
    const phoneNamePairs = new Set();
    const emailSet = new Set();
    const targetResIdSet = new Set();
    let primaryCustomerId = null;

    if (cid) {
      const primary = custById.get(cid);
      if (!primary || primary.mergedInto) fail('customer_not_found');
      if (confirmName !== undefined && normName(confirmName) !== normName(primary.name)) {
        return { ok: false, code: 'confirm_name_mismatch' };
      }
      primaryCustomerId = primary.id;
      for (const id of collectMergedChain([primary.id])) {
        targetCustIdSet.add(id);
        referencedCustIds.add(id);
      }
      const linkedResIds = new Set();
      for (const id of targetCustIdSet) {
        const c = custById.get(id);
        if (!c) continue;
        if (c.lineUserId) lineUserIdSet.add(c.lineUserId);
        const pn = phoneNameKey(c.phone, c.name); if (pn) phoneNamePairs.add(pn);
        const em = normEmail(c.email); if (em) emailSet.add(em);
        for (const rid of (c.reservationIds || [])) linkedResIds.add(rid);
      }
      // Two passes so any lineUserId discovered on a linked reservation also pulls in other bookings by that LINE user.
      for (let pass = 0; pass < 2; pass++) {
        for (const r of activeNonDeletedRes) {
          const matchById = linkedResIds.has(r.id) || (r.customerId && targetCustIdSet.has(r.customerId));
          const matchByLine = !!(r.customer?.lineUserId && lineUserIdSet.has(r.customer.lineUserId));
          const pn = phoneNameKey(r.customer?.phone, r.customer?.name);
          const matchByPN = !!(pn && phoneNamePairs.has(pn) && (!r.customerId || targetCustIdSet.has(r.customerId)));
          if (matchById || matchByLine || matchByPN) {
            targetResIdSet.add(r.id);
            if (r.customer?.lineUserId) lineUserIdSet.add(r.customer.lineUserId);
            if (pn) phoneNamePairs.add(pn);
            const em = normEmail(r.customer?.email); if (em) emailSet.add(em);
          }
        }
      }
      if (rids) {
        for (const id of rids) {
          const r = resById.get(id);
          if (!r) continue;
          targetResIdSet.add(r.id);
          if (r.customer?.lineUserId) lineUserIdSet.add(r.customer.lineUserId);
          const pn = phoneNameKey(r.customer?.phone, r.customer?.name); if (pn) phoneNamePairs.add(pn);
          const em = normEmail(r.customer?.email); if (em) emailSet.add(em);
        }
      }
    } else {
      // Mode B: target selected by reservationIds (works with karte OFF or ON).
      for (const id of rids) {
        const r = resById.get(id);
        if (!r) continue;
        targetResIdSet.add(r.id);
        if (r.customerId) referencedCustIds.add(r.customerId);
        if (r.customer?.lineUserId) lineUserIdSet.add(r.customer.lineUserId);
        const pn = phoneNameKey(r.customer?.phone, r.customer?.name); if (pn) phoneNamePairs.add(pn);
        const em = normEmail(r.customer?.email); if (em) emailSet.add(em);
      }
      if (!targetResIdSet.size) fail('reservation_not_found');

      // Find any kartes that belong to these selected reservations (e.g. if karte was previously ON).
      // Only delete a karte if no unselected non-deleted reservation still belongs to it.
      for (const c of allCustomers) {
        if (c.mergedInto) continue;
        const chain = collectMergedChain([c.id]);
        const chainResIds = new Set();
        for (const mid of chain) {
          const mc = custById.get(mid);
          if (!mc) continue;
          for (const rid of (mc.reservationIds || [])) chainResIds.add(rid);
        }
        const belongsToSelected = referencedCustIds.has(c.id) ||
          (c.lineUserId && lineUserIdSet.has(c.lineUserId)) ||
          [...chainResIds].some(rid => targetResIdSet.has(rid));
        if (!belongsToSelected) continue;
        referencedCustIds.add(c.id);

        const remainingForCust = activeNonDeletedRes.filter(r =>
          !targetResIdSet.has(r.id) &&
          (chain.has(r.customerId) || chainResIds.has(r.id) || (c.lineUserId && r.customer?.lineUserId === c.lineUserId))
        );
        if (remainingForCust.length === 0) {
          for (const mid of chain) {
            targetCustIdSet.add(mid);
            const mc = custById.get(mid);
            if (!mc) continue;
            if (mc.lineUserId) lineUserIdSet.add(mc.lineUserId);
            const pn = phoneNameKey(mc.phone, mc.name); if (pn) phoneNamePairs.add(pn);
            const em = normEmail(mc.email); if (em) emailSet.add(em);
          }
        }
      }
    }

    // Check for ANY upcoming active reservations for this customer (selected or linked).
    const cNow = clock();
    const nowKey = cNow.date + ' ' + cNow.time;
    const upcomingMap = new Map();
    for (const r of activeNonDeletedRes) {
      if (!isUpcomingActive(r, nowKey)) continue;
      const inTarget = targetResIdSet.has(r.id);
      const byCust = !!(r.customerId && (targetCustIdSet.has(r.customerId) || referencedCustIds.has(r.customerId)));
      const byLine = !!(r.customer?.lineUserId && lineUserIdSet.has(r.customer.lineUserId));
      const pn = phoneNameKey(r.customer?.phone, r.customer?.name);
      const byPN = !!(pn && phoneNamePairs.has(pn));
      if (inTarget || byCust || byLine || byPN) {
        upcomingMap.set(r.id, r);
      }
    }
    const upcomingReservations = [...upcomingMap.values()]
      .sort((a, b) => (a.start.date + ' ' + a.start.time < b.start.date + ' ' + b.start.time ? -1 : 1))
      .map(formatUpcomingItem);

    const reservationIds = [...targetResIdSet].sort();
    const customerIds = [...targetCustIdSet].sort();

    // Find operations/{requestId} carrying a copy of any target reservation.
    const operationIds = rawOps
      .filter(x => x.data && x.data.result && x.data.result.reservation && targetResIdSet.has(x.data.result.reservation.id))
      .map(x => x.path.slice('operations/'.length))
      .sort();

    // Find notifications/{id} tied to any target reservation, customerId, or lineUserId.
    const notificationIds = rawNotifs
      .filter(x => {
        const n = x.data;
        if (!n) return false;
        if (n.reservationId && targetResIdSet.has(n.reservationId)) return true;
        if (n.customerId && targetCustIdSet.has(n.customerId)) return true;
        if (n.lineUserId && lineUserIdSet.has(n.lineUserId)) return true;
        return false;
      })
      .map(x => x.path.slice('notifications/'.length))
      .sort();

    // Check lineLinks/{hash} and conversations/{hash} for all associated LINE user IDs.
    const allLineLinkPaths = [...new Set([...lineUserIdSet].map(lineLinkPath))].sort();
    const allConvPaths = [...new Set([...lineUserIdSet].map(convPath))].sort();
    const [linkSnaps, convSnaps] = await Promise.all([
      Promise.all(allLineLinkPaths.map(p => store.get(p))),
      Promise.all(allConvPaths.map(p => store.get(p)))
    ]);
    const existingLineLinkPaths = allLineLinkPaths.filter((_, i) => linkSnaps[i].exists);
    const existingConvPaths = allConvPaths.filter((_, i) => convSnaps[i].exists);

    // One-way SHA-256 fingerprints to detect new bookings entered during deletion without storing PII.
    const matchFingerprints = {
      customerIds,
      lineHashes: [...lineUserIdSet].map(u => sha256('delmatch:line:' + String(u))).sort(),
      phoneNameHashes: [...phoneNamePairs].map(pn => sha256('delmatch:pn:' + pn)).sort(),
      emailHashes: [...emailSet].map(e => sha256('delmatch:email:' + e)).sort()
    };

    return {
      ok: true,
      primaryCustomerId,
      upcomingReservations,
      customerIds,
      reservationIds,
      operationIds,
      notificationIds,
      lineLinkPaths: allLineLinkPaths,
      convPaths: allConvPaths,
      existingLineLinkPaths,
      existingConvPaths,
      matchFingerprints
    };
  }

  // Preview what will be deleted/anonymized and whether any upcoming active reservation blocks deletion.
  async function previewCustomerDeletion({ customerId = null, reservationIds = null } = {}, actorInput) {
    storeActor(actorInput);
    const target = normalizeDeletionTarget({ customerId, reservationIds });
    const plan = await collectDeletionPlan(target);
    if (!plan.ok) return plan;
    const canDelete = plan.upcomingReservations.length === 0;
    return {
      ok: true,
      canDelete,
      blockedReason: canDelete ? null : 'has_upcoming_reservations',
      upcomingReservations: plan.upcomingReservations,
      counts: {
        customers: plan.customerIds.length,
        reservations: plan.reservationIds.length,
        operations: plan.operationIds.length,
        notifications: plan.notificationIds.length,
        lineLinks: plan.existingLineLinkPaths.length,
        conversations: plan.existingConvPaths.length
      },
      target: {
        customerId: plan.primaryCustomerId,
        reservationIds: plan.reservationIds
      }
    };
  }

  // Delete all personal data of a customer (anonymizing reservations & operations, deleting karte, lineLinks,
  // notifications, conversations). Resumable and idempotent by requestId; records counts-only audit in deletions/{id}.
  async function deleteCustomerData({ requestId, customerId = null, reservationIds = null, confirmName = undefined, batchSize = 20 } = {}, actorInput) {
    const actor = storeActor(actorInput);
    const reqId = requestIdOf(requestId);
    const target = normalizeDeletionTarget({ customerId, reservationIds });
    const chunkSize = Math.min(Math.max(Math.floor(Number(batchSize) || 20), 1), 100);
    const contentHash = sha256({ kind: 'delete_customer_data', customerId: target.cid, reservationIds: target.rids });

    const formatDone = (doc, { replayed, resumed }) => ({
      ok: true,
      deletionId: doc.id,
      requestId: doc.requestId,
      counts: { ...doc.counts },
      postStartReservations: doc.postStartReservations || 0,
      completedAt: doc.completedAt,
      replayed,
      resumed
    });

    // Check existing deletion job for idempotency or resume.
    const existingDoc = await store.get(deletionPath(reqId));
    let job = null;
    let resumed = false;

    if (existingDoc.exists && existingDoc.data) {
      if (existingDoc.data.contentHash !== contentHash) fail('request_id_reused');
      if (existingDoc.data.status === 'completed') {
        return formatDone(existingDoc.data, { replayed: true, resumed: false });
      }
      job = existingDoc.data;
      resumed = true;
    } else {
      const plan = await collectDeletionPlan({ ...target, confirmName });
      if (!plan.ok) return plan;
      if (plan.upcomingReservations.length > 0) {
        return {
          ok: false,
          code: 'has_upcoming_reservations',
          upcomingCount: plan.upcomingReservations.length,
          upcomingReservations: plan.upcomingReservations
        };
      }

      // Phase 1: record the deletion plan atomically in deletions/{requestId}.
      const init = await store.runTransaction(async tx => {
        const cur = await tx.get(deletionPath(reqId));
        if (cur.exists && cur.data) {
          if (cur.data.contentHash !== contentHash) fail('request_id_reused');
          return { existing: cur.data };
        }
        const nowIso = isoNow();
        const fresh = {
          id: reqId,
          requestId: reqId,
          contentHash,
          status: 'in_progress',
          staffId: actor.staffId,
          startedAt: nowIso,
          updatedAt: nowIso,
          counts: {
            customers: 0,
            reservations: 0,
            operations: 0,
            notifications: 0,
            lineLinks: 0,
            conversations: 0
          },
          pending: {
            reservations: [...plan.reservationIds],
            operations: [...plan.operationIds],
            notifications: [...plan.notificationIds],
            lineLinks: [...plan.lineLinkPaths],
            conversations: [...plan.convPaths],
            customers: [...plan.customerIds]
          },
          knownReservationIds: [...plan.reservationIds],
          matchFingerprints: plan.matchFingerprints
        };
        tx.set(deletionPath(reqId), fresh);
        return { created: fresh };
      });
      if (init.existing) {
        if (init.existing.status === 'completed') return formatDone(init.existing, { replayed: true, resumed: false });
        job = init.existing;
        resumed = true;
      } else {
        job = init.created;
      }
    }

    // Phase 2: execute each pending bucket in transactional batches so interruption is always safely resumable.
    async function drainBucket(bucketKey, toPath, applyDoc) {
      let remaining = Array.isArray(job.pending?.[bucketKey]) ? [...job.pending[bucketKey]] : [];
      while (remaining.length > 0) {
        const chunk = remaining.slice(0, chunkSize);
        const batchOut = await store.runTransaction(async tx => {
          const docs = await tx.getAll([deletionPath(reqId), ...chunk.map(toPath)]);
          const delDoc = docs[0];
          if (!delDoc.exists || !delDoc.data) fail('deletion_state_missing');
          if (delDoc.data.status === 'completed') return { completed: delDoc.data, nextPending: [] };
          const cur = delDoc.data;
          const nowIso = isoNow();
          const checkNow = clock();
          const checkKey = checkNow.date + ' ' + checkNow.time;
          let countDelta = 0;
          for (let i = 0; i < chunk.length; i++) {
            const d = docs[i + 1];
            if (applyDoc(tx, chunk[i], toPath(chunk[i]), d, { nowIso, checkKey })) countDelta++;
          }
          const doneSet = new Set(chunk);
          const curPending = Array.isArray(cur.pending?.[bucketKey]) ? cur.pending[bucketKey] : remaining;
          const nextPending = curPending.filter(x => !doneSet.has(x));
          const nextJob = {
            ...cur,
            updatedAt: nowIso,
            counts: { ...cur.counts, [bucketKey]: (cur.counts?.[bucketKey] || 0) + countDelta },
            pending: { ...cur.pending, [bucketKey]: nextPending }
          };
          tx.set(deletionPath(reqId), nextJob);
          return { job: nextJob, nextPending };
        });
        if (batchOut.completed) return batchOut.completed;
        job = batchOut.job;
        remaining = batchOut.nextPending;
      }
      return null;
    }

    const doneEarly1 = await drainBucket('reservations', resPath, (tx, id, p, d, { nowIso, checkKey }) => {
      if (!d.exists || !d.data || d.data.customer?.deleted) return false;
      if (isUpcomingActive(d.data, checkKey)) return false;
      tx.set(p, anonymizeReservationDoc(d.data, nowIso));
      // 口コミ案内の記録 (last sent / stopped) for this customer goes too.
      const rk = reviewKeyOf(d.data);
      if (rk) tx.delete(reviewPath(rk));
      return true;
    });
    if (doneEarly1) return formatDone(doneEarly1, { replayed: true, resumed: false });

    const doneEarly2 = await drainBucket('operations', opPath, (tx, id, p, d) => {
      if (!d.exists || !d.data || !d.data.result || !d.data.result.reservation) return false;
      const nextRes = anonymizeOperationReservation(d.data.result.reservation);
      tx.set(p, { ...d.data, result: { ...d.data.result, reservation: nextRes } });
      return true;
    });
    if (doneEarly2) return formatDone(doneEarly2, { replayed: true, resumed: false });

    const doneEarly3 = await drainBucket('notifications', notifPath, (tx, id, p, d) => {
      if (!d.exists) return false;
      tx.delete(p);
      return true;
    });
    if (doneEarly3) return formatDone(doneEarly3, { replayed: true, resumed: false });

    const doneEarly4 = await drainBucket('lineLinks', p => p, (tx, id, p, d) => {
      if (!d.exists) return false;
      tx.delete(p);
      return true;
    });
    if (doneEarly4) return formatDone(doneEarly4, { replayed: true, resumed: false });

    const doneEarly5 = await drainBucket('conversations', p => p, (tx, id, p, d) => {
      if (!d.exists) return false;
      tx.delete(p);
      return true;
    });
    if (doneEarly5) return formatDone(doneEarly5, { replayed: true, resumed: false });

    const doneEarly6 = await drainBucket('customers', customerPath, (tx, id, p, d) => {
      if (!d.exists) return false;
      tx.delete(p);
      return true;
    });
    if (doneEarly6) return formatDone(doneEarly6, { replayed: true, resumed: false });

    // Phase 3: detect any reservations created for this customer AFTER deletion started (never delete them),
    // and finalize deletions/{requestId} with counts and timestamp only (no PII, no pending lists).
    const knownSet = new Set(job.knownReservationIds || []);
    const fp = job.matchFingerprints || { customerIds: [], lineHashes: [], phoneNameHashes: [], emailHashes: [] };
    const allResNow = (await store.list('reservations/')).map(x => x.data).filter(Boolean);
    // Only bookings made after the deletion started count: an older booking that merely shares an email (or
    // name+phone) with this customer but was not chosen for deletion is someone else's and is not "new".
    const startedAt = job.startedAt || '';
    const postStartCount = allResNow.filter(r => !knownSet.has(r.id) && (!startedAt || !r.createdAt || r.createdAt >= startedAt) && reservationMatchesFingerprints(r, fp)).length;

    const finalDoc = await store.runTransaction(async tx => {
      const cur = await tx.get(deletionPath(reqId));
      if (!cur.exists || !cur.data) fail('deletion_state_missing');
      if (cur.data.status === 'completed') return cur.data;
      const nowIso = isoNow();
      const completed = {
        id: cur.data.id,
        requestId: cur.data.requestId,
        contentHash: cur.data.contentHash,
        status: 'completed',
        staffId: cur.data.staffId,
        startedAt: cur.data.startedAt,
        completedAt: nowIso,
        counts: { ...cur.data.counts },
        postStartReservations: postStartCount
      };
      tx.set(deletionPath(reqId), completed);
      return completed;
    });

    return formatDone(finalDoc, { replayed: false, resumed });
  }

  // Legacy karte-specific delete entrypoint (requires features.karte: true) delegating to deleteCustomerData.
  // カルテの保存期間 (config.karte.deleteAfterYears): deletes customers whose last booking started before the
  // cutoff and who have nothing booked ahead, the same way as 「このお客様のデータを削除」. Runs at most once a
  // day (settings/karteRetention keeps the date). Returns { ran, deleted: [ids], skipped }.
  async function purgeExpiredCustomers({ force = false } = {}) {
    const years = config.karte?.deleteAfterYears;
    if (!config.features.karte || !years) return { ran: false, deleted: [], skipped: 0 };
    const c = clock();
    const mark = await store.get('settings/karteRetention');
    if (!force && mark.exists && mark.data.lastRunOn === c.date) return { ran: false, deleted: [], skipped: 0 };
    await store.runTransaction(async tx => { tx.set('settings/karteRetention', { lastRunOn: c.date, at: isoNow() }); });
    const cutoff = String(Number(c.date.slice(0, 4)) - years) + c.date.slice(4);
    const deleted = [];
    let skipped = 0;
    for (const { data: cust } of await store.list('customers/')) {
      if (!cust || cust.mergedInto) continue;
      let last = cust.lastBookedOn || null;
      if (!last) {
        // Customers saved before lastBookedOn existed: look at their bookings once and keep the date.
        const res = await Promise.all([...new Set(cust.reservationIds || [])].map(id => store.get(resPath(id))));
        last = res.filter(d => d.exists && d.data?.start).map(d => d.data.start.date).sort().pop() || (cust.createdAt || '').slice(0, 10) || c.date;
        await store.runTransaction(async tx => {
          const cur = await tx.get(customerPath(cust.id));
          if (cur.exists && !cur.data.lastBookedOn) tx.set(customerPath(cust.id), { ...cur.data, lastBookedOn: last });
        });
      }
      if (last >= cutoff) continue;
      // Check the bookings themselves before deleting (a moved booking may be later than lastBookedOn).
      const res = await Promise.all([...new Set(cust.reservationIds || [])].map(id => store.get(resPath(id))));
      const actual = res.filter(d => d.exists && d.data?.start).map(d => d.data.start.date).sort().pop() || last;
      if (actual >= cutoff) {
        await store.runTransaction(async tx => {
          const cur = await tx.get(customerPath(cust.id));
          if (cur.exists) tx.set(customerPath(cust.id), { ...cur.data, lastBookedOn: actual });
        });
        continue;
      }
      const out = await deleteCustomerData({ requestId: 'retention-' + cust.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60), customerId: cust.id }, { kind: 'store', staffId: 'karte-retention' });
      if (out.ok) deleted.push(cust.id); else skipped++;
    }
    return { ran: true, deleted, skipped };
  }

  async function deleteCustomer({ customerId, confirmName, requestId = null } = {}, actorInput) {
    karteActor(actorInput);
    const cid = String(customerId || '');
    if (!cid) fail('customer_not_found');
    const out = await deleteCustomerData({
      requestId: requestId || ('del-' + uuid()),
      customerId: cid,
      confirmName
    }, actorInput);
    if (!out.ok) return out;
    return {
      ...out,
      deletedCustomerId: cid,
      anonymizedReservations: out.counts.reservations,
      deletedLineLink: out.counts.lineLinks > 0
    };
  }

  // ------------------------------------------------------------------ 店舗設定（settings/overrides）
  function extractMenusList(cfg) {
    return [...cfg.menus.values()]
      .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1))
      .map(m => JSON.parse(JSON.stringify(m)));
  }

  // Coupons as plain config entries (null fields left out), in display order.
  function extractCouponsList(cfg) {
    return [...(cfg.coupons || new Map()).values()]
      .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1))
      .map(c => {
        const x = {};
        for (const [k, v] of Object.entries(c)) if (v !== null && v !== undefined && !(k === 'description' && v === '')) x[k] = Array.isArray(v) ? [...v] : v;
        return x;
      });
  }

  function extractEditableSettings(cfg) {
    return {
      menus: extractMenusList(cfg),
      coupons: extractCouponsList(cfg),
      booking: {
        sameDay: { enabled: cfg.booking.sameDay.enabled, leadMinutes: cfg.booking.sameDay.leadMinutes },
        customerCancelMinutesBefore: cfg.booking.customerCancelMinutesBefore,
        maxDaysAhead: cfg.booking.maxDaysAhead,
        approval: { enabled: cfg.booking.approval.enabled },
        dailyLimits: {
          perPhone: cfg.booking.dailyLimits.perPhone,
          perEmail: cfg.booking.dailyLimits.perEmail,
          total: cfg.booking.dailyLimits.total
        },
        cancelReasons: JSON.parse(JSON.stringify(cfg.booking.cancelReasons || []))
      },
      notify: {
        owner: cfg.notify.owner,
        customer: { line: cfg.notify.customer.line, email: cfg.notify.customer.email },
        reminder: { enabled: cfg.notify.reminder.enabled, time: cfg.notify.reminder.time, daysBefore: cfg.notify.reminder.daysBefore, sameDayTime: cfg.notify.reminder.sameDayTime },
        reviewRequest: { links: cfg.notify.reviewRequest.links.map(l => ({ label: l.label, url: l.url })), sendBy: cfg.notify.reviewRequest.sendBy }
      },
      features: {
        aiReception: cfg.features.aiReception
      },
      faq: JSON.parse(JSON.stringify(cfg.faq || [])),
      businessHours: {
        weekly: JSON.parse(JSON.stringify(cfg.businessHours.weekly)),
        closedRules: JSON.parse(JSON.stringify(cfg.businessHours.closedRules)),
        schedule: JSON.parse(JSON.stringify(cfg.businessHours.schedule || []))
      }
    };
  }

  function listChangedKeys(ov) {
    const keys = [];
    if (!ov || typeof ov !== 'object') return keys;
    if (ov.booking) {
      if (ov.booking.sameDay) {
        if ('enabled' in ov.booking.sameDay) keys.push('booking.sameDay.enabled');
        if ('leadMinutes' in ov.booking.sameDay) keys.push('booking.sameDay.leadMinutes');
      }
      if ('customerCancelMinutesBefore' in ov.booking) keys.push('booking.customerCancelMinutesBefore');
      if ('maxDaysAhead' in ov.booking) keys.push('booking.maxDaysAhead');
      if (ov.booking.approval && 'enabled' in ov.booking.approval) keys.push('booking.approval.enabled');
      if (ov.booking.dailyLimits) {
        for (const k of ['perPhone', 'perEmail', 'total']) {
          if (k in ov.booking.dailyLimits) keys.push('booking.dailyLimits.' + k);
        }
      }
      if ('cancelReasons' in ov.booking) keys.push('booking.cancelReasons');
    }
    if (ov.notify) {
      if ('owner' in ov.notify) keys.push('notify.owner');
      if (ov.notify.customer) {
        if ('line' in ov.notify.customer) keys.push('notify.customer.line');
        if ('email' in ov.notify.customer) keys.push('notify.customer.email');
      }
      if (ov.notify.reminder) {
        if ('enabled' in ov.notify.reminder) keys.push('notify.reminder.enabled');
        if ('time' in ov.notify.reminder) keys.push('notify.reminder.time');
      }
      if (ov.notify.reviewRequest && 'links' in ov.notify.reviewRequest) keys.push('notify.reviewRequest.links');
    }
    if (ov.features && 'aiReception' in ov.features) keys.push('features.aiReception');
    if ('faq' in ov) keys.push('faq');
    if ('menus' in ov) keys.push('menus');
    if ('coupons' in ov) keys.push('coupons');
    if (Array.isArray(ov.businessHoursSchedule) && ov.businessHoursSchedule.length) keys.push('businessHoursSchedule');
    return keys;
  }

  function pruneMatchingDefaults(ov) {
    const out = JSON.parse(JSON.stringify(ov || {}));
    const pruneObj = o => (o && typeof o === 'object' && Object.keys(o).length ? o : undefined);
    if (out.booking) {
      if (out.booking.sameDay) {
        if (out.booking.sameDay.enabled === config.booking.sameDay.enabled) delete out.booking.sameDay.enabled;
        if (out.booking.sameDay.leadMinutes === config.booking.sameDay.leadMinutes) delete out.booking.sameDay.leadMinutes;
        if (!pruneObj(out.booking.sameDay)) delete out.booking.sameDay;
      }
      if (out.booking.customerCancelMinutesBefore === config.booking.customerCancelMinutesBefore) delete out.booking.customerCancelMinutesBefore;
      if (out.booking.maxDaysAhead === config.booking.maxDaysAhead) delete out.booking.maxDaysAhead;
      if (out.booking.approval) {
        if (out.booking.approval.enabled === config.booking.approval.enabled) delete out.booking.approval.enabled;
        if (!pruneObj(out.booking.approval)) delete out.booking.approval;
      }
      if (out.booking.dailyLimits) {
        for (const k of ['perPhone', 'perEmail', 'total']) {
          if (out.booking.dailyLimits[k] === config.booking.dailyLimits[k]) delete out.booking.dailyLimits[k];
        }
        if (!pruneObj(out.booking.dailyLimits)) delete out.booking.dailyLimits;
      }
      if ('cancelReasons' in out.booking && canonical(out.booking.cancelReasons) === canonical(config.booking.cancelReasons || [])) {
        delete out.booking.cancelReasons;
      }
      if (!pruneObj(out.booking)) delete out.booking;
    }
    if (out.notify) {
      if (out.notify.owner === config.notify.owner) delete out.notify.owner;
      if (out.notify.customer) {
        if (out.notify.customer.line === config.notify.customer.line) delete out.notify.customer.line;
        if (out.notify.customer.email === config.notify.customer.email) delete out.notify.customer.email;
        if (!pruneObj(out.notify.customer)) delete out.notify.customer;
      }
      if (out.notify.reminder) {
        if (out.notify.reminder.enabled === config.notify.reminder.enabled) delete out.notify.reminder.enabled;
        if (out.notify.reminder.time === config.notify.reminder.time) delete out.notify.reminder.time;
        if (!pruneObj(out.notify.reminder)) delete out.notify.reminder;
      }
      if (out.notify.reviewRequest) {
        if ('links' in out.notify.reviewRequest && canonical(out.notify.reviewRequest.links) === canonical(config.notify.reviewRequest.links)) delete out.notify.reviewRequest.links;
        if (!pruneObj(out.notify.reviewRequest)) delete out.notify.reviewRequest;
      }
      if (!pruneObj(out.notify)) delete out.notify;
    }
    if (out.features) {
      if (out.features.aiReception === config.features.aiReception) delete out.features.aiReception;
      if (!pruneObj(out.features)) delete out.features;
    }
    if ('faq' in out && canonical(out.faq) === canonical(config.faq || [])) delete out.faq;
    if ('coupons' in out && canonical(extractCouponsList(applyConfigOverrides(rawConfig, { coupons: out.coupons }))) === canonical(extractCouponsList(config))) delete out.coupons;
    if ('menus' in out) {
      const mergedMenus = mergeMenusWithConfig(rawConfig, out.menus, config.booking.slotMinutes);
      if (canonical(mergedMenus) === canonical(extractMenusList(config))) delete out.menus;
    }
    if (Array.isArray(out.businessHoursSchedule) && !out.businessHoursSchedule.length) delete out.businessHoursSchedule;
    return out;
  }

  function buildSettingsPayload(overrideDoc) {
    const ov = overrideDoc && overrideDoc.exists && overrideDoc.data && overrideDoc.data.values ? overrideDoc.data.values : {};
    const { effConfig } = resolveEffective(overrideDoc);
    const today = clock().date;
    const activeBh = businessHoursForDate(effConfig, today);
    return {
      revision: overrideDoc && overrideDoc.exists ? (overrideDoc.data.revision || 0) : 0,
      updatedAt: overrideDoc && overrideDoc.exists ? (overrideDoc.data.updatedAt || null) : null,
      overrides: JSON.parse(JSON.stringify(ov)),
      defaults: extractEditableSettings(config),
      effective: extractEditableSettings(effConfig),
      activeBusinessHours: {
        weekly: JSON.parse(JSON.stringify(activeBh.weekly)),
        closedRules: JSON.parse(JSON.stringify(activeBh.closedRules))
      },
      changedKeys: listChangedKeys(ov),
      today,
      slotMinutes: config.booking.slotMinutes,
      calendarStart: config.admin.calendarStart,
      calendarEnd: config.admin.calendarEnd
    };
  }

  async function getEffectiveConfig() {
    return resolveEffective(await store.get(OVERRIDES)).effConfig;
  }

  async function getEffectiveEvaluator() {
    return resolveEffective(await store.get(OVERRIDES)).effEvaluator;
  }

  async function getSettings(actorInput) {
    const actor = actorOf(actorInput);
    if (actor.kind !== 'store') fail('unauthorized_store_operation');
    return buildSettingsPayload(await store.get(OVERRIDES));
  }

  // Preview which existing active reservations fall on a closed day under a proposed scheduled business-hours change.
  async function previewBusinessHoursChange({ from, weekly, closedRules } = {}, actorInput) {
    const actor = actorOf(actorInput);
    if (actor.kind !== 'store') fail('unauthorized_store_operation');
    const today = clock().date;
    if (!T.isDate(from)) fail('invalid_config', '適用開始日は "YYYY-MM-DD" 形式で指定してください');
    if (from < today) fail('invalid_config', '適用開始日は今日以降の日付にしてください');
    const [normalizedRule] = normalizeBusinessHoursSchedule([{ from, weekly, closedRules }]);

    const [settingsDoc, overridesDoc, allRes] = await Promise.all([
      store.get(SETTINGS),
      store.get(OVERRIDES),
      store.list('reservations/')
    ]);
    const specialDays = settingsDoc.exists ? settingsDoc.data.days : {};
    const curOv = overridesDoc.exists && overridesDoc.data?.values ? JSON.parse(JSON.stringify(overridesDoc.data.values)) : {};
    const existingSched = Array.isArray(curOv.businessHoursSchedule) ? curOv.businessHoursSchedule.filter(e => e.from !== from) : [];
    const nextSched = normalizeBusinessHoursSchedule([...existingSched, normalizedRule]);
    const previewConfig = applyConfigOverrides(rawConfig, { ...curOv, businessHoursSchedule: nextSched });

    const affectedReservations = allRes
      .map(x => x.data)
      .filter(r => r && r.kind === 'reservation' && ACTIVE.includes(r.status) && r.start.date >= from)
      .filter(r => dayHours(previewConfig, r.start.date, specialDays).closed)
      .sort((a, b) => (a.start.date + a.start.time < b.start.date + b.start.time ? -1 : 1))
      .map(r => ({
        id: r.id,
        date: r.start.date,
        startTime: r.start.time,
        endTime: r.end.time,
        status: r.status,
        customerName: r.customer?.name || ''
      }));

    return { ok: true, from, affectedReservations };
  }

  // Update store overrides atomically with revision conflict check & full normalizeConfig validation.
  async function updateSettings({ patch = null, resetKeys = null, resetAll = false, expectedRevision, aiAvailability = null } = {}, actorInput) {
    const actor = actorOf(actorInput);
    if (actor.kind !== 'store') fail('unauthorized_store_operation');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) fail('invalid_revision');

    return store.runTransaction(async tx => {
      const curDoc = await tx.get(OVERRIDES);
      const reviewState = await tx.get(REVIEW_STATE);
      const curRev = curDoc.exists ? (curDoc.data.revision || 0) : 0;
      if (curRev !== expectedRevision) {
        return { ok: false, code: 'revision_conflict', currentRevision: curRev };
      }
      const today = clock().date;
      let nextValues = resetAll ? {} : JSON.parse(JSON.stringify(curDoc.exists && curDoc.data?.values ? curDoc.data.values : {}));

      // Handle explicit key resets
      if (Array.isArray(resetKeys)) {
        for (const key of resetKeys) {
          if (key === 'businessHoursSchedule') delete nextValues.businessHoursSchedule;
          else if (key === 'faq') delete nextValues.faq;
          else if (key === 'menus') delete nextValues.menus;
          else if (key === 'coupons') delete nextValues.coupons;
          else if (key === 'features.aiReception' && nextValues.features) delete nextValues.features.aiReception;
          else if (key === 'notify.owner' && nextValues.notify) delete nextValues.notify.owner;
          else if (key === 'notify.customer' && nextValues.notify) delete nextValues.notify.customer;
          else if (key === 'notify.customer.line' && nextValues.notify?.customer) delete nextValues.notify.customer.line;
          else if (key === 'notify.customer.email' && nextValues.notify?.customer) delete nextValues.notify.customer.email;
          else if (key === 'notify.reminder' && nextValues.notify) delete nextValues.notify.reminder;
          else if (key === 'notify.reminder.enabled' && nextValues.notify?.reminder) delete nextValues.notify.reminder.enabled;
          else if (key === 'notify.reminder.time' && nextValues.notify?.reminder) delete nextValues.notify.reminder.time;
          else if ((key === 'notify.reviewRequest' || key === 'notify.reviewRequest.links') && nextValues.notify) delete nextValues.notify.reviewRequest;
          else if (key === 'booking.sameDay' && nextValues.booking) delete nextValues.booking.sameDay;
          else if (key === 'booking.sameDay.enabled' && nextValues.booking?.sameDay) delete nextValues.booking.sameDay.enabled;
          else if (key === 'booking.sameDay.leadMinutes' && nextValues.booking?.sameDay) delete nextValues.booking.sameDay.leadMinutes;
          else if (key === 'booking.customerCancelMinutesBefore' && nextValues.booking) delete nextValues.booking.customerCancelMinutesBefore;
          else if (key === 'booking.maxDaysAhead' && nextValues.booking) delete nextValues.booking.maxDaysAhead;
          else if (key === 'booking.approval' && nextValues.booking) delete nextValues.booking.approval;
          else if (key === 'booking.approval.enabled' && nextValues.booking?.approval) delete nextValues.booking.approval.enabled;
          else if (key === 'booking.dailyLimits' && nextValues.booking) delete nextValues.booking.dailyLimits;
          else if (key === 'booking.dailyLimits.perPhone' && nextValues.booking?.dailyLimits) delete nextValues.booking.dailyLimits.perPhone;
          else if (key === 'booking.dailyLimits.perEmail' && nextValues.booking?.dailyLimits) delete nextValues.booking.dailyLimits.perEmail;
          else if (key === 'booking.dailyLimits.total' && nextValues.booking?.dailyLimits) delete nextValues.booking.dailyLimits.total;
          else if (key === 'booking.cancelReasons' && nextValues.booking) delete nextValues.booking.cancelReasons;
        }
      }

      // Apply patch
      if (patch && typeof patch === 'object') {
        const cleanPatch = { ...patch };
        const addRule = cleanPatch.businessHoursRule;
        const removeFrom = cleanPatch.removeBusinessHoursFrom;
        delete cleanPatch.businessHoursRule;
        delete cleanPatch.removeBusinessHoursFrom;

        if (addRule !== undefined) {
          if (!addRule || typeof addRule !== 'object' || !T.isDate(addRule.from)) {
            fail('invalid_config', '適用開始日は "YYYY-MM-DD" 形式で指定してください');
          }
          if (addRule.from < today) {
            fail('invalid_config', '適用開始日は今日以降の日付にしてください');
          }
          const [normalizedRule] = normalizeBusinessHoursSchedule([{
            from: addRule.from,
            weekly: addRule.weekly,
            closedRules: addRule.closedRules || []
          }]);
          const prev = Array.isArray(nextValues.businessHoursSchedule)
            ? nextValues.businessHoursSchedule.filter(e => e.from !== normalizedRule.from)
            : [];
          nextValues.businessHoursSchedule = normalizeBusinessHoursSchedule([...prev, normalizedRule]);
        }

        if (removeFrom !== undefined) {
          if (Array.isArray(nextValues.businessHoursSchedule)) {
            nextValues.businessHoursSchedule = nextValues.businessHoursSchedule.filter(e => e.from !== String(removeFrom));
            if (!nextValues.businessHoursSchedule.length) delete nextValues.businessHoursSchedule;
          }
        }

        if (cleanPatch.businessHoursSchedule !== undefined) {
          const prevSched = Array.isArray(nextValues.businessHoursSchedule) ? nextValues.businessHoursSchedule : [];
          const prevMap = new Map(prevSched.map(e => [e.from, canonical(e)]));
          const nextSched = normalizeBusinessHoursSchedule(cleanPatch.businessHoursSchedule);
          for (const e of nextSched) {
            if (prevMap.get(e.from) !== canonical(e) && e.from < today) {
              fail('invalid_config', '適用開始日は今日以降の日付にしてください');
            }
          }
        }

        const validatedPatch = normalizeOverrides(cleanPatch, { slotMinutes: config.booking.slotMinutes });
        if (validatedPatch.booking) {
          nextValues.booking = nextValues.booking || {};
          if (validatedPatch.booking.sameDay) nextValues.booking.sameDay = { ...(nextValues.booking.sameDay || {}), ...validatedPatch.booking.sameDay };
          if (validatedPatch.booking.customerCancelMinutesBefore !== undefined) nextValues.booking.customerCancelMinutesBefore = validatedPatch.booking.customerCancelMinutesBefore;
          if (validatedPatch.booking.maxDaysAhead !== undefined) nextValues.booking.maxDaysAhead = validatedPatch.booking.maxDaysAhead;
          if (validatedPatch.booking.approval) nextValues.booking.approval = { ...(nextValues.booking.approval || {}), ...validatedPatch.booking.approval };
          if (validatedPatch.booking.dailyLimits) nextValues.booking.dailyLimits = { ...(nextValues.booking.dailyLimits || {}), ...validatedPatch.booking.dailyLimits };
          if (validatedPatch.booking.cancelReasons !== undefined) nextValues.booking.cancelReasons = validatedPatch.booking.cancelReasons;
        }
        if (validatedPatch.notify) {
          nextValues.notify = nextValues.notify || {};
          if (validatedPatch.notify.owner !== undefined) nextValues.notify.owner = validatedPatch.notify.owner;
          if (validatedPatch.notify.customer) nextValues.notify.customer = { ...(nextValues.notify.customer || {}), ...validatedPatch.notify.customer };
          if (validatedPatch.notify.reminder) nextValues.notify.reminder = { ...(nextValues.notify.reminder || {}), ...validatedPatch.notify.reminder };
          if (validatedPatch.notify.reviewRequest) nextValues.notify.reviewRequest = { ...validatedPatch.notify.reviewRequest };
        }
        if (validatedPatch.features) {
          nextValues.features = { ...(nextValues.features || {}), ...validatedPatch.features };
        }
        if (validatedPatch.businessHoursSchedule !== undefined) {
          nextValues.businessHoursSchedule = validatedPatch.businessHoursSchedule;
        }
        if (validatedPatch.faq !== undefined) {
          nextValues.faq = validatedPatch.faq;
        }
        if (validatedPatch.coupons !== undefined) {
          nextValues.coupons = validatedPatch.coupons;
        }
        if (validatedPatch.menus !== undefined) {
          assertMenusKeepReferencedIds(nextValues.coupons !== undefined ? { ...rawConfig, coupons: nextValues.coupons } : rawConfig, validatedPatch.menus);
          nextValues.menus = validatedPatch.menus;
        }
      }

      // Check AI availability if AI reception is being enabled
      const willEnableAi = nextValues.features?.aiReception === true || (nextValues.features?.aiReception === undefined && config.features.aiReception === true);
      if (patch?.features?.aiReception === true && willEnableAi && aiAvailability && !aiAvailability.available) {
        return { ok: false, code: 'ai_not_available', message: aiAvailability.reason || '必要な環境変数が設定されていないためAI受付をONにできません。' };
      }

      nextValues = pruneMatchingDefaults(normalizeOverrides(nextValues, { slotMinutes: config.booking.slotMinutes }));
      // Run full normalizeConfig validation on the merged result before committing.
      const nextEff = applyConfigOverrides(rawConfig, nextValues);

      const nextDoc = { revision: curRev + 1, updatedAt: isoNow(), values: nextValues };
      tx.set(OVERRIDES, nextDoc);
      // 口コミ案内: visits count from the moment links are registered (so past visits are not all sent at once).
      const hadSince = reviewState.exists && reviewState.data.activeSince;
      if (nextEff.notify.reviewRequest.links.length && !hadSince) {
        const c = clock();
        tx.set(REVIEW_STATE, { activeSince: c.date + ' ' + c.time, updatedAt: isoNow() });
      } else if (!nextEff.notify.reviewRequest.links.length && hadSince) {
        tx.set(REVIEW_STATE, { activeSince: null, updatedAt: isoNow() });
      }
      return { ok: true, revision: nextDoc.revision, settings: buildSettingsPayload({ exists: true, data: nextDoc }) };
    });
  }

  return Object.freeze({ config, evaluator, listMenus: evaluator.listMenus, listCoupons: evaluator.listCoupons, listQuestions: evaluator.listQuestions, create, reschedule, cancel, approve, reject,
    purgeExpiredCustomers, activeReservationsBetween, autoConfirmDue, claimDueReminders, listDueReminders, claimReminder, recordReminderResult, cancelTokenFor: tokenFor,
    scanReviewRequests, claimReviewRequest, recordReviewRequestResult, reviewRequestAllowed, reviewStopLinkFor, stopReviewRequests,
    availability, getReservation, listReservations, listBusinessDays, setSpecialDay,
    getEffectiveConfig, getEffectiveEvaluator, getSettings, previewBusinessHoursChange, updateSettings,
    getLineLink, setLineFriendship, unlinkLine, listLineReservations, listLinePastVisits,
    searchCustomers, createCustomer, getCustomer, addCustomerNote, setCustomerProfileNote, setCustomerVisitRecord, dismissMergeSuggestion, mergeCustomers, deleteCustomer,
    prepareCustomerLineMessage, recordCustomerLineMessage,
    searchReservationsForDeletion, previewCustomerDeletion, deleteCustomerData });
}

module.exports = { createBookingService, defaultValidateCustomer, customerKeyOf, maskPhone, lineLinkPathOf, conversationPathOf, canonical, sha256 };
