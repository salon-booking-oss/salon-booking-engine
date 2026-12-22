'use strict';
// 物販（店販）: hair-care products ordered from LINE and picked up at the salon. Optional (features.retail).
//
// - Catalog: retail/catalog {revision, products}. The store screen saves the whole list with expectedRevision.
//   Product: {id, name, priceYen (tax included), note, status: 'on' | 'soldout' | 'off'}.
// - Open / closed: retail/settings {open}. Closed by default, so a salon can register products before customers see them.
// - Photos: retailImages/<productId> {dataUrl (JPEG data URL, shrunk in the browser), updatedAt};
//   retail/images {versions: {productId: updatedAt}} keeps only versions so the catalog stays small.
// - Orders: retailOrders/<orderId>, orderId = 'RO' + YYYYMMDD (salon date) + 10 hex, so a month is one path range.
//   Only a LINE user whose LINE is linked to a name and phone (has booked from LINE before) may order.
//   Pickup at the salon only: 'next_visit' or 'visit_shop'. Payment: 'shop' (pay when picking up).
// - retailBuyers/<hash of LINE user id>: that user's recent orders, request ids (a resent request answers the
//   first order) and today's count (config.retail.dailyLimitPerUser; cancelled orders still count).
// No stock counting: the salon switches a product to 売り切れ by hand.
// Side effects (owner notice, LINE to the customer) are done by the server; this module only stores their outcome.

const crypto = require('node:crypto');
const T = require('./time.cjs');
const { fail } = require('./errors.cjs');

const CATALOG = 'retail/catalog', SETTINGS = 'retail/settings', IMAGE_INDEX = 'retail/images';
const imagePath = id => 'retailImages/' + id;
const orderPath = id => 'retailOrders/' + id;
const buyerPath = lineUserId => 'retailBuyers/' + crypto.createHash('sha256').update('retail:' + String(lineUserId), 'utf8').digest('hex').slice(0, 32);

const MAX_PRODUCTS = 60, MAX_LINES = 10, MAX_QTY = 5, MAX_PRICE_YEN = 200000;
const MAX_IMAGE_CHARS = 280000;
const IMAGE_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/;
const PRODUCT_ID_RE = /^p[0-9a-f]{12}$/;
const ORDER_ID_RE = /^RO\d{8}[0-9a-f]{10}$/;
const BUYER_KEEP = 20;
const NOTICE_RETRY_MAX = 5;

const PICKUPS = Object.freeze({ next_visit: '次回ご来店時に受け取る', visit_shop: 'お店に取りに行く' });
const PAYMENTS = Object.freeze({ shop: 'お店で支払う（受け取り時）' });
const STATES = Object.freeze({ new: '新規', ready: 'お渡し準備OK', handed: 'お渡し済み', cancelled: 'キャンセル' });
// Store screen transitions. Cancel is possible until the products are handed over.
const NEXT = Object.freeze({ new: ['ready', 'handed', 'cancelled'], ready: ['handed', 'new', 'cancelled'], handed: [], cancelled: [] });
const OPEN_STATES = new Set(['new', 'ready']);

const cleanText = (v, max) => typeof v === 'string'
  ? v.normalize('NFKC').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/\r\n?/g, '\n').trim().slice(0, max)
  : '';
const yen = n => Number(n).toLocaleString('ja-JP') + '円';

function createRetailService({ config, store, now = () => new Date(), uuid = () => crypto.randomUUID() }) {
  if (!store || typeof store.runTransaction !== 'function') fail('store_required');
  const tz = config.salon.timeZone;
  const opts = config.retail;
  const isoNow = () => now().toISOString();
  const salonDate = () => T.clockIn(tz, now()).date;

  async function readCatalog() {
    const d = await store.get(CATALOG);
    return d.exists && d.data ? d.data : { revision: 0, products: [] };
  }
  async function readOpen() {
    const d = await store.get(SETTINGS);
    return !!(d.exists && d.data && d.data.open === true);
  }
  async function imageVersions() {
    const d = await store.get(IMAGE_INDEX);
    return d.exists && d.data && d.data.versions ? d.data.versions : {};
  }

  function validProducts(list) {
    if (!Array.isArray(list) || list.length > MAX_PRODUCTS) fail('invalid_retail_products');
    const seen = new Set();
    return list.map(p => {
      if (!p || typeof p !== 'object') fail('invalid_retail_products');
      const name = cleanText(p.name, 60).replace(/\n/g, ' ');
      const note = cleanText(p.note || '', 200);
      const status = p.status === undefined ? 'on' : p.status;
      if (!name) fail('retail_product_name_required');
      if (!Number.isSafeInteger(p.priceYen) || p.priceYen < 1 || p.priceYen > MAX_PRICE_YEN) fail('invalid_retail_price');
      if (!['on', 'soldout', 'off'].includes(status)) fail('invalid_retail_status');
      let id = typeof p.id === 'string' && PRODUCT_ID_RE.test(p.id) ? p.id : null;
      if (!id) id = 'p' + crypto.createHash('sha256').update(uuid()).digest('hex').slice(0, 12);
      if (seen.has(id)) fail('invalid_retail_products');
      seen.add(id);
      return { id, name, priceYen: p.priceYen, note, status };
    });
  }

  // ---- store screen: catalog, photos, open/closed ----
  async function getCatalogForStore() {
    const [c, open, images] = await Promise.all([readCatalog(), readOpen(), imageVersions()]);
    return { revision: c.revision, products: c.products, open, images, pickups: PICKUPS, payments: PAYMENTS };
  }
  async function saveCatalog({ products, expectedRevision } = {}) {
    if (!Number.isSafeInteger(expectedRevision)) fail('invalid_request');
    const clean = validProducts(products);
    return store.runTransaction(async tx => {
      const [cur, idx] = await tx.getAll([CATALOG, IMAGE_INDEX]);
      const c = cur.exists && cur.data ? cur.data : { revision: 0, products: [] };
      if (c.revision !== expectedRevision) return { ok: false, code: 'revision_conflict', revision: c.revision };
      const next = { revision: c.revision + 1, products: clean, updatedAt: isoNow() };
      tx.set(CATALOG, next);
      // A removed product's photo goes with it.
      const versions = { ...(idx.exists && idx.data && idx.data.versions || {}) };
      const gone = Object.keys(versions).filter(id => !clean.some(p => p.id === id));
      if (gone.length) {
        for (const id of gone) { delete versions[id]; tx.delete(imagePath(id)); }
        tx.set(IMAGE_INDEX, { versions });
      }
      return { ok: true, revision: next.revision, products: clean, images: versions };
    });
  }
  async function setOpen(open) {
    if (typeof open !== 'boolean') fail('invalid_request');
    return store.runTransaction(async tx => {
      const cur = await tx.get(SETTINGS);
      tx.set(SETTINGS, { ...(cur.exists && cur.data ? cur.data : {}), open, updatedAt: isoNow() });
      return { ok: true, open };
    });
  }
  // dataUrl null deletes the photo. The product must already be saved in the catalog.
  async function saveImage({ productId, dataUrl } = {}) {
    if (typeof productId !== 'string' || !PRODUCT_ID_RE.test(productId)) fail('invalid_request');
    if (dataUrl !== null && (typeof dataUrl !== 'string' || dataUrl.length > MAX_IMAGE_CHARS || !IMAGE_RE.test(dataUrl))) fail('invalid_retail_image');
    return store.runTransaction(async tx => {
      const [cat, idx] = await tx.getAll([CATALOG, IMAGE_INDEX]);
      const products = cat.exists && cat.data ? cat.data.products : [];
      if (!products.some(p => p.id === productId)) return { ok: false, code: 'retail_product_not_saved' };
      const versions = { ...(idx.exists && idx.data && idx.data.versions || {}) };
      const at = isoNow();
      if (dataUrl === null) { delete versions[productId]; tx.delete(imagePath(productId)); }
      else { versions[productId] = at; tx.set(imagePath(productId), { productId, dataUrl, updatedAt: at }); }
      for (const id of Object.keys(versions)) if (!products.some(p => p.id === id)) delete versions[id];
      tx.set(IMAGE_INDEX, { versions });
      return { ok: true, images: versions };
    });
  }
  // A photo as bytes. forCustomer: only products customers can see (not 'off'), and only while open.
  async function getImage(productId, { forCustomer = false } = {}) {
    if (typeof productId !== 'string' || !PRODUCT_ID_RE.test(productId)) return null;
    if (forCustomer) {
      const [c, open] = await Promise.all([readCatalog(), readOpen()]);
      if (!open || !c.products.some(p => p.id === productId && p.status !== 'off')) return null;
    }
    const d = await store.get(imagePath(productId));
    if (!d.exists || !d.data || typeof d.data.dataUrl !== 'string') return null;
    return { bytes: Buffer.from(d.data.dataUrl.slice(d.data.dataUrl.indexOf(',') + 1), 'base64'), version: d.data.updatedAt };
  }

  // ---- customer page ----
  async function catalogForCustomer() {
    const [c, open, versions] = await Promise.all([readCatalog(), readOpen(), imageVersions()]);
    const base = { open, holdDays: opts.holdDays, returnPolicy: opts.returnPolicy, legalUrl: opts.legalUrl,
      pickups: Object.entries(PICKUPS).map(([key, label]) => ({ key, label })),
      payments: Object.entries(PAYMENTS).map(([key, label]) => ({ key, label })) };
    if (!open) return { ...base, products: [] };
    return { ...base, products: c.products.filter(p => p.status !== 'off').map(p => ({
      id: p.id, name: p.name, priceYen: p.priceYen, note: p.note, soldOut: p.status === 'soldout',
      ...(versions[p.id] ? { imageVersion: versions[p.id] } : {}) })) };
  }

  function publicOrder(o) {
    return { id: o.id, createdAt: o.createdAt, items: o.items, totalYen: o.totalYen,
      pickup: o.pickup, pickupLabel: PICKUPS[o.pickup], payment: o.payment, paymentLabel: PAYMENTS[o.payment],
      state: o.state, stateLabel: STATES[o.state] };
  }

  // link: the LINE link ({name, phone}) of the verified LINE user. Returns { ok, order, created } or { ok: false, code }.
  async function placeOrder({ lineUserId, link, requestId, items, pickup, payment, expectedTotalYen } = {}) {
    if (typeof lineUserId !== 'string' || !lineUserId) fail('forbidden');
    if (!link || !link.name || !link.phone) return { ok: false, code: 'retail_line_not_linked' };
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) fail('invalid_request_id');
    if (!PICKUPS[pickup] || !PAYMENTS[payment]) return { ok: false, code: 'invalid_retail_order' };
    if (!Array.isArray(items) || !items.length || items.length > MAX_LINES) return { ok: false, code: 'invalid_retail_order' };
    const bPath = buyerPath(lineUserId);
    const today = salonDate();
    return store.runTransaction(async tx => {
      const [cat, set, buyerDoc] = await tx.getAll([CATALOG, SETTINGS, bPath]);
      const buyer = buyerDoc.exists && buyerDoc.data ? buyerDoc.data : { orders: [], requests: [], quota: null };
      const prev = (buyer.requests || []).find(r => r.requestId === requestId);
      if (prev) {
        const o = await tx.get(orderPath(prev.orderId));
        return o.exists ? { ok: true, created: false, order: o.data } : { ok: false, code: 'invalid_retail_order' };
      }
      if (!(set.exists && set.data && set.data.open === true)) return { ok: false, code: 'retail_closed' };
      const byId = new Map((cat.exists && cat.data ? cat.data.products : []).map(p => [p.id, p]));
      const lines = [], seen = new Set();
      for (const it of items) {
        const p = it && byId.get(it.productId);
        if (!p || p.status !== 'on') return { ok: false, code: 'retail_catalog_changed' };
        if (!Number.isSafeInteger(it.qty) || it.qty < 1 || it.qty > MAX_QTY || seen.has(p.id)) return { ok: false, code: 'invalid_retail_order' };
        seen.add(p.id);
        lines.push({ productId: p.id, name: p.name, priceYen: p.priceYen, qty: it.qty });
      }
      const totalYen = lines.reduce((s, l) => s + l.priceYen * l.qty, 0);
      if (expectedTotalYen !== undefined && expectedTotalYen !== totalYen) return { ok: false, code: 'retail_catalog_changed' };
      const count = buyer.quota && buyer.quota.date === today ? buyer.quota.count : 0;
      if (opts.dailyLimitPerUser && count >= opts.dailyLimitPerUser) return { ok: false, code: 'retail_daily_limit' };
      const at = isoNow();
      const id = 'RO' + today.replace(/-/g, '') + crypto.createHash('sha256').update(uuid()).digest('hex').slice(0, 10);
      const order = { id, lineUserId, customerName: String(link.name), customerPhone: String(link.phone), items: lines, totalYen,
        pickup, payment, state: 'new', revision: 1, createdAt: at, updatedAt: at,
        ownerNotice: { state: 'pending', attempts: 0 }, history: [{ at, state: 'new', by: 'customer' }] };
      tx.set(orderPath(id), order);
      tx.set(bPath, {
        orders: [...(buyer.orders || []).filter(x => x !== id), id].slice(-BUYER_KEEP),
        requests: [...(buyer.requests || []), { requestId, orderId: id }].slice(-BUYER_KEEP),
        quota: { date: today, count: count + 1 }
      });
      return { ok: true, created: true, order };
    });
  }

  async function myOrders(lineUserId) {
    const b = await store.get(buyerPath(lineUserId));
    const ids = b.exists && b.data ? (b.data.orders || []).slice().reverse().slice(0, 10) : [];
    const docs = await Promise.all(ids.map(id => store.get(orderPath(id))));
    return docs.filter(d => d.exists && d.data && d.data.lineUserId === lineUserId).map(d => publicOrder(d.data));
  }

  // ---- store screen: orders ----
  function monthPrefixes(months) {
    const [y, m] = salonDate().split('-').map(Number);
    const out = [];
    for (let i = 0; i < months; i++) {
      const d = new Date(Date.UTC(y, m - 1 - i, 1));
      out.push('retailOrders/RO' + d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0'));
    }
    return out;
  }
  function storeOrder(o) {
    return { ...publicOrder(o), customerName: o.customerName, customerPhone: o.customerPhone, revision: o.revision,
      lineLinked: !!o.lineUserId, ownerNotice: o.ownerNotice ? o.ownerNotice.state : null,
      readyNotice: o.readyNotice ? o.readyNotice.outcome : null, history: o.history || [], next: NEXT[o.state] || [] };
  }
  // Open orders from the last 4 months (holdDays is at most 90), plus closed ones from the last 2 months if asked.
  async function listOrdersForStore({ includeClosed = false } = {}) {
    const lists = await Promise.all(monthPrefixes(4).map(p => store.list(p)));
    const closedFrom = monthPrefixes(2)[1].slice('retailOrders/'.length);
    const rows = lists.flat().map(r => r.data).filter(o => o && (OPEN_STATES.has(o.state) || (includeClosed && o.id >= closedFrom)));
    rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return rows.slice(0, 200).map(storeOrder);
  }
  async function getOrder(orderId) {
    if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId)) return null;
    const d = await store.get(orderPath(orderId));
    return d.exists ? d.data : null;
  }
  // Returns { ok, order, readyNoticeDue } — readyNoticeDue: tell the customer by LINE now (pickup at the shop, first time ready).
  async function updateOrderState({ orderId, state, expectedRevision } = {}) {
    if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId) || !STATES[state] || !Number.isSafeInteger(expectedRevision)) fail('invalid_request');
    return store.runTransaction(async tx => {
      const d = await tx.get(orderPath(orderId));
      if (!d.exists) return { ok: false, code: 'retail_order_not_found' };
      const o = d.data;
      if (o.revision !== expectedRevision) return { ok: false, code: 'revision_conflict', order: storeOrder(o) };
      if (!(NEXT[o.state] || []).includes(state)) return { ok: false, code: 'invalid_retail_transition', order: storeOrder(o) };
      const at = isoNow();
      const n = { ...o, state, revision: o.revision + 1, updatedAt: at, history: [...(o.history || []), { at, state, by: 'store' }] };
      const readyNoticeDue = state === 'ready' && o.pickup === 'visit_shop' && !o.readyNotice && !!o.lineUserId;
      if (readyNoticeDue) n.readyNotice = { outcome: 'sending', at };
      tx.set(orderPath(orderId), n);
      return { ok: true, order: storeOrder(n), readyNoticeDue, lineUserId: o.lineUserId, raw: n };
    });
  }
  // Outcome of a side effect, kept without changing revision (an open store screen never conflicts with it).
  async function recordNotice(orderId, kind, outcome) {
    return store.runTransaction(async tx => {
      const d = await tx.get(orderPath(orderId));
      if (!d.exists) return null;
      const o = d.data, at = isoNow();
      if (kind === 'ready') tx.set(orderPath(orderId), { ...o, readyNotice: { outcome, at } });
      else {
        const attempts = ((o.ownerNotice && o.ownerNotice.attempts) || 0) + 1;
        const st = outcome === 'sent' || outcome === 'none' ? outcome : attempts >= NOTICE_RETRY_MAX ? 'failed' : 'pending';
        tx.set(orderPath(orderId), { ...o, ownerNotice: { state: st, attempts, at, ...(st === 'sent' || st === 'none' ? {} : { error: String(outcome).slice(0, 80) }) } });
      }
      return true;
    });
  }
  // Owner notices still to send (a failed send is tried again by the scheduled work, up to NOTICE_RETRY_MAX times).
  async function listOwnerNoticesDue() {
    const lists = await Promise.all(monthPrefixes(2).map(p => store.list(p)));
    return lists.flat().map(r => r.data).filter(o => o && o.ownerNotice && o.ownerNotice.state === 'pending').map(o => o.id);
  }

  function ownerNoticeFor(o, { publicUrl = '' } = {}) {
    const lines = o.items.map(i => `・${i.name} × ${i.qty}（${yen(i.priceYen * i.qty)}）`).join('\n');
    return {
      subject: `【物販のご注文】${o.customerName}様 ${yen(o.totalYen)}`,
      text: `物販のご注文が入りました。\n\nお名前：${o.customerName}様\n電話番号：${o.customerPhone}\n${lines}\n合計：${yen(o.totalYen)}（税込）\n受け取り：${PICKUPS[o.pickup]}\nお支払い：${PAYMENTS[o.payment]}\n注文番号：${o.id}\n` +
        (publicUrl ? `\n店舗画面の「物販」で確認してください。\n${publicUrl}/admin.html\n` : '')
    };
  }
  function readyMessageFor(o, salonName) {
    const lines = o.items.map(i => `・${i.name} × ${i.qty}`).join('\n');
    return `${salonName}です。ご注文の商品のご用意ができました。\n\n${lines}\n合計：${yen(o.totalYen)}（税込）\n\nお取り置きは${opts.holdDays}日間です。ご都合のよいときにお越しください。`;
  }

  return { getCatalogForStore, saveCatalog, setOpen, saveImage, getImage, catalogForCustomer, placeOrder, myOrders,
    listOrdersForStore, getOrder, updateOrderState, recordNotice, listOwnerNoticesDue, ownerNoticeFor, readyMessageFor, publicOrder, storeOrder };
}

module.exports = { createRetailService, RETAIL_PICKUPS: PICKUPS, RETAIL_PAYMENTS: PAYMENTS, RETAIL_STATES: STATES };
