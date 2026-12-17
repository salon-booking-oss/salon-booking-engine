'use strict';
// Booking page: 1 メニュー → 2 日時（週の空き状況） → 3 お客様情報 → 4 確認.
// The week view is a table: one row per start time, one column per day, ◎ = bookable, black = not bookable.

const CUSTOMER_STORAGE_PREFIX = 'salon-booking:customer:';
const CUSTOMER_LIMITS = { name: 40, phone: 40, email: 254 };

function customerStorageKey(salonName) {
  return CUSTOMER_STORAGE_PREFIX + String(salonName || '');
}

function canUseStorage(storage) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function' || typeof storage.removeItem !== 'function') {
    return false;
  }
  const probe = 'salon-booking:__probe__';
  try {
    storage.setItem(probe, '1');
    storage.removeItem(probe);
    return true;
  } catch (_) {
    return false;
  }
}

function clearRememberedCustomer(storage, salonName) {
  if (!storage || typeof storage.removeItem !== 'function') return false;
  try {
    storage.removeItem(customerStorageKey(salonName));
    return true;
  } catch (_) {
    return false;
  }
}

function loadRememberedCustomer(storage, salonName, limits = CUSTOMER_LIMITS) {
  if (!storage || typeof storage.getItem !== 'function') return null;
  const key = customerStorageKey(salonName);
  const discard = () => { clearRememberedCustomer(storage, salonName); return null; };
  let raw;
  try { raw = storage.getItem(key); } catch (_) { return null; }
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return discard();
  let parsed;
  try { parsed = JSON.parse(raw); } catch (_) { return discard(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return discard();
  if (parsed.v !== 1) return discard();
  if (typeof parsed.name !== 'string' || typeof parsed.phone !== 'string' || typeof parsed.email !== 'string' || typeof parsed.savedAt !== 'string') {
    return discard();
  }
  if (parsed.name.length > limits.name || parsed.phone.length > limits.phone || parsed.email.length > limits.email) {
    return discard();
  }
  if (!parsed.name.trim() && !parsed.phone.trim() && !parsed.email.trim()) {
    return discard();
  }
  return { v: 1, name: parsed.name, phone: parsed.phone, email: parsed.email, savedAt: parsed.savedAt };
}

function saveRememberedCustomer(storage, salonName, data, now = () => new Date(), limits = CUSTOMER_LIMITS) {
  if (!storage || typeof storage.setItem !== 'function') return false;
  const src = data && typeof data === 'object' ? data : {};
  const name = typeof src.name === 'string' ? src.name.trim() : '';
  const phone = typeof src.phone === 'string' ? src.phone.trim() : '';
  const email = typeof src.email === 'string' ? src.email.trim() : '';
  if (name.length > limits.name || phone.length > limits.phone || email.length > limits.email) return false;
  try {
    storage.setItem(customerStorageKey(salonName), JSON.stringify({
      v: 1,
      name,
      phone,
      email,
      savedAt: now().toISOString()
    }));
    return true;
  } catch (_) {
    return false;
  }
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    CUSTOMER_STORAGE_PREFIX,
    CUSTOMER_LIMITS,
    customerStorageKey,
    canUseStorage,
    loadRememberedCustomer,
    saveRememberedCustomer,
    clearRememberedCustomer
  };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') (async function () {
  const $ = id => document.getElementById(id);
  const yen = n => n.toLocaleString('ja-JP') + '円';
  const range = (a, b) => a === b ? yen(a) : `${yen(a)}〜${yen(b)}`;
  const pad = n => String(n).padStart(2, '0');
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const addDays = (s, n) => { const d = new Date(s + 'T00:00:00'); d.setDate(d.getDate() + n); return iso(d); };
  const WD = ['日', '月', '火', '水', '木', '金', '土'];
  const wdOf = s => new Date(s + 'T00:00:00').getDay();
  const label = s => { const d = new Date(s + 'T00:00:00'); return `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})`; };
  const longLabel = s => { const d = new Date(s + 'T00:00:00'); return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日(${WD[d.getDay()]})`; };
  const toMin = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const toTime = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const newRequestId = () => 'web-' + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

  const salon = window.SALON || {};
  // When opened via a LIFF sub-path URL (e.g. https://liff.line.me/<ID>/mypage.html), LINE opens the endpoint
  // (/booking.html?liff.state=%2Fmypage.html) first and redirects inside liff.init(). Avoid drawing the booking UI
  // while handing off to liff.init().
  const hasLiffState = (() => {
    try {
      const search = (window.location && typeof window.location.search === 'string')
        ? window.location.search
        : (typeof location !== 'undefined' && location && typeof location.search === 'string' ? location.search : '');
      return new URLSearchParams(search).has('liff.state');
    } catch (_) { return false; }
  })();
  if (salon.liffId && hasLiffState) {
    const form = $('bookingForm');
    if (form) form.hidden = true;
    const head = typeof document.querySelector === 'function' ? document.querySelector('.bk-head') : null;
    if (head) head.hidden = true;
    try {
      await new Promise((ok, ng) => { const s = document.createElement('script'); s.src = 'https://static.line-scdn.net/liff/edge/2/sdk.js'; s.onload = ok; s.onerror = ng; document.head.append(s); });
      await liff.init({ liffId: salon.liffId });
    } catch (e) { console.error(e); }
    return;
  }
  // "Today" is the salon's date (e.g. Asia/Tokyo), not the phone's.
  const today = (() => { try { return new Intl.DateTimeFormat('en-CA', { timeZone: salon.timeZone || 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); } catch (_) { return iso(new Date()); } })();
  const mondayOf = s => addDays(s, -((wdOf(s) + 6) % 7));
  const thisMonday = mondayOf(today);
  const state = { menus: [], coupons: [], questions: [], answers: {}, couponId: null, selected: [], variants: {}, quote: null, step: 'menu', weekStart: thisMonday, week: null, weekKey: '', slot: null,
    requestId: newRequestId(), lineIdToken: null, lineFriend: null, lineLinked: null, editingLineCustomer: false, submitting: false };
  if (salon.themeColor) document.documentElement.style.setProperty('--accent', salon.themeColor);
  if (salon.name) { $('salon').textContent = salon.name; document.title = salon.name + ' ご予約'; }
  if (salon.homepage) $('home-link').hidden = false;

  // キャンセルについて: built from booking.customerCancelMinutesBefore.
  const cm = Number(salon.cancelMinutesBefore) || 0;
  const deadline = salon.cancelMinutesBefore === 'previous_day' ? 'ご予約の前日まで' : !cm ? 'ご予約の開始時刻まで' : cm % 1440 === 0 ? `ご予約の${cm / 1440}日前の同じ時刻まで` : cm % 60 === 0 ? `ご予約の${cm / 60}時間前まで` : `ご予約の${cm}分前まで`;
  const contactTo = salon.lineUrl ? '公式LINE' : salon.phoneBooking && salon.phone ? `お店（${salon.phone}）` : 'お店';
  $('cancelPolicyText').textContent = `キャンセルは、予約完了画面に表示されるキャンセル用リンクから${deadline}ご自身で行えます。それを過ぎた場合や、日時・メニューの変更、遅れそうな場合は${contactTo}へご連絡ください。当日のキャンセルでも、必ずご連絡をお願いいたします。`;

  // ---- LINE (LIFF): only when opened with a LIFF id ----
  // Inside the LINE app (LINE予約 / リッチメニュー) the booking is tied to the customer's LINE: name filled in, LINE通知.
  // In an ordinary browser (WEB予約 on the entry page, a search result, a bookmark) it is a plain WEB booking: no LINE
  // login screen and no LINE通知, even if a LINE login is left over in that browser (the customer chose WEB, not LINE).
  if (salon.liffId) {
    try {
      // The LIFF SDK is loaded only when a LIFF id is configured.
      await new Promise((ok, ng) => { const s = document.createElement('script'); s.src = 'https://static.line-scdn.net/liff/edge/2/sdk.js'; s.onload = ok; s.onerror = ng; document.head.append(s); });
      await liff.init({ liffId: salon.liffId });
      if (liff.isInClient()) {
        if (!liff.isLoggedIn()) { liff.login(); return; }
        state.lineIdToken = liff.getIDToken();
        const me = await fetch('/api/line/me', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lineIdToken: state.lineIdToken })
        }).then(r => r.ok ? r.json() : null).catch(() => null);
        if (me && me.linked) {
          state.lineLinked = { name: me.name, phone: me.phone };
          state.editingLineCustomer = false;
          $('lineLinkedInfo').textContent = `お名前：${me.name} 様\n電話番号：${me.phone}`;
          $('lineLinkedBox').hidden = false;
          $('customerInputs').hidden = true;
          $('lineFirstTimeHint').hidden = true;
        } else {
          // First LINE booking: name and phone are saved with the LINE link, so later bookings skip them.
          $('lineFirstTimeHint').hidden = false;
          const profile = await liff.getProfile().catch(() => null);
          if (profile && !$('name').value) $('name').value = profile.displayName.slice(0, 40);
        }
        let friendFlag = null;
        if (typeof liff.getFriendship === 'function') {
          try {
            const fs = await liff.getFriendship();
            if (fs && typeof fs.friendFlag === 'boolean') friendFlag = fs.friendFlag;
          } catch (_) {
            friendFlag = null;
          }
        }
        state.lineFriend = friendFlag;
        if (friendFlag === true) {
          $('line-status').hidden = false;
          $('line-status').textContent = 'ご予約の内容はLINEにもお送りします。';
        } else if (friendFlag === false) {
          $('lineFriendMsg').textContent = 'LINEでお知らせを受け取るには、公式アカウントの友だち追加が必要です。';
          $('lineFriendBox').hidden = false;
          if (salon.lineUrl) {
            $('lineAddFriendBtn').hidden = false;
            $('lineAddFriendBtn').onclick = () => {
              if (typeof liff.openWindow === 'function') liff.openWindow({ url: salon.lineUrl, external: true });
            };
          }
        }
      }
    } catch (e) { console.error(e); }
  }
  // In LINE, friends get LINE notices: no email field unless the salon asks for it anyway (notify.customer.emailInLine).
  const needEmail = () => !!salon.askEmail && (!state.lineIdToken || state.lineFriend !== true || !!salon.emailInLine);
  const emailRequired = () => !!salon.askEmail && !state.lineIdToken;
  const updateEmailWarn = () => {
    const warn = $('emailNoNoticeWarn');
    if (state.lineIdToken && state.lineFriend === false && needEmail() && !$('email').value.trim()) {
      warn.textContent = 'メールも入れない場合、ご予約の確認やリマインドは届きません';
      warn.hidden = false;
    } else {
      warn.textContent = '';
      warn.hidden = true;
    }
  };
  if (needEmail()) {
    $('emailField').hidden = false;
    $('email').required = emailRequired();
    $('emailLabel').textContent = emailRequired() ? 'メールアドレス（必須）' : 'メールアドレス（任意）';
    if (state.lineIdToken && state.lineFriend === true) $('emailHint').textContent = 'ご予約のお知らせはLINEでお送りします。LINEが届かないときのために、よろしければご入力ください。';
    updateEmailWarn();
  }

  // ---- Optional localStorage remember-customer (device-local only, opt-in) ----
  const storage = (() => { try { return window.localStorage; } catch (_) { return null; } })();
  const storageOk = canUseStorage(storage);
  if (storageOk && !state.lineLinked) {
    $('rememberField').hidden = false;
    // Say only what is kept: no email field (LINE friends get LINE notices), no email in the sentence.
    if (!needEmail()) $('rememberLabel').textContent = '次回のために、お名前・電話番号をこの端末に記憶する';
    const remembered = loadRememberedCustomer(storage, salon.name);
    if (remembered) {
      if (remembered.name) $('name').value = remembered.name;
      if (remembered.phone) $('phone').value = remembered.phone;
      if (needEmail() && remembered.email) $('email').value = remembered.email;
      $('rememberCustomer').checked = true;
      $('clearRemembered').hidden = false;
      updateEmailWarn();
    } else {
      $('rememberCustomer').checked = false;
      $('clearRemembered').hidden = true;
    }
  } else {
    $('rememberField').hidden = true;
  }

  const api = async (url, opts) => {
    const res = await fetch(url, opts);
    const body = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 409) throw Object.assign(new Error(body.code || 'error'), { body });
    return body;
  };
  const menuById = id => state.menus.find(m => m.id === id);
  const couponById = id => state.coupons.find(c => c.id === id);
  const variantsParam = () => state.selected.filter(id => state.variants[id]).map(id => `${id}:${state.variants[id]}`).join(',');
  const missingVariant = () => state.selected.some(id => menuById(id)?.variants && !state.variants[id]);
  // The salon's own questions (server extension) that apply to the picked menus; a question without menuIds applies to any.
  const activeQuestions = () => state.selected.length ? state.questions.filter(q => !q.menuIds || q.menuIds.some(id => state.selected.includes(id))) : [];
  const answersParam = () => activeQuestions().filter(q => state.answers[q.id]).map(q => `${q.id}:${state.answers[q.id]}`).join(',');
  const answersBody = () => Object.fromEntries(activeQuestions().filter(q => state.answers[q.id]).map(q => [q.id, state.answers[q.id]]));
  const missingAnswer = () => activeQuestions().find(q => !state.answers[q.id]) || null;
  const selectionKey = () => state.selected.join(',') + '|' + variantsParam() + '|' + (state.couponId || '') + '|' + answersParam();
  const menuNames = () => state.selected.map(id => { const m = menuById(id); const v = m.variants && state.variants[id] ? m.variants[state.variants[id]] : null; return m.name + (v ? `（${v.label}）` : ''); });
  const quoteText = q => {
    if (!q || !q.pricing) return '';
    const t = q.pricing.total, d = q.pricing.discount, c = q.pricing.coupon;
    const hasFrom = t.minYen === t.maxYen && (q.pricing.items || []).some(i => i.priceFrom);
    const pricePart = hasFrom ? `${yen(t.minYen)}〜` : range(t.minYen, t.maxYen);
    const suffix = c
      ? `（${c.name} −${yen(c.amountYen)}）`
      : d && d.amountYen ? `（${d.label || 'セット割'} -${yen(d.amountYen)}）` : '';
    return `約${q.durationMinutes}分　${pricePart}${suffix}`;
  };
  const WD_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  function couponConditionText(c) {
    const parts = [];
    if (Array.isArray(c.weekdays) && c.weekdays.length) {
      const set = new Set(c.weekdays);
      const isWeekdays = set.size === 5 && ['mon', 'tue', 'wed', 'thu', 'fri'].every(w => set.has(w));
      const isWeekend = set.size === 2 && set.has('sat') && set.has('sun');
      if (isWeekdays) parts.push('平日限定');
      else if (isWeekend) parts.push('土日限定');
      else {
        const order = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
        const names = order.filter(w => set.has(w)).map(w => WD[WD_KEYS.indexOf(w)]);
        parts.push(names.join('・') + '限定');
      }
    }
    const md = s => `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`;
    if (c.validFrom && c.validUntil) parts.push(`${md(c.validFrom)}〜${md(c.validUntil)}`);
    else if (c.validUntil) parts.push(`〜${md(c.validUntil)}`);
    else if (c.validFrom) parts.push(`${md(c.validFrom)}〜`);
    return parts.join('・');
  }

  // ------------------------------------------------------------ 1. メニュー
  function priceText(m) {
    if (m.variants) {
      const vs = Object.values(m.variants);
      const lo = Math.min(...vs.map(v => v.priceYen)), hi = Math.max(...vs.map(v => v.priceMaxYen ?? v.priceYen));
      return range(lo, hi);
    }
    const max = m.priceMaxYen ?? m.priceYen;
    if (m.priceFrom && max === m.priceYen) return `${yen(m.priceYen)}〜`;
    return range(m.priceYen, max);
  }
  // Coupon card price: the regular total of its menus and the price after the coupon, e.g. "¥10,300 → ¥10,000".
  // A menu priced "〜" or by length keeps the "〜". Falls back to "300円引き" if a menu is not in the list.
  const yenMark = n => '¥' + n.toLocaleString('ja-JP');
  function couponPriceText(c) {
    let lo = 0, hi = 0, from = false;
    for (const id of c.menuIds) {
      const m = state.menus.find(x => x.id === id);
      if (!m) return c.priceYen !== null && c.priceYen !== undefined ? yen(c.priceYen) : `${yen(c.discountYen)}引き`;
      if (m.variants) {
        const vs = Object.values(m.variants);
        lo += Math.min(...vs.map(v => v.priceYen)); hi += Math.max(...vs.map(v => v.priceMaxYen ?? v.priceYen));
      } else {
        lo += m.priceYen; hi += m.priceMaxYen ?? m.priceYen;
        if (m.priceFrom) from = true;
      }
    }
    const after = c.priceYen !== null && c.priceYen !== undefined ? c.priceYen : Math.max(0, lo - c.discountYen);
    const mark = from || hi > lo ? '〜' : '';
    return `${yenMark(lo)}${mark} → ${yenMark(after)}${mark}`;
  }
  function durationText(m) {
    if (m.variants) { const ds = Object.values(m.variants).map(v => v.durationMinutes); const lo = Math.min(...ds), hi = Math.max(...ds); return lo === hi ? `約${lo}分` : `約${lo}〜${hi}分`; }
    return `約${m.durationMinutes}分`;
  }
  function renderMenus() {
    const box = $('menus'); box.textContent = '';
    if (state.coupons.length) {
      box.append(el('h3', 'category-title', 'クーポン'));
      for (const c of state.coupons) {
        const on = state.couponId === c.id;
        const b = el('button', 'menu-card coupon-card'); b.type = 'button'; b.setAttribute('aria-pressed', String(on));
        const priceMeta = couponPriceText(c);
        const durMeta = c.durationMinutes ? `　約${c.durationMinutes}分` : '';
        const cond = couponConditionText(c);
        b.append(el('span', 'card-name', c.name), el('span', 'card-meta', `${priceMeta}${durMeta}${cond ? '　' + cond : ''}`));
        if (c.description) b.append(el('span', 'card-note', c.description));
        b.onclick = () => {
          if (on) {
            state.couponId = null;
            state.selected = state.selected.filter(id => !c.menuIds.includes(id));
            for (const id of c.menuIds) delete state.variants[id];
          } else {
            if (state.couponId) {
              const prev = couponById(state.couponId);
              if (prev) {
                state.selected = state.selected.filter(id => !prev.menuIds.includes(id));
                for (const id of prev.menuIds) delete state.variants[id];
              }
            }
            state.couponId = c.id;
            for (const id of c.menuIds) {
              if (!state.selected.includes(id)) state.selected = [...state.selected, id];
            }
          }
          state.slot = null; renderMenus(); requote();
        };
        box.append(b);
      }
    }
    // Grouped by category, in the order each category first appears.
    const cats = [...new Set(state.menus.map(m => m.category || 'メニュー'))];
    const ordered = cats.flatMap(c => state.menus.filter(m => (m.category || 'メニュー') === c));
    let cat = null;
    for (const m of ordered) {
      const c = m.category || 'メニュー';
      if (c !== cat) { box.append(el('h3', 'category-title', c)); cat = c; }
      const on = state.selected.includes(m.id);
      const b = el('button', 'menu-card'); b.type = 'button'; b.setAttribute('aria-pressed', String(on));
      b.append(el('span', 'card-name', m.name), el('span', 'card-meta', `${priceText(m)}　${durationText(m)}`));
      if (m.description) b.append(el('span', 'card-note', m.description));
      b.onclick = () => {
        if (on && state.couponId) {
          const active = couponById(state.couponId);
          if (active && active.menuIds.includes(m.id)) state.couponId = null;
        }
        state.selected = on ? state.selected.filter(x => x !== m.id) : [...state.selected, m.id];
        if (on) delete state.variants[m.id];
        state.slot = null; renderMenus(); requote();
      };
      box.append(b);
      if (m.variants && on) {
        const wrap = el('div', 'conditions');
        const lb = el('label', null, `${m.name}：長さを選んでください`);
        const sel = document.createElement('select');
        sel.append(new Option('選んでください', ''));
        for (const [k, v] of Object.entries(m.variants)) sel.append(new Option(`${v.label}　${range(v.priceYen, v.priceMaxYen ?? v.priceYen)}　約${v.durationMinutes}分`, k));
        sel.value = state.variants[m.id] || '';
        sel.onchange = () => { if (sel.value) state.variants[m.id] = sel.value; else delete state.variants[m.id]; state.slot = null; requote(); };
        lb.append(sel); wrap.append(lb); box.append(wrap);
      }
      if (on) {
        // Questions tied to menus appear under the first picked menu they concern.
        const firstPicked = q => state.selected.find(id => q.menuIds.includes(id)) === m.id;
        const mine = activeQuestions().filter(q => q.menuIds && firstPicked(q));
        if (mine.length) box.append(questionBox(mine));
      }
    }
    // A question asked first has its own screen and is not asked again in the menu list.
    const globalQs = activeQuestions().filter(q => !q.menuIds && !q.askFirst);
    if (globalQs.length) box.prepend(questionBox(globalQs));
  }
  function questionBox(qs) {
    const wrap = el('div', 'conditions salon-questions');
    for (const q of qs) {
      const lb = el('label', null, q.label);
      const sel = document.createElement('select');
      sel.append(new Option('選んでください', ''));
      for (const o of q.options) sel.append(new Option(o.label, o.value));
      sel.value = state.answers[q.id] || '';
      sel.onchange = () => { if (sel.value) state.answers[q.id] = sel.value; else delete state.answers[q.id]; state.slot = null; requote(); };
      lb.append(sel); wrap.append(lb);
    }
    return wrap;
  }

  // The price and time of the selection come from the server (same rules as the booking itself, set discounts included).
  let quoteSeq = 0;
  async function requote() {
    const seq = ++quoteSeq;
    state.quote = null; renderMenuDock();
    if (!state.selected.length || missingVariant() || missingAnswer()) return;
    try {
      const q = new URLSearchParams({ menuIds: state.selected.join(','), variants: variantsParam(), answers: answersParam(), startDate: today, days: '1' });
      if (state.couponId) q.set('couponId', state.couponId);
      const data = await api('/api/availability?' + q);
      if (seq !== quoteSeq) return;
      state.quote = Object.values(data)[0];
    } catch (e) { if (seq === quoteSeq) state.quote = { error: true, message: e?.body?.message || '' }; }
    renderMenuDock();
  }
  function menuProblem() {
    if (!state.selected.length) return 'メニューを選択してください';
    if (missingVariant()) return '髪の長さを選んでください';
    const unanswered = missingAnswer();
    if (unanswered) return `「${unanswered.label}」を選んでください`;
    if (!state.quote) return '料金を確認しています…';
    if (state.quote.error) return state.quote.message || '料金を確認できませんでした。通信状況をご確認ください。';
    if (state.quote.state === 'rejected') {
      const rule = state.quote.reasons?.find(r => r.code === 'salon_rule' && r.message);
      if (rule) return rule.message;
      if (state.quote.reasons?.some(r => r.code === 'coupon_not_available')) return 'このクーポンは現在ご利用いただけません。別のメニューをお選びください。';
      if (state.quote.reasons?.some(r => r.code === 'menu_hidden' || r.code === 'menu_not_bookable_online' || r.code === 'unknown_menu')) return '選べないメニューです。';
      return 'この組み合わせは一緒に予約できません。メニューを選び直してください。';
    }
    return null;
  }
  function renderMenuDock() {
    const p = menuProblem(), box = $('menuDetails'); box.textContent = '';
    if (state.selected.length) {
      box.append(el('span', 'menu-selection-heading', '選択中のメニュー'));
      const chips = el('span', 'menu-selection-chips');
      const activeCoupon = state.couponId ? couponById(state.couponId) : null;
      if (activeCoupon) chips.append(el('span', 'menu-selection-chip coupon-chip', activeCoupon.name));
      for (const n of menuNames()) chips.append(el('span', 'menu-selection-chip', n));
      box.append(chips);
    }
    box.append(el('span', p ? 'dock-status' : 'dock-total', p || quoteText(state.quote)));
    $('toDate').disabled = !!p;
  }

  // ------------------------------------------------------------ 2. 日時
  // Week answers are kept for 60 seconds and the next week is fetched ahead, so ‹ › feel instant.
  // The tap on ◎ and the booking itself are never cached (see pickSlot).
  const weekCache = new Map();
  function fetchWeek(start) {
    const q = new URLSearchParams({ menuIds: state.selected.join(','), variants: variantsParam(), answers: answersParam(), startDate: start, days: '7' });
    if (state.couponId) q.set('couponId', state.couponId);
    const url = '/api/availability?' + q, hit = weekCache.get(url);
    if (hit && Date.now() - hit.at < 60000) return hit.promise;
    const promise = api(url);
    weekCache.set(url, { at: Date.now(), promise });
    promise.catch(() => weekCache.delete(url));
    return promise;
  }
  let weekSeq = 0;
  async function loadWeek() {
    const key = selectionKey() + '|' + state.weekStart, seq = ++weekSeq;
    $('weekLabel').textContent = `${label(state.weekStart)} 〜 ${label(addDays(state.weekStart, 6))}`;
    $('prevWeek').disabled = state.weekStart <= thisMonday;
    if (state.week && state.weekKey === key) return renderWeek();
    state.week = null; state.weekError = false; $('calendarLoading').hidden = false; $('weekStatus').textContent = ''; renderWeek();
    try {
      const data = await fetchWeek(state.weekStart);
      if (seq !== weekSeq) return;
      state.week = data; state.weekKey = key;
      fetchWeek(addDays(state.weekStart, 7)).catch(() => {});
    } catch (e) {
      if (seq !== weekSeq) return;
      state.weekError = true;
    }
    $('calendarLoading').hidden = true;
    renderWeek();
  }
  // ◎ tap: ask the server once more for that one day before taking the time.
  async function pickSlot(date, time) {
    state.slot = { date, time }; renderWeek();
    $('toCustomer').disabled = true; $('selectionStatus').textContent = '空きを確認しています…';
    try {
      const q = new URLSearchParams({ menuIds: state.selected.join(','), variants: variantsParam(), answers: answersParam(), startDate: date, days: '1' });
      if (state.couponId) q.set('couponId', state.couponId);
      const day = (await api('/api/availability?' + q))[date];
      if (!state.slot || state.slot.date !== date || state.slot.time !== time) return;
      if (day && day.availableStartTimes.includes(time)) { state.quote = { ...state.quote, ...day }; return renderDateDock(); }
      state.slot = null; weekCache.clear(); state.week = null;
      $('weekStatus').textContent = 'その時間はたった今埋まりました。別の時間を選んでください。';
      loadWeek();
    } catch (e) { state.slot = null; renderWeek(); $('selectionStatus').textContent = '確認できませんでした。通信状況をご確認のうえ、もう一度選んでください。'; }
  }

  function renderWeek() {
    const table = $('schedule'); table.textContent = '';
    const dates = Array.from({ length: 7 }, (_, i) => addDays(state.weekStart, i));
    const days = dates.map(d => ({ date: d, e: state.week ? state.week[d] : null }));
    const head = el('thead'), hr = el('tr'); hr.append(el('th', null, '時刻'));
    for (const { date } of days) {
      const w = wdOf(date), th = el('th', w === 6 ? 'saturday' : w === 0 ? 'sunday' : '');
      th.scope = 'col';
      if (date === today) { th.classList.add('today'); th.setAttribute('aria-label', label(date) + ' 今日'); }
      th.append(el('span', 'schedule-date', date.slice(5).replace('-', '/').replace(/^0/, '')), el('span', 'schedule-weekday', WD[w]));
      hr.append(th);
    }
    head.append(hr); table.append(head);

    // Rows: every 30 minutes (or the start interval when it is longer), from the earliest opening to the latest last start.
    const open = days.filter(d => d.e && !d.e.closed && d.e.open);
    const interval = open.length ? open[0].e.startIntervalMinutes || 30 : 30;
    const step = Math.max(30, interval);
    let lo = Infinity, hi = -Infinity;
    for (const { e } of open) {
      lo = Math.min(lo, toMin(e.open)); hi = Math.max(hi, toMin(e.close) - 1);
      for (const t of e.availableStartTimes) { lo = Math.min(lo, toMin(t)); hi = Math.max(hi, toMin(t)); }
    }
    const rows = [];
    if (lo <= hi) for (let m = Math.floor(lo / step) * step; m <= hi; m += step) rows.push(m);
    if (!rows.length) rows.push(null);

    const body = el('tbody');
    rows.forEach((m, ri) => {
      const tr = el('tr'), th = el('th', null, m === null ? '—' : toTime(m)); th.scope = 'row'; tr.append(th);
      for (const { date, e } of days) {
        if (e && e.closed) {
          if (ri === 0) {
            const word = e.closedReason === 'regular_holiday' ? '定休日' : '休業日';
            const td = el('td', 'unavailable closed-day' + (date === today ? ' today' : ''));
            // One character per line (vertical text without writing-mode, which some phones draw overlapped).
            const lab = el('span', 'closed-label');
            [...word].forEach((ch, i) => { if (i) lab.append(document.createElement('br')); lab.append(ch); });
            td.append(lab);
            td.rowSpan = rows.length; td.setAttribute('aria-label', `${label(date)} ${word}のため予約不可`); tr.append(td);
          }
          continue;
        }
        const td = el('td');
        if (date === today) td.classList.add('today');
        // One mark per row, like the original shop page: ◎ when the row's own time is free. When it is not but a
        // later start inside the row is (e.g. a gap left by another booking ends at 11:50), that one time is shown.
        // Every 10-minute start is never listed.
        const inRow = e && m !== null ? e.availableStartTimes.filter(t => toMin(t) >= m && toMin(t) < m + step).sort() : [];
        const t = inRow.length ? (inRow.find(x => toMin(x) === m) || inRow[0]) : null;
        if (t) {
          const b = el('button', toMin(t) === m ? '' : 'gap-start', toMin(t) === m ? '◎' : t); b.type = 'button';
          b.setAttribute('aria-label', `${label(date)} ${t} 予約可能`);
          b.setAttribute('aria-pressed', String(!!state.slot && state.slot.date === date && state.slot.time === t));
          b.onclick = () => pickSlot(date, t);
          td.append(b);
        } else {
          const past = date < today;
          td.classList.add(e || past ? 'unavailable' : 'unknown');
          td.textContent = e || past ? '' : state.weekError ? '再取得' : '…';
          td.setAttribute('aria-label', `${label(date)} ${m === null ? '' : toTime(m)} ${past ? '過去日のため予約不可' : e ? '予約不可' : state.weekError ? '取得失敗' : '読み込み中'}`);
        }
        tr.append(td);
      }
      body.append(tr);
    });
    table.append(body);
    requestAnimationFrame(fitWeekRows);

    if (state.week) {
      const any = days.some(d => d.e && d.e.availableStartTimes.length);
      if (!$('weekStatus').textContent.startsWith('その時間')) $('weekStatus').textContent = any ? '' : 'この7日間は予約できる時間がありません。';
      const hrs = open.map(d => `${d.e.open}〜${d.e.close}`);
      $('hoursHint').textContent = hrs.length ? `営業時間：${[...new Set(hrs)].join('／')}。終了時刻までに終わるご予約をお受けしています。` : '';
    }
    $('retryWeek').hidden = !state.weekError;
    if (state.weekError) $('weekStatus').textContent = '空き状況を読み込めませんでした。';
    renderDateDock();
  }
  // Phones: size the rows so the whole day fits above the fixed bottom bar (22–32px a row).
  function fitWeekRows() {
    const panel = $('datePanel'), table = $('schedule'), dock = panel.querySelector('.date-dock');
    const rows = table.tBodies[0] ? table.tBodies[0].rows.length : 0;
    if (panel.hidden || rows < 2 || !matchMedia('(max-width:767px)').matches) { panel.style.removeProperty('--row'); return; }
    const top = table.getBoundingClientRect().top, head = table.tHead ? table.tHead.getBoundingClientRect().height : 30;
    const room = dock.getBoundingClientRect().top - top - head - 6;
    panel.style.setProperty('--row', Math.max(22, Math.min(32, Math.floor(room / rows) - 1)) + 'px');
  }
  window.addEventListener('resize', () => fitWeekRows());
  function renderDateDock() {
    $('selectionStatus').textContent = state.slot ? `選択中：${longLabel(state.slot.date)} ${state.slot.time}〜` : '◎から開始時刻を選択（黒は予約不可）';
    $('toCustomer').disabled = !state.slot;
  }

  // ------------------------------------------------------------ 3. お客様情報 / 4. 確認
  const usingLineLink = () => !!(state.lineIdToken && state.lineLinked && !state.editingLineCustomer);
  // Same rule as the server (0 + 9–10 digits; hyphens, spaces and full-width digits are fine).
  const phoneOk = v => /^0\d{9,10}$/.test(String(v).normalize('NFKC').replace(/[-\s()]/g, ''));
  // What is still missing, in plain words, shown under the button so the customer knows why it can't be pressed.
  const customerMissing = () => {
    const out = [];
    if (!usingLineLink()) {
      if (!$('name').value.trim()) out.push('お名前を入力してください');
      const ph = $('phone').value.trim();
      if (!ph) out.push('電話番号を入力してください');
      else if (!phoneOk(ph)) out.push('電話番号は0から始まる10〜11桁で入力してください');
      if (emailRequired() && !$('email').value.trim()) out.push('メールアドレスを入力してください');
    }
    if (!$('cancelPolicy').checked) out.push('「キャンセルポリシーを確認しました」にチェックしてください');
    return out;
  };
  const customerReady = () => customerMissing().length === 0;
  // The reasons appear once the customer has started filling in the form (not as errors on arrival).
  let customerTouched = false;
  const refreshCustomerReady = () => {
    const missing = customerMissing();
    $('reviewBtn').disabled = missing.length > 0;
    const why = $('customerWhy');
    if (why) { why.textContent = customerTouched ? missing.join('\n') : ''; why.hidden = !customerTouched || missing.length === 0; }
  };
  const touchCustomer = () => { customerTouched = true; refreshCustomerReady(); };
  for (const id of ['name', 'phone', 'email', 'cancelPolicy']) $(id).addEventListener('input', () => { updateEmailWarn(); touchCustomer(); });
  $('cancelPolicy').addEventListener('change', touchCustomer);
  $('editLineCustomer').onclick = () => {
    state.editingLineCustomer = true;
    $('lineLinkedBox').hidden = true;
    $('customerInputs').hidden = false;
    if (state.lineLinked?.name && !$('name').value) $('name').value = state.lineLinked.name;
    refreshCustomerReady();
  };
  $('clearRemembered').onclick = () => {
    clearRememberedCustomer(storage, salon.name);
    $('name').value = '';
    $('phone').value = '';
    $('email').value = '';
    $('rememberCustomer').checked = false;
    $('clearRemembered').hidden = true;
    updateEmailWarn();
    refreshCustomerReady();
  };

  function reviewRows(box, extra = []) {
    box.textContent = '';
    const rows = [['メニュー', menuNames().join('、')]];
    const c = state.quote?.pricing?.coupon;
    if (c) rows.push(['クーポン', `${c.name}（−${c.amountYen.toLocaleString('ja-JP')}円）`]);
    const showName = usingLineLink() ? state.lineLinked.name : $('name').value.trim();
    const showPhone = usingLineLink() ? state.lineLinked.phone : $('phone').value.trim();
    rows.push(['日時', `${longLabel(state.slot.date)} ${state.slot.time}〜`],
      ['所要時間・料金（目安）', quoteText(state.quote)], ['お名前', showName], ['電話番号', showPhone]);
    if (needEmail() && $('email').value.trim()) rows.push(['メールアドレス', $('email').value.trim()]);
    if ($('note').value.trim()) rows.push(['ご要望', $('note').value.trim()]);
    for (const [k, v] of [...rows, ...extra]) { const d = el('div'); d.append(el('dt', null, k), el('dd', null, v)); box.append(d); }
  }

  // ------------------------------------------------------------ steps
  const STEPS = ['menu', 'date', 'customer', 'review'];
  function showStep(step, push = true) {
    if (step !== 'menu' && menuProblem()) step = 'menu';
    if ((step === 'customer' || step === 'review') && !state.slot) step = 'date';
    if (step === 'review' && !customerReady()) step = 'customer';
    state.step = step;
    $('bookingForm').dataset.step = step;
    for (const s of STEPS) {
      $(s + 'Panel').hidden = s !== step;
      $('step-' + s).setAttribute('aria-current', s === step ? 'step' : 'false');
    }
    $('menuSummary').hidden = step === 'menu';
    $('menuSummaryText').textContent = menuNames().join('、') + (step === 'date' ? '　' : '\n') + quoteText(state.quote);
    $('dateSummary').hidden = !(step === 'customer' || step === 'review');
    if (state.slot) $('dateSummaryText').textContent = `${label(state.slot.date)}　${state.slot.time}〜`;
    $('error').textContent = '';
    if (step === 'date') loadWeek();
    if (step === 'customer') refreshCustomerReady();
    if (step === 'review') reviewRows($('reviewDetails'));
    const focus = { menu: 'menuHeading', date: 'dateLabel', customer: 'customerHeading', review: 'reviewHeading' }[step];
    window.scrollTo(0, 0); $(focus).focus({ preventScroll: true });
    if (push) try { history.pushState({ step }, ''); } catch (_) {}
  }
  window.addEventListener('popstate', ev => { if (ev.state && ev.state.step && !state.submitting && $('completedPanel').hidden) showStep(ev.state.step, false); });
  try { history.replaceState({ step: 'menu' }, ''); } catch (_) {}

  $('toDate').onclick = () => showStep('date');
  $('editMenu').onclick = () => showStep('menu');
  $('editDate').onclick = () => showStep('date');
  $('toCustomer').onclick = () => showStep('customer');
  $('backDate').onclick = () => showStep('date');
  $('reviewBtn').onclick = () => showStep('review');
  $('backCustomer').onclick = () => showStep('customer');
  $('prevWeek').onclick = () => { const p = addDays(state.weekStart, -7); if (p < thisMonday) return; state.weekStart = p; state.slot = null; $('weekStatus').textContent = ''; loadWeek(); };
  $('nextWeek').onclick = () => { state.weekStart = addDays(state.weekStart, 7); state.slot = null; $('weekStatus').textContent = ''; loadWeek(); };
  $('retryWeek').onclick = () => { state.week = null; state.weekKey = ''; loadWeek(); };
  $('bookingForm').onsubmit = ev => ev.preventDefault();

  $('submitBtn').onclick = async () => {
    if (state.submitting) return;
    state.submitting = true; $('submitBtn').disabled = true; $('loadingMsg').hidden = false; $('error').textContent = '';
    try {
      const customer = usingLineLink() ? {} : { name: $('name').value.trim(), phone: $('phone').value.trim() };
      if (needEmail()) {
        const emailVal = $('email').value.trim();
        if (emailVal || emailRequired()) customer.email = emailVal;
      }
      const payload = {
        requestId: state.requestId, menuIds: state.selected, variants: state.variants, ...(Object.keys(answersBody()).length ? { answers: answersBody() } : {}), date: state.slot.date, time: state.slot.time,
        customer, note: $('note').value, lineIdToken: state.lineIdToken,
        ...(state.couponId ? { couponId: state.couponId } : {})
      };
      const out = await api('/api/reservations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (!out.ok) {
        state.requestId = newRequestId(); state.slot = null; state.week = null; weekCache.clear();
        if (out.reasons?.some(r => r.code === 'menu_hidden' || r.code === 'menu_not_bookable_online' || r.code === 'unknown_menu')) {
          showStep('menu');
          $('error').textContent = out.message || '選べないメニューです';
          return;
        }
        showStep('date');
        const codes = (out.reasons || []).map(r => r.code);
        const taken = !codes.length || codes.some(c => /overlap|conflict|unavailable|taken|slot/.test(c));
        $('error').textContent = taken
          ? 'その時間は先に埋まってしまいました。別の時間を選んでください。'
          : (out.message || 'その時間ではご予約できませんでした。別の時間を選んでください。');
        return;
      }
      if (storageOk && !usingLineLink()) {
        if ($('rememberCustomer').checked) {
          saveRememberedCustomer(storage, salon.name, {
            name: customer.name,
            phone: customer.phone,
            email: needEmail() ? (customer.email || '') : ''
          });
        } else {
          clearRememberedCustomer(storage, salon.name);
        }
      }
      rememberAnswers(true);
      const r = out.reservation;
      $('bookingForm').hidden = true;
      $('completedPanel').hidden = false;
      reviewRows($('completedDetails'), [['状態', r.status === 'pending' ? 'お店の確認後に確定します（確定したらお知らせします）' : '確定しました']]);
      $('completedText').textContent = r.status === 'pending' ? 'ご予約を受け付けました。お店の確認をお待ちください。' : 'ご来店をお待ちしております。';
      $('cancelLink').href = out.cancelUrl;
      window.scrollTo(0, 0); $('completedHeading').focus({ preventScroll: true });
    } catch (e) {
      const msg = {
        invalid_customer_name: 'お名前を確認してください（40文字まで）。',
        invalid_customer_phone: '電話番号は0から始まる10〜11桁で入力してください。',
        email_required: 'メールアドレスを入力してください。',
        invalid_customer_email: 'メールアドレスの形を確認してください。',
        daily_limit_reached: `本日のWEBでのご予約の受付上限に達しました。お手数ですが${salon.contact || 'お店にお問い合わせください'}。`
      }[e.message];
      $('error').textContent = msg || '予約できませんでした。時間をおいてもう一度お試しください。';
      // A retry after a network error reuses the same requestId, so it can never book twice.
    } finally { state.submitting = false; $('submitBtn').disabled = false; $('loadingMsg').hidden = true; }
  };

  // ---- Questions asked first (extension askFirst), remembered on this device ----
  const ANSWERS_KEY = 'salon-answers:' + salon.name;
  const loadAnswers = () => { if (!storageOk) return {}; try { const v = JSON.parse(storage.getItem(ANSWERS_KEY) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch (_) { return {}; } };
  const saveAnswers = v => { if (storageOk) try { storage.setItem(ANSWERS_KEY, JSON.stringify(v)); } catch (_) {} };
  function rememberAnswers(afterBooking) {
    const kept = loadAnswers();
    for (const q of state.questions.filter(x => x.askFirst)) {
      const v = state.answers[q.id]; if (!v) continue;
      const o = q.options.find(x => x.value === v);
      kept[q.id] = afterBooking && o && o.rememberAs ? o.rememberAs : v;
    }
    saveAnswers(kept);
  }
  // Shows the answers given first, each with 「変更する」 so a wrong pick (or a remembered one) can be changed.
  function renderFirstAnswers() {
    const bar = $('firstAnswers');
    if (!bar) return;
    bar.textContent = '';
    for (const q of state.questions.filter(x => x.askFirst && state.answers[x.id])) {
      const o = q.options.find(x => x.value === state.answers[q.id]);
      if (!o) continue;
      const row = el('p', 'first-answer');
      row.append(el('span', null, `${q.label}：${o.label}`));
      const b = el('button', 'first-answer-change', '変更する'); b.type = 'button';
      b.onclick = () => { delete state.answers[q.id]; if (!askFirstGate()) { renderMenus(); renderMenuDock(); } };
      row.append(b);
      bar.append(row);
    }
    bar.hidden = !bar.childNodes.length;
  }
  function askFirstGate() {
    const q = state.questions.find(x => x.askFirst && !state.answers[x.id]);
    const box = $('firstQuestion');
    if (!q) { box.hidden = true; $('menus').hidden = false; $('menuHeading').hidden = false; $('menuDock').hidden = false; renderFirstAnswers(); return false; }
    if ($('firstAnswers')) $('firstAnswers').hidden = true;
    box.textContent = ''; box.hidden = false; $('menus').hidden = true; $('menuHeading').hidden = true; $('menuDock').hidden = true;
    box.append(el('h2', 'first-question-label', q.label));
    for (const o of q.options) {
      const b = el('button', 'btn first-question-option', o.label); b.type = 'button';
      b.onclick = () => { state.answers[q.id] = o.value; rememberAnswers(false); if (!askFirstGate()) { renderMenus(); renderMenuDock(); } };
      box.append(b);
      if (o.note) box.append(el('p', 'hint first-question-note', o.note));
    }
    return true;
  }

  try {
    const res = await api('/api/menus');
    state.menus = res.menus || [];
    state.coupons = res.coupons || [];
    state.questions = res.questions || [];
  } catch (e) { $('menuLoading').textContent = 'メニューを読み込めませんでした。ページを開き直してください。'; return; }
  $('menuLoading').hidden = true;
  const remembered = loadAnswers();
  for (const q of state.questions.filter(x => x.askFirst)) {
    if (remembered[q.id] && q.options.some(o => o.value === remembered[q.id])) state.answers[q.id] = remembered[q.id];
    // A customer linked through LINE has booked before: take the salon's answer for them instead of asking.
    else if (state.lineLinked && q.linkedAnswer) state.answers[q.id] = q.linkedAnswer;
  }
  if (!askFirstGate()) { renderMenus(); renderMenuDock(); }
})();
