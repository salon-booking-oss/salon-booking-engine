'use strict';
// Shared quick-add parser, menu formatting, category grouping, and reordering helpers
// used by public/admin.html and Node tests. Pure functions only: no DOM, no dependencies.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AdminMenu = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ORDER_ERROR = '『名前 時間 料金』の順で書いてください（例：カット 60分 4500円）';

  function normalizeSlot(slotMinutes) {
    const n = Number(slotMinutes);
    return Number.isSafeInteger(n) && n >= 1 && n <= 60 ? n : 10;
  }

  // Parses a 1-line quick-add string like:
  //   "カット 60分 4500円"
  //   "カラー　９０分　６，６００円"
  //   "パーマ 120 8800"
  //   "縮毛矯正 180分 15000円〜"
  //   "メンズ カット 45分 4000円"
  // Returns { ok: true, name, durationMinutes, priceYen, priceFrom } or { ok: false, code, error }.
  function parseQuickMenuInput(raw, { slotMinutes = 10 } = {}) {
    const step = normalizeSlot(slotMinutes);
    const trimmed = String(raw ?? '').replace(/[\u3000\s]+/g, ' ').trim();
    if (!trimmed) return { ok: false, code: 'empty', error: ORDER_ERROR };

    const tokens = trimmed.split(' ');
    if (tokens.length < 3) return { ok: false, code: 'invalid_format', error: ORDER_ERROR };

    const priceToken = tokens[tokens.length - 1].normalize('NFKC');
    const durToken = tokens[tokens.length - 2].normalize('NFKC');
    const name = tokens.slice(0, -2).join(' ').trim();

    if (!name) return { ok: false, code: 'invalid_format', error: ORDER_ERROR };
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      return { ok: false, code: 'invalid_name', error: 'メニュー名に使えない文字が含まれています' };
    }
    if ([...name].length > 40) {
      return { ok: false, code: 'invalid_name', error: 'メニュー名は40文字以内で書いてください' };
    }

    const durMatch = durToken.match(/^(\d+)(分)?$/);
    const priceMatch = priceToken.match(/^(\d{1,3}(?:,\d{3})+|\d+)(円)?([〜~])?$/);
    if (!durMatch || !priceMatch) {
      return { ok: false, code: 'invalid_format', error: ORDER_ERROR };
    }

    const durationMinutes = Number(durMatch[1]);
    const hasMinUnit = Boolean(durMatch[2]);
    const priceYen = Number(priceMatch[1].replace(/,/g, ''));
    const priceFrom = Boolean(priceMatch[3]);

    if (!Number.isSafeInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 600) {
      if (!hasMinUnit && durationMinutes > 600) {
        return { ok: false, code: 'invalid_format', error: ORDER_ERROR };
      }
      return { ok: false, code: 'invalid_duration', error: '所要時間は1〜600分で書いてください' };
    }
    if (durationMinutes % step !== 0) {
      return { ok: false, code: 'invalid_slot_multiple', error: `${step}分単位で書いてください` };
    }
    if (!Number.isSafeInteger(priceYen) || priceYen < 0 || priceYen > 1000000) {
      return { ok: false, code: 'invalid_price', error: '料金は0〜1,000,000円の整数で書いてください' };
    }

    return { ok: true, name, durationMinutes, priceYen, priceFrom };
  }

  function formatMenuPrice(m) {
    if (!m) return '';
    if (m.variants) {
      const vs = Object.values(m.variants);
      if (!vs.length) return '';
      const lo = Math.min(...vs.map(v => v.priceYen));
      const hi = Math.max(...vs.map(v => v.priceMaxYen ?? v.priceYen));
      return lo === hi
        ? `${lo.toLocaleString('ja-JP')}円`
        : `${lo.toLocaleString('ja-JP')}〜${hi.toLocaleString('ja-JP')}円`;
    }
    const max = m.priceMaxYen ?? m.priceYen;
    if (max > m.priceYen) {
      return `${m.priceYen.toLocaleString('ja-JP')}〜${max.toLocaleString('ja-JP')}円`;
    }
    return m.priceFrom
      ? `${m.priceYen.toLocaleString('ja-JP')}円〜`
      : `${m.priceYen.toLocaleString('ja-JP')}円`;
  }

  function formatMenuDuration(m) {
    if (!m) return '';
    if (m.variants) {
      const ds = Object.values(m.variants).map(v => v.durationMinutes);
      if (!ds.length) return '';
      const lo = Math.min(...ds);
      const hi = Math.max(...ds);
      return lo === hi ? `${lo}分` : `${lo}〜${hi}分`;
    }
    return `${m.durationMinutes}分`;
  }

  function sortByOrder(list) {
    return [...(list || [])].sort((a, b) => {
      const ao = Number.isSafeInteger(a.sortOrder) ? a.sortOrder : Number.MAX_SAFE_INTEGER;
      const bo = Number.isSafeInteger(b.sortOrder) ? b.sortOrder : Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
      return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
    });
  }

  // Splits menus into visible category groups (in first-appearance sortOrder) and hidden list.
  function groupVisibleMenus(menus) {
    const sorted = sortByOrder(menus);
    const visible = sorted.filter(m => !m.hidden);
    const hidden = sorted.filter(m => !!m.hidden);
    const cats = [];
    const map = new Map();
    for (const m of visible) {
      const cat = m.category || '';
      if (!map.has(cat)) {
        const g = { category: cat, items: [] };
        map.set(cat, g);
        cats.push(g);
      }
      map.get(cat).items.push(m);
    }
    return { groups: cats, hidden };
  }

  function flattenAndNumber(groups, hidden) {
    const out = [];
    let order = 1;
    for (const g of groups) {
      for (const m of g.items) {
        out.push({ ...m, sortOrder: order++ });
      }
    }
    for (const m of hidden) {
      out.push({ ...m, sortOrder: order++ });
    }
    return out;
  }

  function normalizeSortOrders(menus) {
    const { groups, hidden } = groupVisibleMenus(menus);
    return flattenAndNumber(groups, hidden);
  }

  // Moves one visible menu up (direction = -1) or down (direction = +1) within its own category.
  function moveMenuInCategory(menus, menuId, direction) {
    const dir = direction < 0 ? -1 : 1;
    const { groups, hidden } = groupVisibleMenus(menus);
    const nextGroups = groups.map(g => ({ category: g.category, items: [...g.items] }));
    let moved = false;
    for (const g of nextGroups) {
      const idx = g.items.findIndex(m => m.id === menuId);
      if (idx === -1) continue;
      const target = idx + dir;
      if (target < 0 || target >= g.items.length) return null;
      const tmp = g.items[idx];
      g.items[idx] = g.items[target];
      g.items[target] = tmp;
      moved = true;
      break;
    }
    if (!moved) return null;
    return flattenAndNumber(nextGroups, hidden);
  }

  // Moves an entire visible category up (direction = -1) or down (direction = +1).
  function moveCategory(menus, categoryName, direction) {
    const dir = direction < 0 ? -1 : 1;
    const cat = categoryName || '';
    const { groups, hidden } = groupVisibleMenus(menus);
    const nextGroups = groups.map(g => ({ category: g.category, items: [...g.items] }));
    const idx = nextGroups.findIndex(g => g.category === cat);
    if (idx === -1) return null;
    const target = idx + dir;
    if (target < 0 || target >= nextGroups.length) return null;
    const tmp = nextGroups[idx];
    nextGroups[idx] = nextGroups[target];
    nextGroups[target] = tmp;
    return flattenAndNumber(nextGroups, hidden);
  }

  // Restores a hidden menu to visible at the end of its category (or as a new category at the end).
  function restoreHiddenMenu(menus, menuId) {
    const { groups, hidden } = groupVisibleMenus(menus);
    const hIdx = hidden.findIndex(m => m.id === menuId);
    if (hIdx === -1) return null;
    const restored = { ...hidden[hIdx], hidden: false };
    const nextHidden = hidden.filter((_, i) => i !== hIdx);
    const nextGroups = groups.map(g => ({ category: g.category, items: [...g.items] }));
    const cat = restored.category || '';
    const existingGroup = nextGroups.find(g => g.category === cat);
    if (existingGroup) existingGroup.items.push(restored);
    else nextGroups.push({ category: cat, items: [restored] });
    return flattenAndNumber(nextGroups, nextHidden);
  }

  // Generates a unique auto menu ID like "m_a1b2c3d4" (not colliding with existingIds).
  function generateMenuId(existingIds = [], randomFn = null) {
    const used = new Set(existingIds || []);
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const nextRand = () => {
      if (typeof randomFn === 'function') return String(randomFn());
      if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const buf = new Uint8Array(8);
        crypto.getRandomValues(buf);
        let out = '';
        for (let i = 0; i < 8; i++) out += chars[buf[i] % chars.length];
        return out;
      }
      let out = '';
      for (let i = 0; i < 8; i++) out += chars[Math.floor(Math.random() * chars.length)];
      return out;
    };
    for (let attempt = 0; attempt < 100; attempt++) {
      const candidate = 'm_' + nextRand().replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8).padEnd(8, '0');
      if (!used.has(candidate)) return candidate;
    }
    return 'm_' + Date.now().toString(36).slice(-8);
  }

  return {
    ORDER_ERROR,
    parseQuickMenuInput,
    formatMenuPrice,
    formatMenuDuration,
    sortByOrder,
    groupVisibleMenus,
    normalizeSortOrders,
    moveMenuInCategory,
    moveCategory,
    restoreHiddenMenu,
    generateMenuId
  };
});
