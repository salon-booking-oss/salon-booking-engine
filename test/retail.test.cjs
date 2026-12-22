'use strict';
// 物販 (features.retail): catalog, photos, LINE orders, store screen states and notices.
// - off by default: every /api/retail/* and /api/admin/retail/* answers retail_disabled
// - closed by default: products can be registered before customers see them
// - only a verified LINE user with a LINE link (name + phone) may order; a resent request answers the first order
// - the owner hears about each new order (notify.owner); a failed notice is sent again by the scheduled work
// - 「お渡し準備OK」 for an order picked up at the shop sends one LINE to the customer (not to non-friends)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../examples/line-booking/server.cjs');
const { normalizeConfig } = require('../src/config.cjs');
const sample = require('../examples/sample-salon/config.json');

const SECRET = 'k'.repeat(40);
const ADMIN_TOKEN = 'admin-token-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const USER_A = 'U' + 'a'.repeat(32);
const USER_B = 'U' + 'b'.repeat(32);
const TOKENS = { 'token-a': USER_A, 'token-b': USER_B };
const JPEG = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]).toString('base64');
let seq = 0;
const rid = () => 'retail-req-' + String(++seq).padStart(6, '0');

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-retail-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

async function startServer({ retail = true, notFriend = [], mailFails = false, retailConfig } = {}) {
  const pushes = [], mails = [];
  let failMail = mailFails;
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/oauth2/v2.1/verify')) {
      const tok = new URLSearchParams(opts.body).get('id_token');
      if (tok && TOKENS[tok]) return { ok: true, status: 200, json: async () => ({ sub: TOKENS[tok], name: 'LINE' }) };
      return { ok: false, status: 400, json: async () => ({}) };
    }
    if (u.includes('/v2/bot/profile/')) {
      const id = decodeURIComponent(u.split('/').pop());
      return notFriend.includes(id) ? { ok: false, status: 404, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({}) };
    }
    if (u.includes('/v2/bot/message/push')) {
      pushes.push({ body: JSON.parse(opts.body), headers: opts.headers });
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const mailTransport = { async sendMail(m) { if (failMail) throw new Error('smtp down'); mails.push(m); return true; } };
  const config = { ...sample, features: { ...sample.features, retail }, ...(retailConfig ? { retail: retailConfig } : {}) };
  let clock = new Date('2026-12-01T00:00:00.000Z');
  const app = createApp({
    env: {
      CANCEL_SECRET: SECRET, ADMIN_TOKEN, PUBLIC_URL: 'https://booking.example',
      LINE_LOGIN_CHANNEL_ID: '1000000000', LINE_CHANNEL_ACCESS_TOKEN: 'dummy-access',
      OWNER_EMAIL: 'owner@example.com', GMAIL_APP_PASSWORD: 'x',
      SALON_CONFIG: tmpConfig(config)
    },
    fetchImpl, mailTransport,
    now: () => clock,
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json().catch(() => ({})) : Buffer.from(await res.arrayBuffer()) };
  };
  return { ...app, call, pushes, mails, setMailFails: v => { failMail = v; }, setNow: d => { clock = new Date(d); }, close: () => new Promise(r => app.server.close(r)) };
}

const admin = (s, p, body) => s.call(p, { method: body === undefined ? 'GET' : 'POST', headers: ADMIN_HDR, body });

async function lineBooking(s, token, name, phone, time = '11:00') {
  const out = await s.call('/api/reservations', { method: 'POST', body: { requestId: rid(), menuIds: ['cut'], date: '2026-12-02', time, customer: { name, phone }, lineIdToken: token } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
}

async function setupShop(s) {
  const saved = await admin(s, '/api/admin/retail/catalog', { expectedRevision: 0, products: [
    { name: 'シャンプー', priceYen: 3300, note: '300ml' },
    { name: 'トリートメント', priceYen: 3850, status: 'soldout' },
    { name: '非公開の試供品', priceYen: 100, status: 'off' }
  ] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return saved.body.products;
}

test('config: retail is off by default and its options are checked', () => {
  const c = normalizeConfig(sample);
  assert.equal(c.features.retail, false);
  assert.equal(c.retail.holdDays, 30);
  assert.equal(c.retail.dailyLimitPerUser, 3);
  assert.match(c.retail.returnPolicy, /開封後/);
  assert.equal(c.retail.legalUrl, null);
  assert.throws(() => normalizeConfig({ ...sample, retail: { holdDays: 0 } }), /retail\.holdDays/);
  assert.throws(() => normalizeConfig({ ...sample, retail: { legalUrl: 'http://example.com' } }), /retail\.legalUrl/);
  assert.throws(() => normalizeConfig({ ...sample, retail: { stock: true } }), /retail\.stock/);
});

test('off: retail routes answer retail_disabled', async t => {
  const s = await startServer({ retail: false });
  t.after(s.close);
  assert.equal((await s.call('/api/retail/catalog')).body.code, 'retail_disabled');
  assert.equal((await admin(s, '/api/admin/retail/catalog')).body.code, 'retail_disabled');
  assert.equal((await admin(s, '/api/admin/features')).body.retail, false);
});

test('closed by default; open shows on-sale and sold-out products, never "off" ones; photos follow the catalog', async t => {
  const s = await startServer({ retailConfig: { legalUrl: 'https://salon.example/legal' } });
  t.after(s.close);
  const products = await setupShop(s);
  let cat = await s.call('/api/retail/catalog');
  assert.equal(cat.body.open, false);
  assert.deepEqual(cat.body.products, []);
  assert.equal((await admin(s, '/api/admin/retail/open', { open: true })).status, 200);
  cat = await s.call('/api/retail/catalog');
  assert.deepEqual(cat.body.products.map(p => [p.name, p.soldOut]), [['シャンプー', false], ['トリートメント', true]]);
  assert.equal(cat.body.legalUrl, 'https://salon.example/legal');
  assert.equal(cat.body.holdDays, 30);

  // Photo: saved for a saved product, served as JPEG, cached for good with its version.
  const shampoo = products[0], hidden = products[2];
  assert.equal((await admin(s, '/api/admin/retail/images/p000000000000', { dataUrl: JPEG })).body.code, 'retail_product_not_saved');
  assert.equal((await admin(s, `/api/admin/retail/images/${shampoo.id}`, { dataUrl: 'data:image/png;base64,AAAA' })).body.code, 'invalid_retail_image');
  const up = await admin(s, `/api/admin/retail/images/${shampoo.id}`, { dataUrl: JPEG });
  assert.equal(up.status, 200);
  const version = up.body.images[shampoo.id];
  cat = await s.call('/api/retail/catalog');
  assert.equal(cat.body.products[0].imageVersion, version);
  const img = await s.call(`/api/retail/images/${shampoo.id}?v=${encodeURIComponent(version)}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.match(img.headers.get('cache-control'), /immutable/);
  assert.equal(img.body[0], 0xff);
  await admin(s, `/api/admin/retail/images/${hidden.id}`, { dataUrl: JPEG });
  assert.equal((await s.call(`/api/retail/images/${hidden.id}`)).status, 404, 'an "off" product photo is not public');
  assert.equal((await admin(s, `/api/admin/retail/images/${hidden.id}`)).status, 200, 'the store screen still sees it');
  // A big photo is refused before it reaches the store.
  const big = await admin(s, `/api/admin/retail/images/${shampoo.id}`, { dataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(300000) });
  assert.equal(big.body.code, 'invalid_retail_image');

  // Removing a product removes its photo.
  const cur = await admin(s, '/api/admin/retail/catalog');
  const kept = cur.body.products.filter(p => p.id !== shampoo.id);
  const saved = await admin(s, '/api/admin/retail/catalog', { expectedRevision: cur.body.revision, products: kept });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.images[shampoo.id], undefined);
  assert.equal((await admin(s, `/api/admin/retail/images/${shampoo.id}`)).status, 404);
  // Stale revision is refused.
  assert.equal((await admin(s, '/api/admin/retail/catalog', { expectedRevision: 0, products: kept })).body.code, 'revision_conflict');
});

test('LINE order: needs a LINE link, checks the catalog, answers a resend once, notifies the owner, has a daily limit', async t => {
  const s = await startServer({ retailConfig: { dailyLimitPerUser: 2 } });
  t.after(s.close);
  const [shampoo, treatment] = await setupShop(s);
  await admin(s, '/api/admin/retail/open', { open: true });
  const order = (token, extra = {}) => s.call('/api/retail/orders', { method: 'POST', body: {
    lineIdToken: token, requestId: rid(), items: [{ productId: shampoo.id, qty: 2 }], pickup: 'visit_shop', payment: 'shop', expectedTotalYen: 6600, ...extra } });

  assert.equal((await order('bad-token')).status, 403);
  assert.equal((await order('token-a')).body.code, 'retail_line_not_linked', 'no booking from LINE yet');
  await lineBooking(s, 'token-a', '山田花子', '09012345678');
  s.mails.length = 0;

  assert.equal((await order('token-a', { items: [{ productId: treatment.id, qty: 1 }], expectedTotalYen: 3850 })).body.code, 'retail_catalog_changed', 'sold out');
  assert.equal((await order('token-a', { expectedTotalYen: 6000 })).body.code, 'retail_catalog_changed', 'price changed');
  assert.equal((await order('token-a', { pickup: 'delivery' })).body.code, 'invalid_retail_order');
  assert.equal((await order('token-a', { items: [{ productId: shampoo.id, qty: 9 }] })).body.code, 'invalid_retail_order');

  const requestId = rid();
  const first = await order('token-a', { requestId });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.order.totalYen, 6600);
  assert.equal(first.body.order.state, 'new');
  assert.equal(first.body.order.customerPhone, undefined, 'the customer page never gets the phone back');
  assert.equal(s.mails.length, 1);
  assert.match(s.mails[0].subject, /物販のご注文.*山田花子様 6,600円/);
  assert.match(s.mails[0].text, /シャンプー × 2/);
  const again = await order('token-a', { requestId });
  assert.equal(again.body.order.id, first.body.order.id);
  assert.equal(s.mails.length, 1, 'a resend does not notify again');

  assert.equal((await order('token-a')).status, 200);
  assert.equal((await order('token-a')).body.code, 'retail_daily_limit');
  s.setNow('2026-12-02T00:00:00.000Z');
  assert.equal((await order('token-a')).status, 200, 'a new day');

  const mine = await s.call('/api/retail/my-orders', { method: 'POST', body: { lineIdToken: 'token-a' } });
  assert.equal(mine.body.linked, true);
  assert.equal(mine.body.orders.length, 3);
  assert.equal(mine.body.orders[0].stateLabel, '新規');
  const other = await s.call('/api/retail/my-orders', { method: 'POST', body: { lineIdToken: 'token-b' } });
  assert.deepEqual(other.body.orders, []);

  // Closed: no new orders.
  await admin(s, '/api/admin/retail/open', { open: false });
  assert.equal((await order('token-a')).body.code, 'retail_closed');
});

test('owner notice that failed is sent again by the scheduled work', async t => {
  const s = await startServer({ mailFails: true });
  t.after(s.close);
  const [shampoo] = await setupShop(s);
  await admin(s, '/api/admin/retail/open', { open: true });
  await lineBooking(s, 'token-a', '山田花子', '09012345678');
  const out = await s.call('/api/retail/orders', { method: 'POST', body: { lineIdToken: 'token-a', requestId: rid(), items: [{ productId: shampoo.id, qty: 1 }], pickup: 'next_visit', payment: 'shop' } });
  assert.equal(out.status, 200, 'the order is taken even if the notice fails');
  let list = await admin(s, '/api/admin/retail/orders');
  assert.equal(list.body.orders[0].ownerNotice, 'pending');
  s.setMailFails(false);
  const r = await s.runScheduled();
  assert.equal(r.retailNotices, 1);
  list = await admin(s, '/api/admin/retail/orders');
  assert.equal(list.body.orders[0].ownerNotice, 'sent');
  assert.equal((await s.runScheduled()).retailNotices, 0);
});

test('store screen: states, one LINE when ready for pickup at the shop, none for non-friends or next-visit pickup', async t => {
  const s = await startServer({ notFriend: [USER_B] });
  t.after(s.close);
  const [shampoo] = await setupShop(s);
  await admin(s, '/api/admin/retail/open', { open: true });
  await lineBooking(s, 'token-a', '山田花子', '09012345678');
  await lineBooking(s, 'token-b', '佐藤太郎', '08011112222', '14:00');
  const place = (token, pickup) => s.call('/api/retail/orders', { method: 'POST', body: { lineIdToken: token, requestId: rid(), items: [{ productId: shampoo.id, qty: 1 }], pickup, payment: 'shop' } });
  const a = (await place('token-a', 'visit_shop')).body.order;
  const b = (await place('token-b', 'visit_shop')).body.order;
  const c = (await place('token-a', 'next_visit')).body.order;
  s.pushes.length = 0;

  const list = await admin(s, '/api/admin/retail/orders');
  assert.equal(list.body.orders.length, 3);
  const row = list.body.orders.find(o => o.id === a.id);
  assert.equal(row.customerPhone, '09012345678');
  assert.deepEqual(row.next, ['ready', 'handed', 'cancelled']);

  const setState = (id, state, expectedRevision) => admin(s, `/api/admin/retail/orders/${id}/state`, { state, expectedRevision });
  assert.equal((await setState(a.id, 'ready', 9)).body.code, 'revision_conflict');
  const ready = await setState(a.id, 'ready', 1);
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.equal(ready.body.readyNotice, 'sent');
  assert.equal(ready.body.order.readyNotice, 'sent');
  assert.equal(s.pushes.length, 1);
  assert.equal(s.pushes[0].body.to, USER_A);
  assert.match(s.pushes[0].body.messages[0].text, /ご用意ができました[\s\S]*30日間/);
  // Back to 新規 and ready again: no second LINE.
  await setState(a.id, 'new', ready.body.order.revision);
  const again = await setState(a.id, 'ready', ready.body.order.revision + 1);
  assert.equal(again.body.readyNotice, null);
  assert.equal(s.pushes.length, 1);
  const handed = await setState(a.id, 'handed', again.body.order.revision);
  assert.equal(handed.body.order.state, 'handed');
  assert.equal((await setState(a.id, 'cancelled', handed.body.order.revision)).body.code, 'invalid_retail_transition');

  assert.equal((await setState(b.id, 'ready', 1)).body.readyNotice, 'not_friend');
  assert.equal((await setState(c.id, 'ready', 1)).body.readyNotice, null, 'next-visit pickup: no LINE');
  assert.equal(s.pushes.length, 1);

  // Closed orders are listed only when asked.
  assert.equal((await admin(s, '/api/admin/retail/orders')).body.orders.length, 2);
  assert.equal((await admin(s, '/api/admin/retail/orders?closed=1')).body.orders.length, 3);
});

test('shop page and admin screen include the retail parts', () => {
  const pub = path.join(__dirname, '../examples/line-booking/public');
  const shop = fs.readFileSync(path.join(pub, 'shop.html'), 'utf8');
  assert.match(shop, /\/api\/retail\/catalog/);
  assert.match(shop, /\/api\/retail\/orders/);
  assert.match(shop, /特定商取引法/);
  const adminHtml = fs.readFileSync(path.join(pub, 'admin.html'), 'utf8');
  assert.match(adminHtml, /data-section="retail"/);
  assert.match(adminHtml, /admin-retail\.js/);
  assert.ok(fs.existsSync(path.join(pub, 'admin-retail.js')));
});
