'use strict';
(async function () {
  const $ = id => document.getElementById(id);
  const yen = n => n.toLocaleString('ja-JP') + '円';
  const pad = n => String(n).padStart(2, '0');
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const addDays = (s, n) => { const d = new Date(s + 'T00:00:00'); d.setDate(d.getDate() + n); return iso(d); };
  const WD = ['日', '月', '火', '水', '木', '金', '土'];
  const label = s => { const d = new Date(s + 'T00:00:00'); return `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})`; };
  const newRequestId = () => 'web-' + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

  const state = { menus: [], selected: new Set(), variants: {}, start: iso(new Date()), slot: null, requestId: newRequestId(), lineIdToken: null };
  const salon = window.SALON || {};
  if (salon.themeColor) document.documentElement.style.setProperty('--accent', salon.themeColor);
  $('salon').textContent = (salon.name || '') + ' ご予約';

  // ---- LINE (LIFF): only when opened with a LIFF id ----
  if (salon.liffId) {
    try {
      // The LIFF SDK is loaded only when a LIFF id is configured.
      await new Promise((ok, ng) => { const s = document.createElement('script'); s.src = 'https://static.line-scdn.net/liff/edge/2/sdk.js'; s.onload = ok; s.onerror = ng; document.head.append(s); });
      await liff.init({ liffId: salon.liffId });
      if (!liff.isLoggedIn()) { liff.login(); return; }
      state.lineIdToken = liff.getIDToken();
      const profile = await liff.getProfile().catch(() => null);
      if (profile && !$('form').name.value) $('form').name.value = profile.displayName.slice(0, 40);
      $('line-status').hidden = false;
      $('line-status').textContent = '予約内容はLINEにもお送りします。';
    } catch (e) { console.error(e); }
  }

  const api = async (url, opts) => {
    const res = await fetch(url, opts);
    const body = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 409) throw Object.assign(new Error(body.code || 'error'), { body });
    return body;
  };

  function renderMenus() {
    const box = $('menus'); box.textContent = '';
    for (const m of state.menus) {
      const row = document.createElement('label'); row.className = 'menu';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = state.selected.has(m.id);
      cb.onchange = () => { cb.checked ? state.selected.add(m.id) : state.selected.delete(m.id); state.slot = null; refresh(); };
      const text = document.createElement('span');
      const price = m.variants ? '長さにより' : (m.priceYen === m.priceMaxYen ? yen(m.priceYen) : `${yen(m.priceYen)}〜`);
      text.textContent = `${m.name}　${price}`;
      row.append(cb, text);
      if (m.variants && state.selected.has(m.id)) {
        const sel = document.createElement('select');
        sel.append(new Option('選んでください', ''));
        for (const [k, v] of Object.entries(m.variants)) sel.append(new Option(`${v.label}　${yen(v.priceYen)}${v.priceMaxYen > v.priceYen ? '〜' : ''}`, k));
        sel.value = state.variants[m.id] || '';
        sel.onchange = () => { state.variants[m.id] = sel.value; state.slot = null; refresh(); };
        row.append(sel);
      }
      box.append(row);
    }
  }

  async function refresh() {
    renderMenus();
    $('range').textContent = `${label(state.start)} 〜 ${label(addDays(state.start, 6))}`;
    const days = $('days'); days.textContent = '';
    $('summary').textContent = '';
    updateChosen();
    if (!state.selected.size) { days.textContent = 'メニューを選ぶと空き時間が表示されます。'; return; }
    const variants = Object.entries(state.variants).filter(([, v]) => v).map(([k, v]) => `${k}:${v}`).join(',');
    const q = new URLSearchParams({ menuIds: [...state.selected].join(','), variants, startDate: state.start, days: '7' });
    const data = await api('/api/availability?' + q);
    const first = Object.values(data)[0];
    if (first.missingInformation.length) { days.textContent = 'メニューの長さなどを選んでください。'; return; }
    if (first.state === 'rejected') { days.textContent = 'この組み合わせは予約できません。'; return; }
    if (first.pricing) {
      const t = first.pricing.total, d = first.pricing.discount;
      $('summary').textContent = `所要 約${first.durationMinutes}分　${t.minYen === t.maxYen ? yen(t.minYen) : yen(t.minYen) + '〜' + yen(t.maxYen)}` + (d.amountYen ? `（${d.label || 'セット割'} -${yen(d.amountYen)}）` : '');
    }
    for (const [date, e] of Object.entries(data)) {
      const row = document.createElement('div'); row.className = 'day';
      const h = document.createElement('strong'); h.textContent = label(date); row.append(h);
      const times = document.createElement('div'); times.className = 'times';
      if (e.closed) times.textContent = '休業日';
      else if (!e.availableStartTimes.length) times.textContent = '空きなし';
      for (const t of e.availableStartTimes) {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = t;
        if (state.slot && state.slot.date === date && state.slot.time === t) b.className = 'on';
        b.onclick = () => { state.slot = { date, time: t }; refresh(); };
        times.append(b);
      }
      row.append(times); days.append(row);
    }
  }

  function updateChosen() {
    $('chosen').textContent = state.slot ? `${label(state.slot.date)} ${state.slot.time} 〜` : '日時を選んでください';
    $('submit').disabled = !state.slot;
  }

  $('prev').onclick = () => { const today = iso(new Date()); state.start = addDays(state.start, -7) < today ? today : addDays(state.start, -7); refresh(); };
  $('next').onclick = () => { state.start = addDays(state.start, 7); refresh(); };

  $('form').onsubmit = async ev => {
    ev.preventDefault();
    $('error').textContent = ''; $('submit').disabled = true;
    const f = ev.target;
    try {
      const out = await api('/api/reservations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        requestId: state.requestId, menuIds: [...state.selected], variants: state.variants, date: state.slot.date, time: state.slot.time,
        customer: { name: f.name.value, phone: f.phone.value }, note: f.note.value, lineIdToken: state.lineIdToken }) });
      if (!out.ok) { $('error').textContent = 'その時間は埋まってしまいました。別の時間を選んでください。'; state.requestId = newRequestId(); state.slot = null; return refresh(); }
      const r = out.reservation;
      $('done').hidden = false;
      $('done-text').textContent = `${label(r.start.date)} ${r.start.time}〜　${r.status === 'pending' ? '（お店の確認後に確定します）' : '確定しました。'}`;
      $('cancel-link').href = out.cancelUrl;
      f.hidden = true;
      $('done').scrollIntoView();
    } catch (e) {
      const msg = { invalid_customer_name: 'お名前を確認してください（40文字まで）。', invalid_customer_phone: '電話番号を確認してください。' }[e.message];
      $('error').textContent = msg || '予約できませんでした。時間をおいてもう一度お試しください。';
      // A retry after a network error reuses the same requestId, so it can never book twice.
    } finally { updateChosen(); }
  };

  state.menus = (await api('/api/menus')).menus;
  refresh();
})();
