'use strict';
// Deterministic booking evaluation: menus -> effective menus -> price and duration -> start times.
// Pure functions of (config, request, snapshot). Nothing here reads a clock or a database.

const { fail } = require('./errors.cjs');
const T = require('./time.cjs');
const { dayHours } = require('./config.cjs');

const BOOKABLE = ['allowed', 'allowed_with_warnings'];
const NOT_BOOKABLE = ['rejected', 'unavailable', 'needs_store_confirmation'];

// Highest number of intervals that overlap anywhere inside [start, end).
function peakOverlap(intervals, start, end) {
  const hits = intervals.filter(r => r.start < end && r.end > start);
  if (!hits.length) return { peak: 0, hits };
  const points = [start, ...hits.map(r => r.start).filter(s => s > start && s < end)];
  const peak = Math.max(...points.map(p => hits.filter(r => r.start <= p && r.end > p).length));
  return { peak, hits };
}

// Answers to the salon's own questions (extension.questions): { questionId: optionValue }, short strings only.
function cleanAnswers(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('invalid_answers');
  const out = {};
  const keys = Object.keys(raw);
  if (keys.length > 20) fail('invalid_answers');
  for (const k of keys) {
    const v = raw[k];
    if (v === undefined || v === null || v === '') continue;
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(k) || typeof v !== 'string' || v.length > 40 || /[\u0000-\u001f]/.test(v)) fail('invalid_answers');
    out[k] = v;
  }
  return out;
}

// extension (optional): the salon's own rules, a plain object, e.g. loaded from SALON_EXTENSION.
//   questions: [{ id, label, options: [{ value, label, note?, rememberAs? }], menuIds?: [...], askFirst? }]  asked when one of
//     menuIds is picked (all menus if absent). askFirst (questions for all menus only): the booking page asks it on its own
//     screen before the menus (not again in the menu list), unless this device remembers the answer or linkedAnswer applies.
//     rememberAs: the answer this device keeps after a booking with this option (e.g. a first visit becomes "returning").
//     linkedAnswer (askFirst questions): the answer taken for a customer linked through LINE, who has booked before.
//   adjust({ authority, menuIds, items, answers, date }) -> { addItems?: [{ id, name, priceYen, durationMinutes }],
//     reasons?: [{ code, message }], missing?: [questionId] }   pure: no clock, no store, no I/O.
function createEvaluator(config, { extension = null } = {}) {
  const questions = normalizeQuestions(extension && extension.questions);
  function normalizeQuestions(list) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list) || list.length > 20) fail('invalid_extension', 'questions');
    return list.map(q => {
      if (!q || !/^[A-Za-z0-9_-]{1,40}$/.test(q.id) || typeof q.label !== 'string' || !q.label || !Array.isArray(q.options) || !q.options.length) fail('invalid_extension', 'questions');
      if (q.linkedAnswer !== undefined && (typeof q.linkedAnswer !== 'string' || !q.options.some(x => x && x.value === q.linkedAnswer))) fail('invalid_extension', 'questions.' + q.id);
      const options = q.options.map(o => {
        if (!o || typeof o.value !== 'string' || !o.value || o.value.length > 40 || typeof o.label !== 'string') fail('invalid_extension', 'questions.' + q.id);
        if (o.note !== undefined && typeof o.note !== 'string') fail('invalid_extension', 'questions.' + q.id);
        if (o.rememberAs !== undefined && (typeof o.rememberAs !== 'string' || !q.options.some(x => x.value === o.rememberAs))) fail('invalid_extension', 'questions.' + q.id);
        return { value: o.value, label: o.label, ...(o.note ? { note: o.note } : {}), ...(o.rememberAs ? { rememberAs: o.rememberAs } : {}) };
      });
      return { id: q.id, label: q.label, options, menuIds: Array.isArray(q.menuIds) ? [...q.menuIds] : null, ...(q.askFirst === true && !q.menuIds ? { askFirst: true } : {}), ...(q.askFirst === true && !q.menuIds && typeof q.linkedAnswer === 'string' ? { linkedAnswer: q.linkedAnswer } : {}) };
    });
  }

  const { booking, menus, rules } = config;
  const coupons = config.coupons || new Map();

  function normalizeMenuIds(menuIds, normalizationLog = null) {
    // 1) containment: "カット＋シェービング" already includes "カット".
    // 2) normalization: "カット" + "シェービング" become "カット＋シェービング".
    // Repeat until nothing changes, because one step can expose the next.
    const set = new Set(menuIds);
    for (let changed = true; changed;) {
      changed = false;
      for (const c of rules.contains) {
        if (set.has(c.container) && set.has(c.included)) { set.delete(c.included); changed = true; if (normalizationLog) normalizationLog.push({ removed: [c.included], kept: c.container }); }
      }
      for (const n of rules.normalizations) {
        if (n.from.every(id => set.has(id))) { n.from.forEach(id => set.delete(id)); set.add(n.to); changed = true; if (normalizationLog) normalizationLog.push({ removed: n.from, kept: n.to }); }
      }
    }
    return [...set].sort((a, b) => menus.get(a).sortOrder - menus.get(b).sortOrder || (a < b ? -1 : 1));
  }

  function selectMenus(menuIds, variants, store, result) {
    if (!Array.isArray(menuIds) || !menuIds.length || menuIds.length > 20 || new Set(menuIds).size !== menuIds.length ||
        menuIds.some(id => typeof id !== 'string')) fail('invalid_menu_ids');
    for (const id of menuIds) {
      const m = menus.get(id);
      if (!m) { result.reasons.push({ code: 'unknown_menu', menuIds: [id] }); continue; }
      if (!store && m.hidden) result.reasons.push({ code: 'menu_hidden', menuIds: [id] });
      else if (!store && !m.online) result.reasons.push({ code: 'menu_not_bookable_online', menuIds: [id] });
    }
    if (result.reasons.length) return null;

    const effective = normalizeMenuIds(menuIds, result.normalization);
    const set = new Set(effective);
    for (const ex of rules.exclusions) if (ex.every(id => set.has(id))) result.reasons.push({ code: 'excluded_combination', menuIds: ex });
    if (result.reasons.length) return null;

    const v = variants || {};
    const items = [];
    for (const id of effective) {
      const m = menus.get(id);
      if (m.variants) {
        const key = v[id];
        if (key === undefined || key === null) { result.missingInformation.push('variants.' + id); continue; }
        const picked = m.variants[key];
        if (!picked) { result.reasons.push({ code: 'unknown_variant', menuIds: [id] }); continue; }
        items.push({ menuId: id, name: m.name, variant: key, variantLabel: picked.label, priceYen: picked.priceYen, priceMaxYen: picked.priceMaxYen, durationMinutes: picked.durationMinutes });
      } else {
        items.push({
          menuId: id, name: m.name, variant: null, variantLabel: null,
          priceYen: m.priceYen, priceMaxYen: m.priceMaxYen,
          ...(m.priceFrom ? { priceFrom: true } : {}),
          durationMinutes: m.durationMinutes
        });
      }
    }
    return { effective, items };
  }

  function priceOf(items, discountDisabled, coupon = null, couponEffectiveIds = null) {
    const subtotal = { minYen: 0, maxYen: 0 };
    for (const i of items) { subtotal.minYen += i.priceYen; subtotal.maxYen += i.priceMaxYen; }
    let discount = { amountYen: 0, menuIds: [], label: '' };
    let couponOut = null;
    let total;
    if (coupon) {
      // Coupons replace pairDiscounts so discounts are never stacked twice.
      if (coupon.priceYen !== null) {
        const covered = new Set(couponEffectiveIds || coupon.menuIds);
        let couponBaseMin = 0, extraMin = 0, extraMax = 0;
        for (const i of items) {
          if (covered.has(i.menuId)) couponBaseMin += i.priceYen;
          else { extraMin += i.priceYen; extraMax += i.priceMaxYen; }
        }
        total = { minYen: coupon.priceYen + extraMin, maxYen: coupon.priceYen + extraMax };
        couponOut = { id: coupon.id, name: coupon.name, amountYen: Math.max(0, couponBaseMin - coupon.priceYen) };
      } else {
        total = { minYen: Math.max(0, subtotal.minYen - coupon.discountYen), maxYen: Math.max(0, subtotal.maxYen - coupon.discountYen) };
        couponOut = { id: coupon.id, name: coupon.name, amountYen: subtotal.minYen - total.minYen };
      }
    } else {
      if (!discountDisabled) {
        const ids = items.map(i => i.menuId);
        for (const r of rules.pairDiscounts) for (const x of ids) for (const y of ids) {
          if (x !== y && r.a.includes(x) && r.b.includes(y) && r.discountYen > discount.amountYen) discount = { amountYen: r.discountYen, menuIds: [x, y], label: r.label };
        }
      }
      total = { minYen: Math.max(0, subtotal.minYen - discount.amountYen), maxYen: Math.max(0, subtotal.maxYen - discount.amountYen) };
    }
    return { items: items.map(i => ({ ...i })), subtotal, discount, coupon: couponOut, total, certainty: total.minYen === total.maxYen ? 'exact' : 'estimate' };
  }

  function durationOf(effective, items, coupon = null, couponEffectiveIds = null) {
    if (coupon && coupon.durationMinutes) {
      const covered = new Set(couponEffectiveIds || coupon.menuIds);
      const rest = items.filter(i => !covered.has(i.menuId)).reduce((s, i) => s + i.durationMinutes, 0);
      return coupon.durationMinutes + rest;
    }
    // A dedicated duration for an exact combination wins over the sum (most specific = most menus).
    const match = rules.combinationDurations.filter(c => c.menuIds.every(id => effective.includes(id)))
      .sort((a, b) => b.menuIds.length - a.menuIds.length)[0];
    if (!match) return items.reduce((s, i) => s + i.durationMinutes, 0);
    const rest = items.filter(i => !match.menuIds.includes(i.menuId)).reduce((s, i) => s + i.durationMinutes, 0);
    return match.durationMinutes + rest;
  }

  function isCouponUnavailableOnDate(coupon, date) {
    if (!coupon) return false;
    if (coupon.validFrom && date < coupon.validFrom) return true;
    if (coupon.validUntil && date > coupon.validUntil) return true;
    if (coupon.weekdays && !coupon.weekdays.includes(T.weekday(date))) return true;
    return false;
  }

  // snapshot: { now:{date,time}, occupancy:[{id,startDate,startTime,endDate,endTime}], specialDays?, discountDisabled? }
  // request:  { menuIds, variants?, couponId?, date, time?, excludeReservationId?, durationOverrideMinutes?, force? }
  // authority: 'customer' | 'store'
  function evaluate(request, snapshot, authority = 'customer') {
    if (!['customer', 'store'].includes(authority)) fail('invalid_authority');
    const store = authority === 'store';
    if (!snapshot || !snapshot.now || !T.isDate(snapshot.now.date) || !T.isTime(snapshot.now.time)) fail('invalid_snapshot_clock');
    const hasCouponId = request.couponId !== undefined && request.couponId !== null && request.couponId !== '';
    const coupon = hasCouponId && typeof request.couponId === 'string' ? (coupons.get(request.couponId) || null) : null;
    const unknownCoupon = hasCouponId && !coupon;
    const offlineCouponForCustomer = !!(coupon && !store && !coupon.online);

    let mergedMenuIds = request.menuIds;
    if (coupon) {
      if (mergedMenuIds === undefined || mergedMenuIds === null) {
        mergedMenuIds = [...coupon.menuIds];
      } else if (Array.isArray(mergedMenuIds)) {
        if (new Set(mergedMenuIds).size !== mergedMenuIds.length || mergedMenuIds.some(id => typeof id !== 'string')) fail('invalid_menu_ids');
        const set = new Set(mergedMenuIds);
        mergedMenuIds = [...mergedMenuIds];
        for (const id of coupon.menuIds) if (!set.has(id)) mergedMenuIds.push(id);
      }
    }

    const result = {
      state: 'needs_information', bookable: null, authority, inputMenuIds: mergedMenuIds, effectiveMenuIds: null,
      couponId: coupon ? coupon.id : (hasCouponId ? request.couponId : null),
      missingInformation: [], reasons: [], normalization: [], warnings: [], pricing: null, durationMinutes: null, scheduling: null
    };
    const finish = state => {
      result.state = state;
      result.bookable = BOOKABLE.includes(state) ? true : NOT_BOOKABLE.includes(state) ? false : null;
      result.missingInformation = [...new Set(result.missingInformation)];
      return result;
    };

    if (!store && (unknownCoupon || offlineCouponForCustomer)) {
      result.reasons.push({ code: 'coupon_not_available', couponId: request.couponId });
      return finish('rejected');
    }

    const picked = selectMenus(mergedMenuIds, request.variants, store, result);
    if (!picked) return finish('rejected');
    result.effectiveMenuIds = picked.effective;
    if (result.reasons.length) return finish('rejected');
    if (result.missingInformation.length) return finish('needs_information');
    if (extension && typeof extension.adjust === 'function') {
      const answers = cleanAnswers(request.answers);
      result.answers = answers;
      const ext = extension.adjust({ authority, menuIds: [...picked.effective], items: JSON.parse(JSON.stringify(picked.items)), answers, date: request.date ?? null }) || {};
      for (const id of ext.missing || []) result.missingInformation.push('answers.' + id);
      for (const r of ext.reasons || []) result.reasons.push({ code: 'salon_rule', ruleCode: String(r.code || 'rule'), message: String(r.message || '') });
      for (const a of ext.addItems || []) {
        if (!a || typeof a.name !== 'string' || !Number.isSafeInteger(a.priceYen) || a.priceYen < 0 || !Number.isSafeInteger(a.durationMinutes) || a.durationMinutes < 0) fail('invalid_extension', 'addItems');
        picked.items.push({ menuId: 'extra:' + String(a.id || a.name), name: a.name, variant: null, variantLabel: null, priceYen: a.priceYen, priceMaxYen: a.priceYen, durationMinutes: a.durationMinutes, extra: true });
      }
      if (result.reasons.length) return finish('rejected');
      if (result.missingInformation.length) return finish('needs_information');
    }
    const couponEffectiveIds = coupon ? normalizeMenuIds(coupon.menuIds) : null;
    result.pricing = priceOf(picked.items, snapshot.discountDisabled === true, coupon, couponEffectiveIds);
    let duration = durationOf(picked.effective, picked.items, coupon, couponEffectiveIds);
    if (request.durationOverrideMinutes !== undefined) {
      if (!store) fail('unauthorized_store_operation');
      if (!Number.isSafeInteger(request.durationOverrideMinutes) || request.durationOverrideMinutes <= 0) fail('invalid_duration_override');
      duration = request.durationOverrideMinutes;
    }
    result.durationMinutes = duration;

    if (request.date === undefined || request.date === null) { result.missingInformation.push('date'); return finish('needs_information'); }
    if (!T.isDate(request.date)) { result.reasons.push({ code: 'invalid_date' }); return finish('rejected'); }
    const step = store ? booking.slotMinutes : booking.customerStartIntervalMinutes;
    if (request.time !== undefined && request.time !== null && (!T.isTime(request.time) || T.toMinutes(request.time) % booking.slotMinutes !== 0)) {
      result.reasons.push({ code: 'invalid_start_time' }); return finish('rejected');
    }

    const day = dayHours(config, request.date, snapshot.specialDays || {});
    const origin = T.dayNumber(request.date) * 1440;
    const occupied = (snapshot.occupancy || []).filter(r => r.id !== request.excludeReservationId).map(r => {
      if (!T.isDate(r.startDate) || !T.isTime(r.startTime) || !T.isDate(r.endDate) || !T.isTime(r.endTime)) fail('invalid_occupancy', r.id);
      return { id: r.id, start: T.absolute(r.startDate, r.startTime), end: T.absolute(r.endDate, r.endTime) };
    }).filter(r => r.end > r.start);
    const nowAbs = T.absolute(snapshot.now.date, snapshot.now.time);
    const lead = booking.sameDay.leadMinutes;
    const sameDayClosed = !store && !booking.sameDay.enabled && request.date === snapshot.now.date;
    const tooFar = !store && T.dayNumber(request.date) - T.dayNumber(snapshot.now.date) > booking.maxDaysAhead;
    const couponDateBlocked = isCouponUnavailableOnDate(coupon, request.date);
    const fits = m => {
      const s = origin + m, e = s + duration;
      return peakOverlap(occupied, s, e).peak < booking.capacity;
    };
    // Within hours: start at or after open, at or before lastStart (最終受付) if set, and end by close.
    const inHours = m => !day.closed && m >= T.toMinutes(day.open) && m + duration <= T.toMinutes(day.close) && (!day.lastStart || m <= T.toMinutes(day.lastStart));
    const customerOk = m => !day.closed && !sameDayClosed && !tooFar && !couponDateBlocked && inHours(m) &&
      origin + m > nowAbs + (store ? 0 : lead) && fits(m);

    let starts = [];
    if (!day.closed) {
      const open = T.toMinutes(day.open), close = T.toMinutes(day.close);
      for (let m = Math.ceil(open / step) * step; m + duration <= close; m += step) starts.push(m);
      if (!store && booking.gapFill) {
        // The end of an existing booking that is off the customer grid is also offered, so short gaps get filled.
        const ends = occupied.map(r => r.end - origin).filter(m => m > 0 && m < 1440 && m % step !== 0);
        starts = [...new Set([...starts, ...ends])].sort((a, b) => a - b);
      }
    }
    const available = starts.filter(customerOk).map(T.toTime);
    result.scheduling = { date: request.date, closed: day.closed, closedReason: day.reason, open: day.open, close: day.close, lastStart: day.lastStart || null,
      slotMinutes: booking.slotMinutes, startIntervalMinutes: step, availableStartTimes: available, start: null, end: null };

    if (request.time === undefined || request.time === null) {
      if (!store && (day.closed || sameDayClosed || tooFar || couponDateBlocked)) {
        if (day.closed) result.reasons.push({ code: 'closed' });
        else if (sameDayClosed) result.reasons.push({ code: 'same_day_closed' });
        else if (tooFar) result.reasons.push({ code: 'too_far_ahead' });
        if (couponDateBlocked) result.reasons.push({ code: 'coupon_not_available', couponId: coupon.id });
        return finish('unavailable');
      }
      return finish('ready_for_time_selection');
    }

    const m = T.toMinutes(request.time), start = origin + m, end = start + duration;
    result.scheduling.start = { date: request.date, time: request.time };
    result.scheduling.end = { date: T.addDays(request.date, Math.floor((m + duration) / 1440)), time: T.toTime(m + duration) };

    if (!store) {
      if (!available.includes(request.time)) {
        const code = day.closed ? 'closed' : sameDayClosed ? 'same_day_closed' : tooFar ? 'too_far_ahead' :
          couponDateBlocked ? 'coupon_not_available' :
          start <= nowAbs ? 'past_start' : start <= nowAbs + lead ? 'within_lead_time' :
          m % step !== 0 && !starts.includes(m) ? 'invalid_start_time' :
          !inHours(m) ? 'outside_hours' : 'conflict';
        result.reasons.push(code === 'coupon_not_available' ? { code, couponId: coupon.id } : { code });
        return finish('rejected');
      }
      return finish('allowed');
    }

    // Store: anything goes, but every problem is a warning the staff must confirm (force).
    const w = result.warnings;
    if (unknownCoupon || couponDateBlocked) w.push({ code: 'coupon_not_available', couponId: request.couponId });
    if (day.closed) w.push({ code: 'closed' });
    if (start <= nowAbs) w.push({ code: 'past_start' });
    if (!day.closed && !inHours(m)) w.push({ code: 'outside_hours' });
    const { peak, hits } = peakOverlap(occupied, start, end);
    if (peak >= booking.capacity) w.push({ code: 'conflict', reservationIds: hits.map(h => h.id) });
    if (!w.length) return finish('allowed');
    return finish(request.force === true ? 'allowed_with_warnings' : 'needs_store_confirmation');
  }

  // Seven (or n) days of availability for a calendar view.
  function evaluateDays(request, snapshot, days = 7, authority = 'customer') {
    if (!T.isDate(request.startDate) || !Number.isSafeInteger(days) || days < 1 || days > 31) fail('invalid_range');
    const out = {};
    for (let i = 0; i < days; i++) {
      const date = T.addDays(request.startDate, i);
      out[date] = evaluate({ menuIds: request.menuIds, variants: request.variants, couponId: request.couponId, answers: request.answers, date }, snapshot, authority);
    }
    return out;
  }

  function listMenus({ includeOffline = false, includeHidden = false } = {}) {
    return [...menus.values()]
      .filter(m => (includeHidden || !m.hidden) && (includeOffline || m.online))
      .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1))
      .map(m => JSON.parse(JSON.stringify(m)));
  }

  function listCoupons({ includeOffline = false, includeHidden = false } = {}) {
    return [...coupons.values()]
      .filter(c => (includeOffline || c.online) && (includeHidden || !c.menuIds.some(mid => menus.get(mid)?.hidden)))
      .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1))
      .map(c => JSON.parse(JSON.stringify(c)));
  }

  // Questions for the picked menus (all questions when menuIds is not given).
  function listQuestions(menuIds = null) {
    const picked = Array.isArray(menuIds) ? new Set(menuIds) : null;
    return questions.filter(q => !picked || !q.menuIds || q.menuIds.some(id => picked.has(id))).map(q => JSON.parse(JSON.stringify(q)));
  }

  return Object.freeze({ evaluate, evaluateDays, listMenus, listCoupons, listQuestions });
}

module.exports = { createEvaluator, peakOverlap, cleanAnswers };
