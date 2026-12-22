'use strict';
// 物販 (features.retail) on the store screen: open/closed, orders and their states, products and photos.
// admin.html calls AdminRetail.load(container, { api, toast, authHeader }) each time the section is shown.
(function (root) {
  const STATE_BUTTONS = {
    ready: 'お渡し準備OK', handed: 'お渡し済みにする', new: '新規に戻す', cancelled: 'キャンセルする'
  };
  const READY_NOTICE = {
    sent: 'お客様にLINEで「ご用意できました」を送りました。',
    sending: 'LINEでお知らせしています…',
    not_friend: 'お客様が公式LINEを友だち追加していないため、LINEでお知らせできませんでした。',
    not_configured: 'LINEの送信設定がないため、お知らせしていません。',
    failed: 'LINEでのお知らせに失敗しました。'
  };
  const STATUS = [['on', '販売中'], ['soldout', '売り切れ'], ['off', '非公開']];
  const MAX_IMAGE_CHARS = 270000;
  const yen = n => Number(n).toLocaleString('ja-JP') + '円';

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function button(text, cls, onClick) {
    const b = el('button', cls, text);
    b.type = 'button';
    b.onclick = onClick;
    return b;
  }

  // Shrinks a photo in the browser to a JPEG data URL small enough to save (about 600 px on the long side).
  function shrinkPhoto(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        for (const [size, quality] of [[600, 0.82], [600, 0.68], [480, 0.62], [400, 0.5]]) {
          const scale = Math.min(1, size / Math.max(img.naturalWidth, img.naturalHeight));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
          canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const data = canvas.toDataURL('image/jpeg', quality);
          if (data.length <= MAX_IMAGE_CHARS) return resolve(data);
        }
        reject(new Error('写真が大きすぎます。別の写真でお試しください。'));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('この写真は読み込めませんでした（JPEG・PNGの写真を選んでください）。')); };
      img.src = url;
    });
  }

  function load(container, ctx) {
    const { api } = ctx;
    const toast = msg => (ctx.toast ? ctx.toast(msg) : null);
    const state = { catalog: null, orders: [], showClosed: false, draft: null, dirty: false };
    container.textContent = '';
    const openBox = el('div', 'retail-open');
    const ordersBox = el('div', 'retail-orders');
    const catalogBox = el('div', 'retail-catalog');
    const msg = el('p', 'note');
    container.append(openBox, el('h3', null, 'ご注文'), ordersBox, el('h3', null, '商品'), catalogBox, msg);

    const fail = e => { msg.textContent = e && e.message ? e.message : '読み込めませんでした。もう一度お試しください。'; };

    async function imageSrc(productId) {
      const headers = {};
      const auth = ctx.authHeader ? ctx.authHeader() : '';
      if (auth) headers.Authorization = auth;
      const res = await fetch(`/api/admin/retail/images/${encodeURIComponent(productId)}`, { credentials: 'same-origin', headers });
      if (!res.ok) return null;
      return URL.createObjectURL(await res.blob());
    }

    function renderOpen() {
      openBox.textContent = '';
      const c = state.catalog;
      const line = el('p', null, c.open ? '受付中：LINEの物販ページでお客様が注文できます。' : '休止中：お客様には「ご注文はお休みしています」と表示されます。');
      line.style.fontWeight = '700';
      const b = button(c.open ? '受付を休止する' : '受付を始める', c.open ? '' : 'btn-primary', async () => {
        b.disabled = true;
        try {
          const out = await api('/api/admin/retail/open', { open: !c.open });
          c.open = out.open;
          toast(c.open ? '物販の受付を始めました' : '物販の受付を休止しました');
          renderOpen();
        } catch (e) { fail(e); } finally { b.disabled = false; }
      });
      openBox.append(line, b);
      if (!c.open) openBox.append(el('p', 'note', '商品と写真を登録してから受付を始めてください。'));
      if (!c.linePushReady) openBox.append(el('p', 'note', 'LINEの送信設定がないため、「お渡し準備OK」にしてもお客様へのLINEは送られません。'));
    }

    function renderOrders() {
      ordersBox.textContent = '';
      const toggle = el('label', 'note');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = state.showClosed;
      cb.onchange = () => { state.showClosed = cb.checked; loadOrders(); };
      toggle.append(cb, ' お渡し済み・キャンセルも表示する');
      ordersBox.append(toggle);
      if (!state.orders.length) { ordersBox.append(el('p', 'note', state.showClosed ? 'ご注文はありません。' : '対応中のご注文はありません。')); return; }
      for (const o of state.orders) {
        const card = el('div', 'notif-item');
        const d = new Date(o.createdAt);
        card.append(el('div', 'notif-meta', `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}　${o.customerName} 様　【${o.stateLabel}】`));
        const body = el('div', 'notif-kind');
        body.style.whiteSpace = 'pre-line';
        body.textContent = `${o.items.map(i => `${i.name} × ${i.qty}（${yen(i.priceYen * i.qty)}）`).join('\n')}\n合計 ${yen(o.totalYen)}（税込）\n受け取り：${o.pickupLabel}　お支払い：${o.paymentLabel}\n電話：${o.customerPhone}　注文番号：${o.id}`;
        card.append(body);
        if (o.ownerNotice === 'failed') card.append(el('div', 'notif-err', 'このご注文のお知らせ（メール等）は送れませんでした。'));
        if (o.readyNotice && READY_NOTICE[o.readyNotice]) card.append(el('div', o.readyNotice === 'sent' ? 'notif-kind' : 'notif-warn', READY_NOTICE[o.readyNotice]));
        if (o.next.length) {
          const row = el('div', 'panel-actions');
          for (const next of o.next) {
            const b = button(STATE_BUTTONS[next] || next, next === 'cancelled' ? 'danger' : next === 'ready' ? 'btn-primary' : '', async () => {
              if (next === 'cancelled' && !b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'もう一度押すとキャンセル'; return; }
              row.querySelectorAll('button').forEach(x => { x.disabled = true; });
              try {
                const out = await api(`/api/admin/retail/orders/${encodeURIComponent(o.id)}/state`, { state: next, expectedRevision: o.revision });
                if (out.ok === false) {
                  msg.textContent = out.code === 'revision_conflict' ? '他の画面で変更されています。最新を読み込みました。' : '変更できませんでした。';
                } else if (out.readyNotice && READY_NOTICE[out.readyNotice]) toast(READY_NOTICE[out.readyNotice]);
                await loadOrders();
              } catch (e) { fail(e); row.querySelectorAll('button').forEach(x => { x.disabled = false; }); }
            });
            row.append(b);
          }
          card.append(row);
        }
        ordersBox.append(card);
      }
    }

    function renderCatalog() {
      catalogBox.textContent = '';
      const list = state.draft;
      catalogBox.append(el('p', 'note', '価格は税込です。在庫が無くなったら「売り切れ」、お客様に見せないときは「非公開」にしてください。写真は商品を保存してから登録できます。'));
      list.forEach((p, i) => {
        const row = el('div', 'notif-item');
        const name = el('input'); name.type = 'text'; name.maxLength = 60; name.value = p.name; name.placeholder = '商品名'; name.setAttribute('aria-label', '商品名'); name.style.cssText = 'flex:1 1 100%;max-width:32em';
        name.oninput = () => { p.name = name.value; markDirty(); };
        const price = el('input'); price.type = 'text'; price.inputMode = 'numeric'; price.value = p.priceYen ? String(p.priceYen) : ''; price.placeholder = '価格（円・税込）'; price.setAttribute('aria-label', '価格（円・税込）');
        price.oninput = () => { p.priceYen = Number(price.value.normalize('NFKC').replace(/[^\d]/g, '')) || 0; markDirty(); };
        const note = el('textarea'); note.rows = 2; note.maxLength = 200; note.value = p.note || ''; note.placeholder = '説明（容量・おすすめの髪質など）'; note.setAttribute('aria-label', '説明'); note.style.cssText = 'width:100%;max-width:40em';
        note.oninput = () => { p.note = note.value; markDirty(); };
        const status = el('select'); status.setAttribute('aria-label', '販売状態');
        for (const [v, label] of STATUS) { const op = el('option', null, label); op.value = v; op.selected = (p.status || 'on') === v; status.append(op); }
        status.onchange = () => { p.status = status.value; markDirty(); };
        const fields = el('div', 'review-link-row');
        fields.append(name, price, status);
        row.append(fields, note);
        const acts = el('div', 'panel-actions');
        acts.append(button('↑', '', () => { if (i > 0) { [list[i - 1], list[i]] = [list[i], list[i - 1]]; markDirty(); renderCatalog(); } }));
        acts.append(button('↓', '', () => { if (i < list.length - 1) { [list[i + 1], list[i]] = [list[i], list[i + 1]]; markDirty(); renderCatalog(); } }));
        acts.append(button('削除', 'danger', () => { list.splice(i, 1); markDirty(); renderCatalog(); }));
        row.append(acts);
        if (p.id && state.catalog.products.some(x => x.id === p.id)) row.append(photoBox(p));
        else row.append(el('p', 'note', '写真は「商品を保存」のあとに登録できます。'));
        catalogBox.append(row);
      });
      const bar = el('div', 'panel-actions');
      bar.append(button('商品を追加', '', () => { list.push({ name: '', priceYen: 0, note: '', status: 'on' }); markDirty(); renderCatalog(); }));
      const save = button('商品を保存', 'btn-primary', async () => {
        save.disabled = true;
        msg.textContent = '';
        try {
          const products = list.map(p => ({ ...(p.id ? { id: p.id } : {}), name: p.name, priceYen: p.priceYen, note: p.note || '', status: p.status || 'on' }));
          const out = await api('/api/admin/retail/catalog', { products, expectedRevision: state.catalog.revision });
          if (out.ok === false) { msg.textContent = '他の画面で商品が変更されています。最新を読み込みました。'; await loadCatalog(); return; }
          state.catalog.revision = out.revision;
          state.catalog.products = out.products;
          state.catalog.images = out.images || state.catalog.images;
          state.draft = out.products.map(p => ({ ...p }));
          state.dirty = false;
          toast('商品を保存しました');
          renderCatalog();
        } catch (e) {
          msg.textContent = { retail_product_name_required: '商品名を入れてください。', invalid_retail_price: '価格は1〜200,000円の数字で入れてください。' }[e.code] || e.message;
        } finally { save.disabled = false; }
      });
      bar.append(save);
      catalogBox.append(bar);
    }
    function markDirty() { state.dirty = true; }

    function photoBox(p) {
      const box = el('div', 'review-link-row');
      const has = !!(state.catalog.images || {})[p.id];
      if (has) {
        const img = el('img');
        img.alt = p.name;
        img.style.cssText = 'width:96px;height:96px;object-fit:contain;background:#fff;border:1px solid #ddd;border-radius:6px';
        imageSrc(p.id).then(src => { if (src) img.src = src; }).catch(() => {});
        box.append(img);
      }
      const file = el('input');
      file.type = 'file';
      file.accept = 'image/*';
      file.hidden = true;
      file.onchange = async () => {
        const f = file.files && file.files[0];
        if (!f) return;
        pick.disabled = true;
        msg.textContent = '写真を小さくしています…';
        try {
          const dataUrl = await shrinkPhoto(f);
          const out = await api(`/api/admin/retail/images/${encodeURIComponent(p.id)}`, { dataUrl });
          if (out.ok === false) { msg.textContent = '先に「商品を保存」を押してください。'; return; }
          state.catalog.images = out.images;
          msg.textContent = '';
          toast('写真を登録しました');
          renderCatalog();
        } catch (e) { msg.textContent = e.message; } finally { pick.disabled = false; file.value = ''; }
      };
      const pick = button(has ? '写真を変える' : '写真を登録', '', () => file.click());
      box.append(file, pick);
      if (has) {
        box.append(button('写真を消す', '', async () => {
          try {
            const out = await api(`/api/admin/retail/images/${encodeURIComponent(p.id)}`, { dataUrl: null });
            state.catalog.images = out.images || {};
            toast('写真を消しました');
            renderCatalog();
          } catch (e) { fail(e); }
        }));
      }
      return box;
    }

    async function loadOrders() {
      try {
        const out = await api('/api/admin/retail/orders' + (state.showClosed ? '?closed=1' : ''));
        state.orders = out.orders || [];
        renderOrders();
      } catch (e) { fail(e); }
    }
    async function loadCatalog() {
      const out = await api('/api/admin/retail/catalog');
      state.catalog = out;
      state.draft = out.products.map(p => ({ ...p }));
      state.dirty = false;
      renderOpen();
      renderCatalog();
    }
    ordersBox.append(el('p', 'note', '読み込んでいます…'));
    loadCatalog().then(loadOrders).catch(fail);
  }

  root.AdminRetail = { load, shrinkPhoto };
})(typeof window !== 'undefined' ? window : globalThis);
