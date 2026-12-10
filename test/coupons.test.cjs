'use strict';
// Tests for coupons: config validation, set-price & discount calculation, non-stacking with pairDiscounts,
// date/weekday/online restrictions (customer vs store warning+force), week availability,
// customer & owner emails, karte history, AI reception tools, and booking page UI.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig, createEvaluator, createBookingService, createMemoryStore } = require('../src/index.cjs');
const { createReception } = require('../src/ai/reception.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const ADMIN_TOKEN = 'admin-token-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };

function configWithCoupons(extra = {}) {
  // Add a fixed-price color menu (no priceMaxYen) and a ranged-price perm menu so we can test both cleanly.
  const menus = [
    ...sample.menus,
    { id: 'gloss_color', name: 'グロスカラー', category: 'カラー', priceYen: 8000, durationMinutes: 90, sortOrder: 20 },
    { id: 'range_perm', name: 'デザインパーマ', category: 'パーマ', priceYen: 8000, priceMaxYen: 10000, durationMinutes: 90, sortOrder: 21 }
  ];
  const rules = {
    ...sample.rules,
    pairDiscounts: [
      ...(sample.rules.pairDiscounts || []),
      { a: ['cut'], b: ['gloss_color'], discountYen: 1000, label: 'カット＋カラー割' }
    ]
  };
  const coupons = [
    {
      id: 'cut-color-set',
      name: '【クーポン】カット＋カラー',
      description: '人気のセット',
      menuIds: ['cut', 'gloss_color'],
      priceYen: 10500,
      durationMinutes: 140,
      validFrom: '2026-12-01',
      validUntil: '2026-12-20',
      weekdays: ['tue', 'wed', 'thu', 'fri'],
      online: true,
      sortOrder: 1
    },
    {
      id: 'weekday-cut',
      name: '平日限定 カット500円引き',
      menuIds: ['cut'],
      discountYen: 500,
      weekdays: ['tue', 'wed', 'thu', 'fri'],
      online: true,
      sortOrder: 2
    },
    {
      id: 'perm-off',
      name: 'パーマ1000円引き',
      menuIds: ['range_perm'],
      discountYen: 1000,
      online: true,
      sortOrder: 3
    },
    {
      id: 'store-secret',
      name: '店頭限定 特別割引',
      menuIds: ['cut'],
      discountYen: 1500,
      online: false,
      sortOrder: 4
    },
    {
      id: 'big-off',
      name: '大幅割引',
      menuIds: ['kids_cut'],
      discountYen: 9999,
      online: true,
      sortOrder: 5
    }
  ];
  return { ...sample, menus, rules, coupons, ...extra };
}

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-coupon-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function fakeMail() {
  const sent = [];
  return { sent, sendMail: async m => { sent.push(m); return { messageId: 'm-' + sent.length }; } };
}

const snap = (nowDate = '2026-12-01', nowTime = '09:00') => ({
  now: { date: nowDate, time: nowTime },
  occupancy: [],
  specialDays: {}
});

test('config: coupon validation returns Japanese errors for invalid configs and defaults to empty when omitted', () => {
  // Default (no coupons key) works with 0 coupons
  const plain = normalizeConfig(sample);
  assert.equal(plain.coupons.size, 0);

  const base = configWithCoupons();
  const ok = normalizeConfig(base);
  assert.equal(ok.coupons.size, 5);

  const bad = coupons => () => normalizeConfig({ ...base, coupons });

  // Both priceYen and discountYen
  assert.throws(bad([{ id: 'c1', name: '両方', menuIds: ['cut'], priceYen: 3000, discountYen: 500 }]), /どちらか一方/);
  // Neither priceYen nor discountYen
  assert.throws(bad([{ id: 'c1', name: 'なし', menuIds: ['cut'] }]), /どちらか一方/);
  // Unknown menuId
  assert.throws(bad([{ id: 'c1', name: '不明', menuIds: ['no_such_menu'], discountYen: 500 }]), /存在しないメニューID/);
  // Ranged menu (priceMaxYen) with priceYen
  assert.throws(bad([{ id: 'c1', name: '幅あり', menuIds: ['range_perm'], priceYen: 7000 }]), /priceMaxYen.*priceYen.*discountYen/);
  // Variant menu with priceMaxYen (sample color has priceMaxYen > priceYen) with priceYen
  assert.throws(bad([{ id: 'c1', name: 'カラー幅あり', menuIds: ['cut', 'color'], priceYen: 10000 }]), /priceMaxYen.*priceYen.*discountYen/);
  // Invalid id / duplicate id
  assert.throws(bad([{ id: 'bad id!', name: '不正ID', menuIds: ['cut'], discountYen: 500 }]), /id は英数字/);
  assert.throws(bad([
    { id: 'dup', name: '1', menuIds: ['cut'], discountYen: 500 },
    { id: 'dup', name: '2', menuIds: ['cut'], discountYen: 500 }
  ]), /重複不可/);
  // Invalid date range & weekdays & duration
  assert.throws(bad([{ id: 'c1', name: '日付逆', menuIds: ['cut'], discountYen: 500, validFrom: '2026-12-20', validUntil: '2026-12-10' }]), /validFrom 以降/);
  assert.throws(bad([{ id: 'c1', name: '曜日不正', menuIds: ['cut'], discountYen: 500, weekdays: ['funday'] }]), /weekdays/);
  assert.throws(bad([{ id: 'c1', name: '時間不正', menuIds: ['cut'], discountYen: 500, durationMinutes: 15 }]), /10分単位/);
});

test('evaluate: set price (priceYen), discount (discountYen), extra menus, ranged menus, floor at 0, auto-added menuIds, and no stacking with pairDiscounts', () => {
  const cfg = normalizeConfig(configWithCoupons());
  const ev = createEvaluator(cfg);
  // 2026-12-02 is Wednesday (valid for cut-color-set and weekday-cut)
  const date = '2026-12-02';

  // 1) Set price: cut (4000) + gloss_color (8000) = 12000 -> 10500 (saved 1500), durationMinutes=140, NO pairDiscounts!
  // Also auto-adds missing menuIds when only couponId (empty/partial menuIds) is passed
  const setOnly = ev.evaluate({ menuIds: [], couponId: 'cut-color-set', date, time: '11:00' }, snap(), 'customer');
  assert.equal(setOnly.state, 'allowed');
  assert.deepEqual(setOnly.effectiveMenuIds, ['cut', 'gloss_color']);
  assert.equal(setOnly.durationMinutes, 140);
  assert.deepEqual(setOnly.pricing.subtotal, { minYen: 12000, maxYen: 12000 });
  assert.equal(setOnly.pricing.discount.amountYen, 0, 'pairDiscounts must NOT stack with coupon');
  assert.deepEqual(setOnly.pricing.coupon, { id: 'cut-color-set', name: '【クーポン】カット＋カラー', amountYen: 1500 });
  assert.deepEqual(setOnly.pricing.total, { minYen: 10500, maxYen: 10500 });

  // Without coupon, pairDiscounts still works (backward compatibility)
  const noCoupon = ev.evaluate({ menuIds: ['cut', 'gloss_color'], date, time: '11:00' }, snap(), 'customer');
  assert.equal(noCoupon.pricing.discount.amountYen, 1000);
  assert.equal(noCoupon.pricing.coupon, null);
  assert.deepEqual(noCoupon.pricing.total, { minYen: 11000, maxYen: 11000 });

  // 2) Set price + extra ranged menu (range_perm 8000..10000, 90m)
  const setPlusExtra = ev.evaluate({ menuIds: ['cut', 'gloss_color', 'range_perm'], couponId: 'cut-color-set', date, time: '11:00' }, snap(), 'customer');
  assert.equal(setPlusExtra.state, 'allowed');
  assert.equal(setPlusExtra.durationMinutes, 140 + 90);
  assert.deepEqual(setPlusExtra.pricing.total, { minYen: 18500, maxYen: 20500 });
  assert.equal(setPlusExtra.pricing.certainty, 'estimate');
  assert.deepEqual(setPlusExtra.pricing.coupon, { id: 'cut-color-set', name: '【クーポン】カット＋カラー', amountYen: 1500 });

  // 3) Fixed discount (discountYen) on cut (4000) -> 3500; with gloss_color (4000+8000=12000) -> 11500 (no pairDiscounts!)
  const disc = ev.evaluate({ menuIds: ['cut'], couponId: 'weekday-cut', date, time: '11:00' }, snap(), 'customer');
  assert.equal(disc.state, 'allowed');
  assert.equal(disc.durationMinutes, 60);
  assert.deepEqual(disc.pricing.total, { minYen: 3500, maxYen: 3500 });
  assert.deepEqual(disc.pricing.coupon, { id: 'weekday-cut', name: '平日限定 カット500円引き', amountYen: 500 });

  const discWithPair = ev.evaluate({ menuIds: ['cut', 'gloss_color'], couponId: 'weekday-cut', date, time: '11:00' }, snap(), 'customer');
  assert.equal(discWithPair.pricing.discount.amountYen, 0, 'pairDiscounts disabled when coupon is applied');
  assert.deepEqual(discWithPair.pricing.total, { minYen: 11500, maxYen: 11500 });

  // 4) Fixed discount on ranged menu (range_perm 8000..10000 - 1000 -> 7000..9000)
  const ranged = ev.evaluate({ menuIds: ['range_perm'], couponId: 'perm-off', date, time: '11:00' }, snap(), 'customer');
  assert.equal(ranged.state, 'allowed');
  assert.deepEqual(ranged.pricing.total, { minYen: 7000, maxYen: 9000 });
  assert.deepEqual(ranged.pricing.coupon, { id: 'perm-off', name: 'パーマ1000円引き', amountYen: 1000 });

  // 5) Floor at 0 yen (kids_cut 2500 - 9999 -> total 0, actual amountYen = 2500)
  const floor = ev.evaluate({ menuIds: ['kids_cut'], couponId: 'big-off', date, time: '11:00' }, snap(), 'customer');
  assert.equal(floor.state, 'allowed');
  assert.deepEqual(floor.pricing.total, { minYen: 0, maxYen: 0 });
  assert.equal(floor.pricing.coupon.amountYen, floor.pricing.subtotal.minYen);
});

test('evaluate: out of date range, wrong weekday, online:false, unknown id block customer (coupon_not_available) and warn store with force override', () => {
  const cfg = normalizeConfig(configWithCoupons());
  const ev = createEvaluator(cfg);

  // 2026-12-05 is Saturday (weekday outside tue..fri)
  const custSat = ev.evaluate({ menuIds: ['cut'], couponId: 'weekday-cut', date: '2026-12-05', time: '11:00' }, snap(), 'customer');
  assert.equal(custSat.bookable, false);
  assert.ok(custSat.reasons.some(r => r.code === 'coupon_not_available'));

  const storeSat = ev.evaluate({ menuIds: ['cut'], couponId: 'weekday-cut', date: '2026-12-05', time: '11:00' }, snap(), 'store');
  assert.equal(storeSat.state, 'needs_store_confirmation');
  assert.ok(storeSat.warnings.some(w => w.code === 'coupon_not_available'));

  const storeSatForce = ev.evaluate({ menuIds: ['cut'], couponId: 'weekday-cut', date: '2026-12-05', time: '11:00', force: true }, snap(), 'store');
  assert.equal(storeSatForce.state, 'allowed_with_warnings');
  assert.equal(storeSatForce.pricing.total.minYen, 3500);

  // 2026-12-22 is Tuesday, but after validUntil (2026-12-20)
  const custExpired = ev.evaluate({ menuIds: ['cut', 'gloss_color'], couponId: 'cut-color-set', date: '2026-12-22', time: '11:00' }, snap(), 'customer');
  assert.equal(custExpired.bookable, false);
  assert.ok(custExpired.reasons.some(r => r.code === 'coupon_not_available'));

  const storeExpired = ev.evaluate({ menuIds: ['cut', 'gloss_color'], couponId: 'cut-color-set', date: '2026-12-22', time: '11:00' }, snap(), 'store');
  assert.equal(storeExpired.state, 'needs_store_confirmation');
  assert.ok(storeExpired.warnings.some(w => w.code === 'coupon_not_available'));

  const storeExpiredForce = ev.evaluate({ menuIds: ['cut', 'gloss_color'], couponId: 'cut-color-set', date: '2026-12-22', time: '11:00', force: true }, snap(), 'store');
  assert.equal(storeExpiredForce.state, 'allowed_with_warnings');

  // online: false -> customer rejected, store allowed with NO warning
  const custOffline = ev.evaluate({ menuIds: ['cut'], couponId: 'store-secret', date: '2026-12-02', time: '11:00' }, snap(), 'customer');
  assert.equal(custOffline.bookable, false);
  assert.ok(custOffline.reasons.some(r => r.code === 'coupon_not_available'));

  const storeOffline = ev.evaluate({ menuIds: ['cut'], couponId: 'store-secret', date: '2026-12-02', time: '11:00' }, snap(), 'store');
  assert.equal(storeOffline.state, 'allowed');
  assert.equal(storeOffline.pricing.coupon.id, 'store-secret');

  // Unknown couponId -> customer rejected, store warns + force allowed
  const custUnknown = ev.evaluate({ menuIds: ['cut'], couponId: 'no-such-coupon', date: '2026-12-02', time: '11:00' }, snap(), 'customer');
  assert.equal(custUnknown.bookable, false);
  assert.ok(custUnknown.reasons.some(r => r.code === 'coupon_not_available'));

  const storeUnknown = ev.evaluate({ menuIds: ['cut'], couponId: 'no-such-coupon', date: '2026-12-02', time: '11:00' }, snap(), 'store');
  assert.equal(storeUnknown.state, 'needs_store_confirmation');
  assert.ok(storeUnknown.warnings.some(w => w.code === 'coupon_not_available'));
});

test('server API, week availability, customer & owner emails, and karte include coupon details', async t => {
  const mail = fakeMail();
  const cfgFile = tmpConfig(configWithCoupons({ features: { homepage: false, aiReception: false, karte: true } }));
  const app = createApp({
    env: {
      CANCEL_SECRET: 'c'.repeat(40),
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      OWNER_EMAIL: 'owner@example.invalid',
      GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop',
      SALON_CONFIG: cfgFile
    },
    mailTransport: mail,
    now: () => new Date('2026-12-01T00:00:00.000Z'), // 2026-12-01 09:00 JST (Tuesday)
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => app.server.close(r)));
  const base = 'http://127.0.0.1:' + app.server.address().port;

  // GET /api/menus lists online coupons only (not store-secret)
  const menusRes = await (await fetch(base + '/api/menus')).json();
  assert.ok(menusRes.coupons.some(c => c.id === 'cut-color-set'));
  assert.ok(!menusRes.coupons.some(c => c.id === 'store-secret'));

  // GET /api/admin/business-days includes offline coupons too
  const bizRes = await (await fetch(base + '/api/admin/business-days?from=2026-12-01&to=2026-12-07', { headers: ADMIN_HDR })).json();
  assert.ok(bizRes.coupons.some(c => c.id === 'store-secret'));

  // Week availability with weekday-cut (2026-12-01 Tue .. 2026-12-07 Mon):
  // Tue/Wed/Thu/Fri have slots, Sat (12/05) has availableStartTimes=[] and coupon_not_available
  const av = await (await fetch(base + '/api/availability?menuIds=cut&couponId=weekday-cut&startDate=2026-12-01&days=7')).json();
  assert.ok(av['2026-12-02'].availableStartTimes.length > 0, 'Wednesday is bookable');
  assert.equal(av['2026-12-05'].availableStartTimes.length, 0, 'Saturday is unavailable for weekday coupon');
  assert.ok(av['2026-12-05'].reasons.some(r => r.code === 'coupon_not_available'));
  assert.deepEqual(av['2026-12-05'].pricing.coupon, { id: 'weekday-cut', name: '平日限定 カット500円引き', amountYen: 500 });

  // WEB booking with cut-color-set on Wednesday 2026-12-02 11:00
  const booked = await (await fetch(base + '/api/reservations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'cpn-web-00001',
      menuIds: ['cut', 'gloss_color'],
      couponId: 'cut-color-set',
      date: '2026-12-02',
      time: '11:00',
      customer: { name: 'クーポン 太郎', phone: '09012345678', email: 'taro@example.invalid' }
    })
  })).json();
  assert.equal(booked.ok, true);
  assert.deepEqual(booked.reservation.pricing.coupon, { id: 'cut-color-set', name: '【クーポン】カット＋カラー', amountYen: 1500 });
  assert.equal(booked.reservation.pricing.total.minYen, 10500);
  assert.equal(booked.reservation.end.time, '13:20'); // 11:00 + 140m

  // Customer confirmation email AND owner email both contain coupon name and discount amount
  const custMail = mail.sent.find(m => m.to === 'taro@example.invalid');
  const ownerMail = mail.sent.find(m => m.to === 'owner@example.invalid');
  assert.ok(custMail, 'customer confirmation email sent');
  assert.ok(ownerMail, 'owner notification email sent');
  assert.match(custMail.text, /クーポン：【クーポン】カット＋カラー（−1,500円）/);
  assert.match(custMail.text, /合計：10,500円/);
  assert.match(ownerMail.text, /クーポン：【クーポン】カット＋カラー（−1,500円）/);
  assert.match(ownerMail.text, /10,500円/);

  // カルテ history includes coupon info
  const custs = await (await fetch(base + '/api/admin/customers?q=09012345678', { headers: ADMIN_HDR })).json();
  assert.equal(custs.length, 1);
  const detail = await (await fetch(base + '/api/admin/customers/' + custs[0].id, { headers: ADMIN_HDR })).json();
  assert.deepEqual(detail.history[0].coupon, { id: 'cut-color-set', name: '【クーポン】カット＋カラー', amountYen: 1500 });
});

test('AI reception: list_menus includes coupons and propose_booking/create_booking applies couponId from engine', async () => {
  const store = createMemoryStore();
  const svc = createBookingService({
    config: configWithCoupons({ features: { homepage: false, aiReception: true, karte: false } }),
    store,
    cancelSecret: 'c'.repeat(40),
    now: () => new Date('2026-12-01T00:00:00.000Z')
  });

  const toolUse = (name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_' + crypto.randomBytes(3).toString('hex'), name, input }] });
  const say = text => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  const lastToolResult = req => JSON.parse(req.messages.at(-1).content[0].content);

  let listedCoupons = null;
  let proposalId = null;
  let confirmationText = '';
  const turns = [
    () => toolUse('list_menus', {}),
    req => {
      listedCoupons = lastToolResult(req).coupons;
      return toolUse('propose_booking', {
        menuIds: ['cut', 'gloss_color'], variants: null, couponId: 'cut-color-set',
        date: '2026-12-02', time: '11:00', name: 'AI 客', phone: '09088887777', note: null
      });
    },
    req => {
      const r = lastToolResult(req);
      proposalId = r.proposalId;
      confirmationText = r.confirmation;
      return say(confirmationText + '\nこの内容で予約してよろしいですか？');
    },
    () => toolUse('create_booking', { proposalId }),
    () => say('ご予約が確定しました。')
  ];
  let i = 0;
  const client = { beta: { messages: { create: async req => turns[i++](req) } } };
  const reception = createReception({ service: svc, store, client, now: () => new Date('2026-12-01T00:00:00.000Z') });

  await reception.respond({ userId: 'U' + '1'.repeat(32), text: 'カットとカラーのクーポンで明日11時 AI客 09088887777', eventId: 'e1' });
  assert.ok(Array.isArray(listedCoupons) && listedCoupons.some(c => c.id === 'cut-color-set'));
  assert.match(confirmationText, /クーポン：【クーポン】カット＋カラー（−1,500円）/);
  assert.match(confirmationText, /10,500円/);

  await reception.respond({ userId: 'U' + '1'.repeat(32), text: 'はい、お願いします', eventId: 'e2' });
  const bookings = await svc.listReservations({ from: '2026-12-02', to: '2026-12-02' }, { kind: 'store', staffId: 'admin' });
  assert.equal(bookings.length, 1);
  assert.equal(bookings[0].couponId, 'cut-color-set');
  assert.equal(bookings[0].pricing.total.minYen, 10500);
});

test('booking page (app.js): coupon button toggles menu selection, passes couponId to availability & reservation APIs, and shows coupon in dock/review', async () => {
  const APP_SRC = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/app.js'), 'utf8');
  const elements = new Map();
  const fakeEl = () => {
    const props = { value: '', textContent: '', hidden: true, checked: false, disabled: false, required: false, dataset: {},
      style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {} }, tBodies: [{ rows: [] }],
      getBoundingClientRect: () => ({ top: 0, height: 30 }), querySelector: () => fakeEl(), append() {}, focus() {}, setAttribute() {}, addEventListener() {} };
    const fn = () => fakeEl();
    return new Proxy(props, { get: (t, k) => (k in t ? t[k] : fn), set: (t, k, v) => { t[k] = v; return true; } });
  };
  const $ = id => { if (!elements.has(id)) elements.set(id, fakeEl()); return elements.get(id); };

  const couponButtons = [];
  const slotButtons = [];
  const requestedUrls = [];
  const posted = [];
  const fetch = async (url, opts) => {
    requestedUrls.push(url);
    if (url === '/api/menus') {
      return {
        ok: true, status: 200,
        json: async () => ({
          menus: [
            { id: 'cut', name: 'カット', priceYen: 4000, durationMinutes: 60 },
            { id: 'gloss_color', name: 'グロスカラー', priceYen: 8000, durationMinutes: 90 }
          ],
          coupons: [
            { id: 'cut-color-set', name: '【クーポン】カット＋カラー', menuIds: ['cut', 'gloss_color'], priceYen: 10500, durationMinutes: 140, weekdays: ['tue', 'wed', 'thu', 'fri'], validUntil: '2026-12-20' }
          ]
        })
      };
    }
    if (String(url).startsWith('/api/availability')) {
      const q = new URLSearchParams(String(url).split('?')[1] || '');
      const d = q.get('startDate') || '2026-12-10';
      return {
        ok: true, status: 200,
        json: async () => ({
          [d]: {
            state: 'ready_for_time_selection', closed: false, open: '10:00', close: '19:00',
            durationMinutes: 140,
            pricing: { total: { minYen: 10500, maxYen: 10500 }, discount: { amountYen: 0 }, coupon: { id: 'cut-color-set', name: '【クーポン】カット＋カラー', amountYen: 1500 } },
            availableStartTimes: ['11:00']
          }
        })
      };
    }
    if (url === '/api/reservations') {
      posted.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, reservation: { id: 'r1', status: 'confirmed' }, cancelUrl: 'https://example/c' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const document = {
    title: '', getElementById: $, documentElement: { style: { setProperty() {} } }, head: { append() {} }, addEventListener() {},
    createElement: tag => {
      const node = fakeEl();
      if (tag === 'button') {
        return new Proxy(node, {
          set(t, k, v) {
            t[k] = v;
            if (k === 'className' && String(v).includes('coupon-card')) couponButtons.push(t);
            if (k === 'textContent' && v === '◎') slotButtons.push(t);
            return true;
          }
        });
      }
      return node;
    }
  };
  const window = { SALON: { name: 'テストヘア', timeZone: 'Asia/Tokyo', askEmail: false }, scrollTo() {}, addEventListener() {} };
  const ctx = vm.createContext({
    window, document, fetch, history: { pushState() {}, replaceState() {} }, matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => {}, crypto: { randomUUID: () => 'u1' },
    Intl, Date, Math, JSON, Promise, URLSearchParams, Map, Set, Object, Array, Number, String, Error,
    console: { error() {}, log() {} }
  });
  vm.runInContext(APP_SRC, ctx);
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  await flush();

  assert.equal(couponButtons.length, 1);
  // Click coupon -> selects its menus and calls availability with couponId
  couponButtons[0].onclick();
  await flush();
  assert.ok(requestedUrls.some(u => u.includes('/api/availability?') && u.includes('couponId=cut-color-set') && u.includes('menuIds=cut%2Cgloss_color')));

  // Click same coupon again -> deselects coupon AND its menus
  couponButtons.at(-1).onclick();
  await flush();
  const afterDeselectCount = requestedUrls.length;
  // Re-select coupon, pick slot, submit
  couponButtons.at(-1).onclick();
  await flush();
  assert.ok(requestedUrls.length > afterDeselectCount);

  $('toDate').onclick();
  await flush();
  slotButtons[0].onclick();
  await flush();
  $('name').value = 'テスト 客';
  $('phone').value = '09011112222';
  $('cancelPolicy').checked = true;
  await $('submitBtn').onclick();
  await flush();

  assert.equal(posted.length, 1);
  assert.equal(posted[0].couponId, 'cut-color-set');
  assert.deepEqual(posted[0].menuIds, ['cut', 'gloss_color']);
});
