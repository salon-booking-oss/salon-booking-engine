'use strict';
// Shared calendar scale, compact-event, and wide-layout navigation helpers used by
// public/admin.html and Node tests. Pure functions (plus a tiny tab-only sessionStorage helper).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AdminLayout = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const WIDE_BREAKPOINT_PX = 900;
  const DEFAULT_PX_PER_MIN = 1;
  const MIN_PX_PER_MIN = 0.6;
  const MAX_PX_PER_MIN = 1.5;
  const COMPACT_HEIGHT_THRESHOLD_PX = 30;
  const MIN_EVENT_HEIGHT_PX = 20;
  const RANGE_BUFFER_MIN = 30;
  const ACTIVE_SECTION_KEY = 'salon_admin_active_section_v1';

  const NAV_ITEMS = Object.freeze([
    Object.freeze({ id: 'calendar', label: 'カレンダー', requiresKarte: false }),
    Object.freeze({ id: 'karte', label: 'カルテ', requiresKarte: true }),
    Object.freeze({ id: 'retail', label: '物販', requiresRetail: true }),
    Object.freeze({ id: 'settings', label: '設定', requiresKarte: false }),
    Object.freeze({ id: 'account', label: 'ログイン中の端末', requiresKarte: false })
  ]);
  const VALID_SECTIONS = new Set(NAV_ITEMS.map(item => item.id));

  function toMinutes(hhmm) {
    if (typeof hhmm !== 'string') return null;
    const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h === 24 && min === 0) return 1440;
    if (!Number.isSafeInteger(h) || h < 0 || h > 23) return null;
    if (!Number.isSafeInteger(min) || min < 0 || min > 59) return null;
    return h * 60 + min;
  }

  function isWideWidth(widthPx) {
    const w = Number(widthPx);
    return Number.isFinite(w) && w >= WIDE_BREAKPOINT_PX;
  }

  function collectOpenBounds(days, open, close) {
    const list = [];
    if (Array.isArray(days)) {
      for (const info of days) list.push(info);
    } else if (days && typeof days === 'object') {
      for (const info of Object.values(days)) list.push(info);
    } else if (open && close) {
      list.push({ closed: false, open, close });
    }

    let earliestOpen = Infinity;
    let latestClose = -Infinity;
    for (const info of list) {
      if (!info || info.closed || !info.open || !info.close) continue;
      const o = toMinutes(info.open);
      const c = toMinutes(info.close);
      if (o === null || c === null || c <= o) continue;
      if (o < earliestOpen) earliestOpen = o;
      if (c > latestClose) latestClose = c;
    }
    if (!Number.isFinite(earliestOpen) || !Number.isFinite(latestClose)) return null;
    return { earliestOpen, latestClose };
  }

  function calcPxPerMin({
    containerHeight,
    days = null,
    open = null,
    close = null,
    calStart = '00:00',
    calEnd = '24:00',
    isWide = true
  } = {}) {
    if (!isWide) return DEFAULT_PX_PER_MIN;
    const h = Number(containerHeight);
    if (!Number.isFinite(h) || h <= 0) return DEFAULT_PX_PER_MIN;

    const bounds = collectOpenBounds(days, open, close);
    if (!bounds) return DEFAULT_PX_PER_MIN;

    const calStartMin = toMinutes(calStart);
    const calEndMin = toMinutes(calEnd);
    const minBound = calStartMin !== null ? calStartMin : 0;
    const maxBound = calEndMin !== null ? calEndMin : 1440;

    const startBound = Math.max(minBound, bounds.earliestOpen - RANGE_BUFFER_MIN);
    const endBound = Math.min(maxBound, bounds.latestClose + RANGE_BUFFER_MIN);
    const spanMin = endBound - startBound;
    if (spanMin <= 0) return DEFAULT_PX_PER_MIN;

    const raw = h / spanMin;
    return Math.max(MIN_PX_PER_MIN, Math.min(MAX_PX_PER_MIN, raw));
  }

  function yToMinutes({ y, startMin, endMin, pxPerMin = DEFAULT_PX_PER_MIN, step = 10 }) {
    const safeY = Math.max(0, Number(y) || 0);
    const scale = Number.isFinite(pxPerMin) && pxPerMin > 0 ? pxPerMin : DEFAULT_PX_PER_MIN;
    const safeStep = Number.isSafeInteger(step) && step >= 1 ? step : 10;
    // Snap on the clock (16:00, 16:30, ...) so the result matches the grid lines,
    // even when the calendar does not start on a multiple of the step.
    const rawMin = startMin + safeY / scale;
    let clickedMin = Math.floor(rawMin / safeStep + 1e-9) * safeStep;
    const firstSlot = Math.ceil(startMin / safeStep - 1e-9) * safeStep;
    clickedMin = Math.max(firstSlot, Math.min(endMin - safeStep, clickedMin));
    if (clickedMin >= 1440) clickedMin = 1440 - safeStep;
    return clickedMin;
  }

  // Tapping an empty slot opens the form at the start of the 30-minute row that was
  // tapped (the calendar draws a line every 30 minutes). If the shop's slot length
  // does not divide 30 (e.g. 20 or 45 minutes), fall back to the slot length.
  const TAP_STEP_MIN = 30;
  function tapStepMinutes(slotMinutes) {
    const slot = Number.isSafeInteger(slotMinutes) && slotMinutes >= 1 ? slotMinutes : 10;
    return TAP_STEP_MIN % slot === 0 ? TAP_STEP_MIN : slot;
  }

  function isCompactEvent(durationMinutes, pxPerMin = DEFAULT_PX_PER_MIN) {
    const dur = Math.max(0, Number(durationMinutes) || 0);
    const scale = Number.isFinite(pxPerMin) && pxPerMin > 0 ? pxPerMin : DEFAULT_PX_PER_MIN;
    return dur * scale < COMPACT_HEIGHT_THRESHOLD_PX;
  }

  function calcEventHeightPx(durationMinutes, pxPerMin = DEFAULT_PX_PER_MIN) {
    const dur = Math.max(0, Number(durationMinutes) || 0);
    const scale = Number.isFinite(pxPerMin) && pxPerMin > 0 ? pxPerMin : DEFAULT_PX_PER_MIN;
    return Math.max(MIN_EVENT_HEIGHT_PX, dur * scale - 2);
  }

  function minVisualDurationMinutes(pxPerMin = DEFAULT_PX_PER_MIN) {
    const scale = Number.isFinite(pxPerMin) && pxPerMin > 0 ? pxPerMin : DEFAULT_PX_PER_MIN;
    return Math.max(15, Math.ceil(MIN_EVENT_HEIGHT_PX / scale));
  }

  function visibleNavItems({ karteEnabled = false, retailEnabled = false } = {}) {
    return NAV_ITEMS.filter(item => (!item.requiresKarte || !!karteEnabled) && (!item.requiresRetail || !!retailEnabled));
  }

  function resolveActiveSection(section, { karteEnabled = false, retailEnabled = false, isWide = true } = {}) {
    if (!VALID_SECTIONS.has(section)) return 'calendar';
    if (section === 'karte' && !karteEnabled) return 'calendar';
    if (section === 'retail' && !retailEnabled) return 'calendar';
    if (section === 'settings' && !isWide) return 'calendar';
    return section;
  }

  function defaultSessionStorage() {
    try {
      return typeof globalThis !== 'undefined' && globalThis.sessionStorage ? globalThis.sessionStorage : null;
    } catch (_) {
      return null;
    }
  }

  function saveActiveSection(section, storage = defaultSessionStorage()) {
    if (!storage || !VALID_SECTIONS.has(section)) return false;
    try {
      storage.setItem(ACTIVE_SECTION_KEY, section);
      return true;
    } catch (_) {
      return false;
    }
  }

  function loadActiveSection(storage = defaultSessionStorage()) {
    if (!storage) return 'calendar';
    try {
      const raw = storage.getItem(ACTIVE_SECTION_KEY);
      return VALID_SECTIONS.has(raw) ? raw : 'calendar';
    } catch (_) {
      return 'calendar';
    }
  }

  function clearActiveSection(storage = defaultSessionStorage()) {
    if (!storage) return false;
    try {
      storage.removeItem(ACTIVE_SECTION_KEY);
      return true;
    } catch (_) {
      return false;
    }
  }

  return {
    WIDE_BREAKPOINT_PX,
    DEFAULT_PX_PER_MIN,
    MIN_PX_PER_MIN,
    MAX_PX_PER_MIN,
    COMPACT_HEIGHT_THRESHOLD_PX,
    MIN_EVENT_HEIGHT_PX,
    RANGE_BUFFER_MIN,
    ACTIVE_SECTION_KEY,
    NAV_ITEMS,
    toMinutes,
    isWideWidth,
    calcPxPerMin,
    yToMinutes,
    tapStepMinutes,
    isCompactEvent,
    calcEventHeightPx,
    minVisualDurationMinutes,
    visibleNavItems,
    resolveActiveSection,
    saveActiveSection,
    loadActiveSection,
    clearActiveSection
  };
});
