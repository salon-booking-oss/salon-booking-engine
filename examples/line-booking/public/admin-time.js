'use strict';
// Shared time-picker and duration-override helpers used by public/admin.html and Node tests.
// Pure functions only: no DOM, no dependencies.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AdminTime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const pad2 = n => String(n).padStart(2, '0');

  function normalizeStep(slotMinutes) {
    const n = Number(slotMinutes);
    return Number.isSafeInteger(n) && n >= 1 && n <= 60 ? n : 10;
  }

  function maxSelectableMinutes(slotMinutes = 10) {
    const step = normalizeStep(slotMinutes);
    return Math.floor(1439 / step) * step;
  }

  function splitTime(hhmm) {
    if (typeof hhmm !== 'string') return null;
    const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    if (hour === 24 && minute === 0) return { hour: 24, minute: 0 };
    if (!Number.isSafeInteger(hour) || hour < 0 || hour > 23) return null;
    if (!Number.isSafeInteger(minute) || minute < 0 || minute > 59) return null;
    return { hour, minute };
  }

  function joinTime(hour, minute) {
    const h = Number(hour);
    const m = Number(minute);
    if (!Number.isSafeInteger(h) || h < 0 || h > 23) return null;
    if (!Number.isSafeInteger(m) || m < 0 || m > 59) return null;
    return `${pad2(h)}:${pad2(m)}`;
  }

  function toMinutes(hhmm) {
    const p = splitTime(hhmm);
    return p ? p.hour * 60 + p.minute : null;
  }

  function toTime(minutes) {
    const m = Number(minutes);
    if (!Number.isSafeInteger(m) || m < 0 || m >= 1440) return null;
    return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
  }

  function clampToSelectable(minutes, slotMinutes = 10) {
    const maxM = maxSelectableMinutes(slotMinutes);
    const clamped = Math.max(0, Math.min(maxM, Math.round(Number(minutes) || 0)));
    return toTime(clamped);
  }

  function minuteOptions(slotMinutes = 10, extraMinute = null) {
    const step = normalizeStep(slotMinutes);
    const set = new Set();
    for (let m = 0; m < 60; m += step) set.add(m);
    if (Number.isSafeInteger(extraMinute) && extraMinute >= 0 && extraMinute <= 59) {
      set.add(extraMinute);
    }
    return [...set].sort((a, b) => a - b);
  }

  function hourOptions({ calendarStart = '06:00', calendarEnd = '24:00', slotMinutes = 10, extraHour = null } = {}) {
    const maxM = maxSelectableMinutes(slotMinutes);
    const maxHour = Math.floor(maxM / 60);
    const startMin = toMinutes(calendarStart);
    const endMin = toMinutes(calendarEnd);
    const startHour = startMin !== null ? Math.max(0, Math.min(maxHour, Math.floor(startMin / 60))) : 6;
    const rawEndHour = endMin !== null
      ? (endMin >= 1440 ? maxHour : Math.floor(endMin / 60))
      : maxHour;
    const endHour = Math.max(startHour, Math.min(maxHour, rawEndHour));

    const set = new Set();
    for (let h = startHour; h <= endHour; h++) set.add(h);
    if (Number.isSafeInteger(extraHour) && extraHour >= 0 && extraHour <= 23) {
      set.add(extraHour);
    }
    return [...set].sort((a, b) => a - b);
  }

  function estimateMenuDuration(menus, menuIds, variants = null) {
    if (!Array.isArray(menuIds) || !menuIds.length) return null;
    const byId = new Map((menus || []).map(m => [m.id, m]));
    const v = variants || {};
    let total = 0;
    for (const id of menuIds) {
      const m = byId.get(id);
      if (!m) return null;
      if (m.variants) {
        const key = v[id];
        const picked = key ? m.variants[key] : null;
        if (!picked || !Number.isSafeInteger(picked.durationMinutes) || picked.durationMinutes <= 0) return null;
        total += picked.durationMinutes;
      } else if (Number.isSafeInteger(m.durationMinutes) && m.durationMinutes > 0) {
        total += m.durationMinutes;
      } else {
        return null;
      }
    }
    return total > 0 ? total : null;
  }

  function computeEndTime(startTime, durationMinutes, slotMinutes = 10) {
    const startMin = toMinutes(startTime);
    if (startMin === null) return null;
    const dur = Number(durationMinutes);
    if (!Number.isFinite(dur) || dur <= 0) return null;
    return clampToSelectable(startMin + dur, slotMinutes);
  }

  function shiftEndTime({ prevStart, prevEnd, nextStart, menuDuration = null, manualEnd = false, slotMinutes = 10 }) {
    const nextStartMin = toMinutes(nextStart);
    if (nextStartMin === null) return prevEnd;
    if (!manualEnd && Number.isSafeInteger(menuDuration) && menuDuration > 0) {
      return computeEndTime(nextStart, menuDuration, slotMinutes);
    }
    const prevStartMin = toMinutes(prevStart);
    const prevEndMin = toMinutes(prevEnd);
    const prevSpan = (prevStartMin !== null && prevEndMin !== null && prevEndMin > prevStartMin)
      ? (prevEndMin - prevStartMin)
      : (Number.isSafeInteger(menuDuration) && menuDuration > 0 ? menuDuration : 60);
    return computeEndTime(nextStart, prevSpan, slotMinutes);
  }

  function computeDurationOverride({ startTime, endTime, menuDurationMinutes }) {
    const startMin = toMinutes(startTime);
    const endMin = toMinutes(endTime);
    if (startMin === null || endMin === null || startMin >= 1440 || endMin >= 1440) {
      return { ok: false, error: '時刻を確認してください。' };
    }
    if (endMin <= startMin) {
      return { ok: false, error: '終了時刻は開始時刻より後にしてください。' };
    }
    const chosen = endMin - startMin;
    if (Number.isSafeInteger(menuDurationMinutes) && menuDurationMinutes > 0 && chosen === menuDurationMinutes) {
      return { ok: true, durationMinutes: chosen, durationOverrideMinutes: undefined };
    }
    return { ok: true, durationMinutes: chosen, durationOverrideMinutes: chosen };
  }

  return {
    pad2,
    normalizeStep,
    maxSelectableMinutes,
    splitTime,
    joinTime,
    toMinutes,
    toTime,
    clampToSelectable,
    minuteOptions,
    hourOptions,
    estimateMenuDuration,
    computeEndTime,
    shiftEndTime,
    computeDurationOverride
  };
});
