'use strict';
// Comprehensive tests for Settings -> Menu management:
// - AdminMenu quick-add parser (fullwidth/halfwidth, commas, spaces in name, priceFrom 〜, errors)
// - Server menu overrides validation (1..100, visible>=1, slot multiples, price bounds, rules/coupons protection, variants preservation)
// - Live propagation of menu overrides, hidden menus, priceFrom, and sortOrder across:
//   GET /api/menus, GET /api/availability, POST /api/reservations, POST /api/admin/reservations/:id/reschedule,
//   GET /api/admin/business-days, AI reception (list_menus tool & 予約する button), and homepage (renderHomepage / GET /)
// - admin.html Settings Menu tab UI (both wide 1180px & mobile 390px): tab position, quick-add,
//   edit (including variants), hide/restore, item & category ↑/↓ reorder + disabled states,
//   Current Settings tab, and /admin-menu.js static & HTTP checks.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const AdminTime = require('../examples/line-booking/public/admin-time.js');
const AdminLayout = require('../examples/line-booking/public/admin-layout.js');
const AdminMenu = require('../examples/line-booking/public/admin-menu.js');
const AdminSettingsId = require('../examples/line-booking/public/admin-settings-id.js');
const { normalizeConfig, applyConfigOverrides, createBookingService, createMemoryStore } = require('../src/index.cjs');
const { createReception, BUTTONS } = require('../src/ai/reception.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const { renderHomepage } = require('../examples/line-booking/homepage.cjs');
const sample = require('../examples/sample-salon/config.json');

const ADMIN_HTML_PATH = path.join(__dirname, '../examples/line-booking/public/admin.html');
const ADMIN_MENU_PATH = path.join(__dirname, '../examples/line-booking/public/admin-menu.js');
const ADMIN_LAYOUT_PATH = path.join(__dirname, '../examples/line-booking/public/admin-layout.js');
const ADMIN_HTML = fs.readFileSync(ADMIN_HTML_PATH, 'utf8');
const ADMIN_SCRIPT = ADMIN_HTML.match(/<script>([\s\S]*?)<\/script>/)[1];

const ADMIN_TOKEN = 'admin-token-menu-settings-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const STAFF = { kind: 'store', staffId: 'owner-1' };
const SITE = { address: '東京都テスト区1-2-3', phone: '03-0000-0000' };

let seq = 0;
const rid = () => 'menu-req-' + String(++seq).padStart(6, '0');

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-menu-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

async function startServer({ extraConfig = {}, nowIso = '2026-12-01T00:00:00.000Z' } = {}) {
  const cfg = {
    ...sample,
    ...extraConfig,
    features: { ...(sample.features || {}), homepage: true, ...(extraConfig.features || {}) },
    site: { ...(sample.site || {}), ...SITE, ...(extraConfig.site || {}) },
    booking: { ...(sample.booking || {}), ...(extraConfig.booking || {}) },
    notify: {
      owner: 'none',
      customer: { line: false, email: false },
      reminder: { enabled: false, daysBefore: 1, time: '19:00' },
      ...(extraConfig.notify || {})
    }
  };
  const app = createApp({
    env: {
      CANCEL_SECRET: 'm'.repeat(40),
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      SALON_CONFIG: tmpConfig(cfg)
    },
    now: () => new Date(nowIso),
    log: { error() {}, warn() {}, info() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, body: ct.includes('json') ? await res.json() : await res.text() };
  };
  return { ...app, base, call, close: () => new Promise(r => app.server.close(r)) };
}

test('AdminMenu.parseQuickMenuInput: examples, fullwidth, commas, spaces in name, priceFrom 〜, and errors', () => {
  // 4 prompt examples
  assert.deepEqual(
    AdminMenu.parseQuickMenuInput('カット 60分 4500円', { slotMinutes: 10 }),
    { ok: true, name: 'カット', durationMinutes: 60, priceYen: 4500, priceFrom: false }
  );
  assert.deepEqual(
    AdminMenu.parseQuickMenuInput('カラー　９０分　６，６００円', { slotMinutes: 10 }),
    { ok: true, name: 'カラー', durationMinutes: 90, priceYen: 6600, priceFrom: false }
  );
  assert.deepEqual(
    AdminMenu.parseQuickMenuInput('パーマ 120 8800', { slotMinutes: 10 }),
    { ok: true, name: 'パーマ', durationMinutes: 120, priceYen: 8800, priceFrom: false }
  );
  assert.deepEqual(
    AdminMenu.parseQuickMenuInput('縮毛矯正 180分 15000円〜', { slotMinutes: 10 }),
    { ok: true, name: '縮毛矯正', durationMinutes: 180, priceYen: 15000, priceFrom: true }
  );

  // Fullwidth tilde / ASCII tilde / comma with 〜
  assert.deepEqual(
    AdminMenu.parseQuickMenuInput('縮毛矯正　180分　15,000円～', { slotMinutes: 10 }),
    { ok: true, name: '縮毛矯正', durationMinutes: 180, priceYen: 15000, priceFrom: true }
  );
  assert.deepEqual(
    AdminMenu.parseQuickMenuInput('縮毛矯正 180 15000~', { slotMinutes: 10 }),
    { ok: true, name: '縮毛矯正', durationMinutes: 180, priceYen: 15000, priceFrom: true }
  );

  // Name containing spaces: "メンズ カット 45分 4000円"
  assert.deepEqual(
    AdminMenu.parseQuickMenuInput('メンズ カット 45分 4000円', { slotMinutes: 5 }),
    { ok: true, name: 'メンズ カット', durationMinutes: 45, priceYen: 4000, priceFrom: false }
  );
  assert.deepEqual(
    AdminMenu.parseQuickMenuInput('メンズ　カット　45分　4000円', { slotMinutes: 15 }),
    { ok: true, name: 'メンズ カット', durationMinutes: 45, priceYen: 4000, priceFrom: false }
  );
  assert.deepEqual(
    AdminMenu.parseQuickMenuInput('メンズ カット 40分 4000円', { slotMinutes: 10 }),
    { ok: true, name: 'メンズ カット', durationMinutes: 40, priceYen: 4000, priceFrom: false }
  );

  // Not a multiple of slotMinutes
  const badSlot10 = AdminMenu.parseQuickMenuInput('メンズ カット 45分 4000円', { slotMinutes: 10 });
  assert.equal(badSlot10.ok, false);
  assert.equal(badSlot10.error, '10分単位で書いてください');

  const badSlot15 = AdminMenu.parseQuickMenuInput('カット 20分 4000円', { slotMinutes: 15 });
  assert.equal(badSlot15.ok, false);
  assert.equal(badSlot15.error, '15分単位で書いてください');

  // Missing numbers / too few tokens
  for (const raw of ['', '   ', 'カット', 'カット 60分']) {
    const res = AdminMenu.parseQuickMenuInput(raw, { slotMinutes: 10 });
    assert.equal(res.ok, false, `expected failure for "${raw}"`);
    assert.match(res.error, /『名前 時間 料金』の順で書いてください/);
  }

  // Reversed order (price before duration, or duration before name)
  for (const raw of ['カット 4500円 60分', '60分 カット 4500円', 'カット 4500 60']) {
    const res = AdminMenu.parseQuickMenuInput(raw, { slotMinutes: 10 });
    assert.equal(res.ok, false, `expected failure for "${raw}"`);
    assert.match(res.error, /『名前 時間 料金』の順で書いてください/);
  }
});

test('menu overrides: default config.json used initially, saved overrides propagate to /api/menus, /api/availability, AI reception, homepage, and admin business-days', async t => {
  const s = await startServer();
  t.after(s.close);

  // 1) Before any settings save: defaults from config.json are used and changedKeys has no 'menus'
  const st0 = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
  assert.equal(st0.changedKeys.includes('menus'), false);
  assert.equal(st0.effective.menus.length, sample.menus.length);
  const pub0 = (await s.call('/api/menus')).body;
  assert.equal(pub0.menus.some(m => m.id === 'cut' && m.priceYen === 4000), true);
  // Offline menu 'consultation' is not in customer /api/menus
  assert.equal(pub0.menus.some(m => m.id === 'consultation'), false);

  // 2) Add a new menu with priceFrom:true and update 'cut' price from 4000 -> 4500 via settings API
  const nextMenus = [
    ...st0.effective.menus.map(m => (m.id === 'cut' ? { ...m, priceYen: 4500, priceMaxYen: 4500 } : m)),
    {
      id: 'm_straight1',
      name: '縮毛矯正',
      category: 'パーマ',
      description: 'ダメージレス',
      priceYen: 15000,
      priceMaxYen: 15000,
      priceFrom: true,
      durationMinutes: 180,
      online: true,
      hidden: false,
      sortOrder: st0.effective.menus.length + 1
    }
  ];
  const saved = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { menus: nextMenus } }
  });
  assert.equal(saved.status, 200);
  assert.ok(saved.body.settings.changedKeys.includes('menus'));

  // /api/menus reflects updated price and new priceFrom menu
  const pub1 = (await s.call('/api/menus')).body;
  const cut1 = pub1.menus.find(m => m.id === 'cut');
  const str1 = pub1.menus.find(m => m.id === 'm_straight1');
  assert.equal(cut1.priceYen, 4500);
  assert.ok(str1);
  assert.equal(str1.priceYen, 15000);
  assert.equal(str1.priceFrom, true);

  // /api/availability reflects updated price (4500) and new menu (15000, 180min)
  const avCut = (await s.call('/api/availability?menuIds=cut&startDate=2026-12-02&days=1')).body['2026-12-02'];
  assert.equal(avCut.pricing.total.minYen, 4500);
  const avStr = (await s.call('/api/availability?menuIds=m_straight1&startDate=2026-12-02&days=1')).body['2026-12-02'];
  assert.equal(avStr.pricing.total.minYen, 15000);
  assert.equal(avStr.durationMinutes, 180);

  // Homepage reflects updated price and new menu with 〜
  const home1 = (await s.call('/')).body;
  assert.match(home1, /カット.*4,500円/);
  assert.match(home1, /縮毛矯正.*15,000円〜/);

  // AI reception list_menus tool and 「予約する」 button reflect overrides!
  const toolResults = [];
  const fakeClient = {
    beta: {
      messages: {
        async create(req) {
          const lastMsg = req.messages[req.messages.length - 1];
          if (Array.isArray(lastMsg.content) && lastMsg.content[0]?.type === 'tool_result') {
            toolResults.push(JSON.parse(lastMsg.content[0].content));
            return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ご案内しました。' }] };
          }
          return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'list_menus', input: {} }] };
        }
      }
    }
  };
  const reception = createReception({
    service: s.svc,
    store: s.store,
    client: fakeClient,
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    log: { error() {}, warn() {}, info() {} }
  });
  const bookPrompt = await reception.respond({ userId: 'U' + '1'.repeat(32), text: BUTTONS.book, eventId: 'ev-book-1' });
  assert.match(bookPrompt.text, /縮毛矯正/);

  await reception.respond({ userId: 'U' + '2'.repeat(32), text: 'メニューを教えて', eventId: 'ev-list-1' });
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].menus.find(m => m.id === 'cut').price, '4,500円');
  assert.equal(toolResults[0].menus.find(m => m.id === 'm_straight1').price, '15,000円〜');

  // Resetting menus restores config.json defaults
  const resetRes = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: saved.body.revision, resetKeys: ['menus'] }
  });
  assert.equal(resetRes.status, 200);
  assert.equal(resetRes.body.settings.changedKeys.includes('menus'), false);
  const pubReset = (await s.call('/api/menus')).body;
  assert.equal(pubReset.menus.find(m => m.id === 'cut').priceYen, 4000);
  assert.equal(pubReset.menus.some(m => m.id === 'm_straight1'), false);
});

test('hidden menu: excluded from customer /api/menus, AI, homepage, admin new-booking menus; rejected on customer API; existing reservation still displays & reschedules cleanly', async t => {
  const s = await startServer();
  t.after(s.close);

  // Create a booking for 'perm' BEFORE hiding it
  const booked = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(),
      menuIds: ['perm'],
      date: '2026-12-02',
      time: '11:00',
      customer: { name: 'パーマ 太郎', phone: '09012345678' }
    }
  });
  assert.equal(booked.status, 200);
  const resId = booked.body.reservation.id;

  // Hide 'perm' via settings API
  const st0 = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
  const hiddenMenus = st0.effective.menus.map(m => (m.id === 'perm' ? { ...m, hidden: true } : m));
  const saved = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { menus: hiddenMenus } }
  });
  assert.equal(saved.status, 200);

  // 1) Excluded from customer /api/menus, homepage, admin new-booking menus, and AI reception
  const pub = (await s.call('/api/menus')).body;
  assert.equal(pub.menus.some(m => m.id === 'perm'), false);

  const home = (await s.call('/')).body;
  assert.doesNotMatch(home, /<th>パーマ<\/th>/);

  const biz = (await s.call('/api/admin/business-days?from=2026-12-01&to=2026-12-07', { headers: ADMIN_HDR })).body;
  assert.equal(biz.menus.some(m => m.id === 'perm'), false, 'hidden menu must not appear in admin new-booking menus');
  assert.equal(biz.allMenus.some(m => m.id === 'perm' && m.hidden === true), true, 'allMenus retains hidden menu for editing existing reservations');

  const toolResults = [];
  const reception = createReception({
    service: s.svc,
    store: s.store,
    client: {
      beta: {
        messages: {
          async create(req) {
            const last = req.messages[req.messages.length - 1];
            if (Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
              toolResults.push(JSON.parse(last.content[0].content));
              return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }] };
            }
            return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-h', name: 'list_menus', input: {} }] };
          }
        }
      }
    },
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    log: { error() {}, warn() {}, info() {} }
  });
  const bookTxt = await reception.respond({ userId: 'U' + '3'.repeat(32), text: BUTTONS.book, eventId: 'ev-hb-1' });
  assert.doesNotMatch(bookTxt.text, /パーマ/);
  await reception.respond({ userId: 'U' + '4'.repeat(32), text: 'メニュー一覧', eventId: 'ev-hl-1' });
  assert.equal(toolResults[0].menus.some(m => m.id === 'perm'), false);

  // 2) Direct customer API requests specifying hidden menu are rejected with '選べないメニューです'
  const avHidden = await s.call('/api/availability?menuIds=perm&startDate=2026-12-02&days=1');
  assert.equal(avHidden.status, 400);
  assert.equal(avHidden.body.message, '選べないメニューです');

  const bookHidden = await s.call('/api/reservations', {
    method: 'POST',
    body: {
      requestId: rid(),
      menuIds: ['perm'],
      date: '2026-12-03',
      time: '11:00',
      customer: { name: '直接指定 花子', phone: '09012345679' }
    }
  });
  assert.equal(bookHidden.status, 409);
  assert.equal(bookHidden.body.message, '選べないメニューです');

  // 3) Existing reservation still shows cleanly and store reschedule works!
  const listRes = (await s.call('/api/admin/reservations?from=2026-12-01&to=2026-12-07', { headers: ADMIN_HDR })).body;
  const existing = listRes.find(r => r.id === resId);
  assert.ok(existing);
  assert.equal(existing.pricing.items[0].name, 'パーマ');

  const resched = await s.call(`/api/admin/reservations/${resId}/reschedule`, {
    method: 'POST', headers: ADMIN_HDR,
    body: {
      requestId: rid(),
      expectedRevision: existing.revision,
      date: '2026-12-03',
      time: '14:00'
    }
  });
  assert.equal(resched.status, 200);
  assert.equal(resched.body.ok, true);
  assert.equal(resched.body.reservation.start.date, '2026-12-03');
  assert.equal(resched.body.reservation.start.time, '14:00');
  assert.equal(resched.body.reservation.pricing.items[0].name, 'パーマ');
});

test('validation: rules & coupons menu deletion blocked with Japanese error while hiding succeeds; variants preserved; 0 visible and >100 menus rejected', async t => {
  const s = await startServer({
    extraConfig: {
      coupons: [
        {
          id: 'cut_special',
          name: '平日カット割',
          menuIds: ['cut'],
          discountYen: 500
        }
      ]
    }
  });
  t.after(s.close);

  const st0 = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;

  // 1) Deleting a menu referenced by a coupon ('cut') fails with coupon name in Japanese
  const withoutCut = st0.effective.menus.filter(m => m.id !== 'cut');
  const delCouponMenu = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { menus: withoutCut } }
  });
  assert.equal(delCouponMenu.status, 400);
  assert.match(delCouponMenu.body.message, /クーポン「平日カット割」で使われています/);

  // 2) Deleting a menu referenced by rules ('bleach' is in sample exclusions / rules) fails
  const withoutBleach = st0.effective.menus.filter(m => m.id !== 'bleach');
  const delRuleMenu = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { menus: withoutBleach } }
  });
  assert.equal(delRuleMenu.status, 400);
  assert.match(delRuleMenu.body.message, /組み合わせルールで使われています/);

  // 3) Hiding both 'cut' (coupon) and 'bleach' (rules) SUCCEEDS!
  const hiddenRefs = st0.effective.menus.map(m => (m.id === 'cut' || m.id === 'bleach' ? { ...m, hidden: true } : m));
  const hideRes = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { menus: hiddenRefs } }
  });
  assert.equal(hideRes.status, 200);
  assert.equal(hideRes.body.settings.effective.menus.find(m => m.id === 'cut').hidden, true);
  assert.equal(hideRes.body.settings.effective.menus.find(m => m.id === 'bleach').hidden, true);

  // 4) Hiding ALL menus (0 visible) is rejected
  const allHidden = st0.effective.menus.map(m => ({ ...m, hidden: true }));
  const zeroVis = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: hideRes.body.revision, patch: { menus: allHidden } }
  });
  assert.equal(zeroVis.status, 400);
  assert.match(zeroVis.body.message, /お客様が選べるメニューが1つ以上必要です/);

  // 5) Over 100 menus (101) is rejected
  const tooMany = [
    ...st0.effective.menus,
    ...Array.from({ length: 101 - st0.effective.menus.length }, (_, i) => ({
      id: `m_extra_${i}`,
      name: `追加メニュー${i}`,
      category: '',
      description: '',
      priceYen: 1000,
      priceMaxYen: 1000,
      priceFrom: false,
      durationMinutes: 30,
      online: true,
      hidden: false,
      sortOrder: st0.effective.menus.length + i + 1
    }))
  ];
  assert.equal(tooMany.length, 101);
  const over100 = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: hideRes.body.revision, patch: { menus: tooMany } }
  });
  assert.equal(over100.status, 400);
  assert.match(over100.body.message, /最大100件/);

  // 6) Renaming a variants menu ('color') preserves every variant price & duration intact
  const origColor = st0.effective.menus.find(m => m.id === 'color');
  const renamedColorMenus = st0.effective.menus.map(m => (m.id === 'color' ? { ...m, name: 'オーガニックカラー' } : m));
  const varSave = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: hideRes.body.revision, patch: { menus: renamedColorMenus } }
  });
  assert.equal(varSave.status, 200);
  const updatedColor = varSave.body.settings.effective.menus.find(m => m.id === 'color');
  assert.equal(updatedColor.name, 'オーガニックカラー');
  assert.deepEqual(updatedColor.variants, origColor.variants);
});

test('reordering menus & categories via sortOrder propagates identically to /api/menus, AI reception, homepage, and admin business-days', async t => {
  const s = await startServer();
  t.after(s.close);

  const st0 = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
  // Move 'カット' down within its category ('cut' swaps with 'cut_shave'), AND move category 'カラー' up above 'カット'
  let reordered = AdminMenu.moveMenuInCategory(st0.effective.menus, 'cut', 1);
  assert.ok(reordered);
  // First check cut & cut_shave swapped
  const cutGroup1 = AdminMenu.groupVisibleMenus(reordered).groups.find(g => g.category === 'カット').items.map(m => m.id);
  assert.equal(cutGroup1[0], 'cut_shave');
  assert.equal(cutGroup1[1], 'cut');

  // Now move category 'カラー' up so 'カラー' precedes 'カット' (sample order: カット, オプション, カラー -> move カラー up twice)
  reordered = AdminMenu.moveCategory(reordered, 'カラー', -1);
  reordered = AdminMenu.moveCategory(reordered, 'カラー', -1);
  assert.ok(reordered);

  const saved = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { menus: reordered } }
  });
  assert.equal(saved.status, 200);

  // Verify order across all 4 outputs:
  // 1) Customer /api/menus
  const pubIds = (await s.call('/api/menus')).body.menus.map(m => m.id);
  assert.ok(pubIds.indexOf('color') < pubIds.indexOf('cut_shave'), 'カラー category moved above カット in /api/menus');
  assert.ok(pubIds.indexOf('cut_shave') < pubIds.indexOf('cut'), 'cut_shave moved above cut in /api/menus');

  // 2) Admin /api/admin/business-days (new-booking picker choices)
  const adminIds = (await s.call('/api/admin/business-days?from=2026-12-01&to=2026-12-07', { headers: ADMIN_HDR })).body.menus.map(m => m.id);
  assert.ok(adminIds.indexOf('color') < adminIds.indexOf('cut_shave'), 'カラー moved above カット in admin picker');
  assert.ok(adminIds.indexOf('cut_shave') < adminIds.indexOf('cut'), 'cut_shave moved above cut in admin picker');

  // 3) Homepage HTML menu table
  const home = (await s.call('/')).body;
  const menuTable = home.match(/<h2>メニュー<\/h2><table>([\s\S]*?)<\/table>/)[1];
  assert.ok(menuTable.indexOf('カラー') < menuTable.indexOf('カット＋シェービング'), 'カラー appears before カット＋シェービング on homepage');
  assert.ok(menuTable.indexOf('カット＋シェービング') < menuTable.indexOf('<th>カット</th>'), 'カット＋シェービング appears before カット on homepage');

  // 4) AI reception list_menus tool and 「予約する」 button
  const toolResults = [];
  const reception = createReception({
    service: s.svc,
    store: s.store,
    client: {
      beta: {
        messages: {
          async create(req) {
            const last = req.messages[req.messages.length - 1];
            if (Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
              toolResults.push(JSON.parse(last.content[0].content));
              return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }] };
            }
            return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-o', name: 'list_menus', input: {} }] };
          }
        }
      }
    },
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    log: { error() {}, warn() {}, info() {} }
  });
  const bookPrompt = await reception.respond({ userId: 'U' + '5'.repeat(32), text: BUTTONS.book, eventId: 'ev-ord-b' });
  assert.ok(bookPrompt.text.indexOf('カラー') < bookPrompt.text.indexOf('カット＋シェービング'));
  await reception.respond({ userId: 'U' + '6'.repeat(32), text: 'メニューを見せて', eventId: 'ev-ord-l' });
  const aiIds = toolResults[0].menus.map(m => m.id);
  assert.ok(aiIds.indexOf('color') < aiIds.indexOf('cut_shave'));
  assert.ok(aiIds.indexOf('cut_shave') < aiIds.indexOf('cut'));
});

// Minimal DOM harness for verifying admin.html Menu tab UI in both wide (1180px) and mobile (390px)
class FakeTextNode {
  constructor(text) { this.nodeType = 3; this._text = String(text); }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
}
class FakeElement {
  constructor(tagName = 'div', id = '') {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.id = id;
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.type = '';
    this.value = '';
    this.placeholder = '';
    this.dataset = {};
    this.style = {};
    this.attrs = {};
    this.childNodes = [];
    this.options = [];
    this.parentNode = null;
    this.listeners = {};
    this.onclick = null;
    this.scrollTop = 0;
    this.clientHeight = 600;
    this.offsetHeight = 52;
    this.classList = {
      add: (...cls) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach(c => s.add(c)); this.className = [...s].join(' '); },
      remove: (...cls) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach(c => s.delete(c)); this.className = [...s].join(' '); },
      contains: c => this.className.split(/\s+/).filter(Boolean).includes(c)
    };
  }
  get textContent() { return this.childNodes.map(n => n.textContent).join(''); }
  set textContent(v) { this.childNodes = []; const s = v == null ? '' : String(v); if (s !== '') this.childNodes.push(new FakeTextNode(s)); }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      const node = typeof n === 'string' ? new FakeTextNode(n) : n;
      node.parentNode = this;
      this.childNodes.push(node);
      if (this.tagName === 'SELECT' && node.tagName === 'OPTION') this.options.push(node);
    }
  }
  prepend(...nodes) { for (let i = nodes.length - 1; i >= 0; i--) { const node = typeof nodes[i] === 'string' ? new FakeTextNode(nodes[i]) : nodes[i]; node.parentNode = this; this.childNodes.unshift(node); } }
  insertBefore(node, ref) { const i = this.childNodes.indexOf(ref); node.parentNode = this; if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node); }
  remove() { if (!this.parentNode) return; const i = this.parentNode.childNodes.indexOf(this); if (i >= 0) this.parentNode.childNodes.splice(i, 1); this.parentNode = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  dispatchEvent(t, ev = {}) {
    const event = { type: t, target: this, preventDefault() {}, stopPropagation() {}, ...ev };
    if (t === 'click' && typeof this.onclick === 'function') this.onclick(event);
    for (const fn of (this.listeners[t] || [])) fn(event);
  }
  click(ev = {}) { this.dispatchEvent('click', ev); }
  closest() { return null; }
  getBoundingClientRect() { return { top: 0, left: 0, width: 140, height: 600 }; }
  scrollIntoView() {}
  findAll(pred, out = []) {
    for (const c of this.childNodes) { if (c.nodeType !== 1) continue; if (pred(c)) out.push(c); c.findAll(pred, out); }
    return out;
  }
}

async function bootAdminAgainstServer(server, { width = 1180 } = {}) {
  const elements = new Map();
  const knownIds = [
    'pageTitle', 'login', 'loginNotice', 'passwordLoginForm', 'password', 'passwordLoginBtn',
    'tokenLoginForm', 'token', 'tokenLoginBtn', 'adminWorkspace', 'adminNav', 'adminContent',
    'pendingBar', 'notifBar', 'calendarSection', 'prevBtn', 'todayBtn', 'nextBtn', 'periodLabel',
    'viewWeek', 'viewDay', 'addBtn', 'settingsBtn', 'reloadBtn', 'calScroll', 'calGrid',
    'karte', 'k-new', 'k-q', 'k-search', 'k-all', 'k-list', 'k-more', 'k-detail', 'k-name', 'k-info',
    'k-stats', 'k-first-before', 'k-before-save', 'k-add-booking', 'k-merge', 'k-msg',
    'k-profile', 'k-profile-save', 'k-same-day', 'k-upcoming', 'k-past', 'k-notes-wrap', 'k-notes', 'k-delete',
    'settingsSection', 'settingsInlineBody', 'account', 'sessionsList', 'logoutBtn', 'accountMsg',
    'error', 'modalBackdrop', 'modalPanel', 'modalTitle', 'modalClose', 'modalBody'
  ];
  for (const id of knownIds) elements.set(id, new FakeElement('div', id));
  for (const id of ['login', 'adminWorkspace', 'pendingBar', 'notifBar', 'calendarSection', 'karte', 'k-more', 'k-detail', 'k-notes-wrap', 'settingsSection', 'account', 'modalBackdrop']) {
    elements.get(id).hidden = true;
  }
  const navButtons = AdminLayout.NAV_ITEMS.map(item => {
    const b = new FakeElement('button', item.id === 'karte' ? 'navKarteBtn' : '');
    b.type = 'button';
    b.className = 'admin-nav-btn';
    b.dataset.section = item.id;
    b.textContent = item.label;
    if (b.id) elements.set(b.id, b);
    elements.get('adminNav').append(b);
    return b;
  });
  const body = new FakeElement('body');
  const document = {
    title: '', body,
    getElementById: id => elements.get(id) || null,
    querySelectorAll: sel => sel === '#adminNav .admin-nav-btn' ? navButtons : [],
    createElement: tag => new FakeElement(tag),
    createTextNode: txt => new FakeTextNode(txt),
    addEventListener: () => {}
  };
  const liveFetch = (url, opts = {}) => fetch(server.base + url, {
    ...opts,
    headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + ADMIN_TOKEN }
  });
  const storageMap = new Map();
  const sandbox = {
    console, Date, Intl, URLSearchParams, Math, Number, String, Array, Object, Set, Map, Promise, Error,
    encodeURIComponent, parseFloat,
    Option: (t, v) => { const o = new FakeElement('option'); o.textContent = t; o.value = v !== undefined ? String(v) : String(t); return o; },
    crypto: { randomUUID: () => 'uuid-menu-ui' },
    document,
    window: { innerWidth: width, matchMedia: q => ({ matches: width >= Number(String(q).match(/min-width:\s*(\d+)px/)?.[1] || 9999) }), addEventListener() {} },
    location: { hash: '' },
    sessionStorage: { getItem: k => storageMap.get(k) ?? null, setItem: (k, v) => storageMap.set(k, String(v)), removeItem: k => storageMap.delete(k) },
    fetch: liveFetch,
    AdminTime, AdminLayout, AdminMenu, AdminSettingsId,
    setTimeout, clearTimeout
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(ADMIN_LAYOUT_PATH, 'utf8'), sandbox);
  vm.runInNewContext(ADMIN_SCRIPT, sandbox);
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 5)); };
  await flush();
  return { $: id => elements.get(id), navButtons, flush };
}

test('admin.html Menu tab UI (wide & mobile): tab order, quick-add, reorder disabled states & save, variants edit, hide/restore, Current tab, and /admin-menu.js serving', async t => {
  // Static safety & /admin-menu.js check
  const menuJs = fs.readFileSync(ADMIN_MENU_PATH, 'utf8');
  assert.doesNotThrow(() => new vm.Script(menuJs));
  assert.doesNotMatch(menuJs, /\binnerHTML\b/);
  assert.doesNotMatch(menuJs, /\b(window\.)?(confirm|alert)\s*\(/);
  assert.doesNotMatch(menuJs, /https?:\/\//);
  assert.match(ADMIN_HTML, /<script src="admin-menu\.js"><\/script>/);
  assert.match(ADMIN_HTML, /\.btn-reorder\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/);

  const s = await startServer();
  t.after(s.close);

  const resJs = await fetch(s.base + '/admin-menu.js');
  assert.equal(resJs.status, 200);
  assert.match(resJs.headers.get('content-type') || '', /javascript/);

  for (const width of [1180, 390]) {
    // Reset overrides cleanly between wide and mobile runs
    const curSt = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
    if (curSt.changedKeys.length) {
      await s.call('/api/admin/settings', { method: 'POST', headers: ADMIN_HDR, body: { expectedRevision: curSt.revision, resetAll: true } });
    }

    const env = await bootAdminAgainstServer(s, { width });
    let container;
    if (width >= 900) {
      env.navButtons.find(b => b.dataset.section === 'settings').click();
      await env.flush();
      container = env.$('settingsInlineBody');
    } else {
      env.$('settingsBtn').click();
      await env.flush();
      container = env.$('modalBody');
    }

    // 1) Tab order: 'メニュー' is first, immediately before '受付ルール'
    const tabBar = container.findAll(n => n.classList.contains('settings-tabs'))[0];
    const labels = tabBar.childNodes.map(b => b.textContent);
    assert.equal(labels[0], 'メニュー');
    assert.equal(labels[1], '受付ルール');
    assert.equal(tabBar.childNodes[0].getAttribute('aria-pressed'), 'true');

    // Menu IDs must NOT be displayed in the Menu tab
    assert.doesNotMatch(container.textContent, /cut_shave|head_spa/);

    // 2) First item ↑ and last item ↓ are disabled; first category ↑ and last category ↓ are disabled
    const catUpBtns = container.findAll(n => n.tagName === 'BUTTON' && /カテゴリを上に移動$/.test(n.getAttribute('aria-label') || ''));
    const catDownBtns = container.findAll(n => n.tagName === 'BUTTON' && /カテゴリを下に移動$/.test(n.getAttribute('aria-label') || ''));
    assert.equal(catUpBtns[0].disabled, true, 'first category ↑ must be disabled');
    assert.equal(catDownBtns[catDownBtns.length - 1].disabled, true, 'last category ↓ must be disabled');

    const cutUp = container.findAll(n => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'カットを上に移動')[0];
    const cutDown = container.findAll(n => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'カットを下に移動')[0];
    assert.equal(cutUp.disabled, true, 'first item ↑ in カット must be disabled');
    assert.equal(cutDown.disabled, false);

    // Click ↓ on 'カット' -> swaps with 'カット＋シェービング' and persists immediately
    cutDown.click();
    await env.flush();
    assert.match(container.textContent, /「カット」の順番を変更しました/);
    const pubAfterDown = (await s.call('/api/menus')).body.menus.map(m => m.id);
    assert.ok(pubAfterDown.indexOf('cut_shave') < pubAfterDown.indexOf('cut'));

    // Click ↑ on 'オプション' category -> moves オプション above カット
    const optCatUp = container.findAll(n => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'オプションカテゴリを上に移動')[0];
    assert.ok(optCatUp && !optCatUp.disabled);
    optCatUp.click();
    await env.flush();
    assert.match(container.textContent, /カテゴリ「オプション」の順番を変更しました/);
    const pubAfterCatUp = (await s.call('/api/menus')).body.menus.map(m => m.id);
    assert.ok(pubAfterCatUp.indexOf('shave') < pubAfterCatUp.indexOf('cut_shave'));

    // 3) Quick-add: type "トリートメント 30分 3500円" -> preview -> click 追加 -> saved!
    const quickIn = container.findAll(n => n.tagName === 'INPUT' && n.placeholder === 'カット 60分 4500円')[0];
    const quickAddBtn = container.findAll(n => n.tagName === 'BUTTON' && n.textContent === '追加')[0];
    assert.ok(quickIn && quickAddBtn);
    assert.equal(quickAddBtn.disabled, true);

    quickIn.value = 'トリートメント 30分 3500円';
    quickIn.dispatchEvent('input');
    assert.match(container.textContent, /トリートメント／30分／3,500円 で追加します/);
    assert.equal(quickAddBtn.disabled, false);

    quickAddBtn.click();
    await env.flush();
    assert.match(container.textContent, /「トリートメント」を追加しました/);
    assert.match(container.textContent, /トリートメント　30分　3,500円/);

    // 4) Edit variants menu ('カラー') -> shows note, rename & save -> variants preserved!
    const colorCard = container.findAll(n => n.classList.contains('settings-sched-card') && n.textContent.includes('カラー') && n.textContent.includes('種類（長さなど）ごとの料金は、最初の設定でだけ変えられます'))[0];
    assert.ok(colorCard);
    colorCard.findAll(n => n.tagName === 'BUTTON' && n.textContent === '編集')[0].click();
    const editNameIn = colorCard.findAll(n => n.tagName === 'INPUT' && n.type === 'text')[0];
    editNameIn.value = 'ツヤカラー';
    colorCard.findAll(n => n.tagName === 'BUTTON' && n.textContent === '保存')[0].click();
    await env.flush();
    assert.match(container.textContent, /「ツヤカラー」を保存しました/);
    const stAfterColor = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;
    assert.deepEqual(
      stAfterColor.effective.menus.find(m => m.id === 'color').variants,
      stAfterColor.defaults.menus.find(m => m.id === 'color').variants
    );

    // 5) Hide 'パーマ' via inline confirm -> moves to 非表示のメニュー -> restore brings it back
    const permCard = container.findAll(n => n.classList.contains('settings-sched-card') && n.textContent.includes('パーマ　120分'))[0];
    assert.ok(permCard);
    permCard.findAll(n => n.tagName === 'BUTTON' && n.textContent === '非表示')[0].click();
    permCard.findAll(n => n.tagName === 'BUTTON' && n.textContent === '非表示にする')[0].click();
    await env.flush();
    assert.match(container.textContent, /非表示のメニュー（1件）/);

    const restoreBtn = container.findAll(n => n.tagName === 'BUTTON' && n.textContent === '表示に戻す')[0];
    assert.ok(restoreBtn);
    restoreBtn.click();
    await env.flush();
    assert.match(container.textContent, /「パーマ」を表示に戻しました/);
    assert.doesNotMatch(container.textContent, /非表示のメニュー/);

    // 6) 「現在の設定値」タブ shows メニュー row
    const curTabBtn = tabBar.childNodes.find(b => b.textContent === '現在の設定値');
    curTabBtn.click();
    await env.flush();
    assert.match(container.textContent, /メニュー/);
    assert.match(container.textContent, /画面で変更済み/);
  }
});

test('config.json updates after UI menu override: newly added menu + coupon works without crashing, menu-only addition appears in /api/menus, and pruneMatchingDefaults compares merged menus', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-redeploy-'));
  const dataFile = path.join(dir, 'data.json');
  const baseCfg = {
    ...sample,
    features: { ...(sample.features || {}), homepage: true },
    site: { ...(sample.site || {}), ...SITE }
  };

  // Step 1: Boot server #1 with baseCfg and save a menu override via API (cut 4000 -> 4500), persisted to dataFile
  const app1 = createApp({
    env: {
      CANCEL_SECRET: 'm'.repeat(40),
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      SALON_CONFIG: tmpConfig(baseCfg),
      DATA_FILE: dataFile
    },
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    log: { error() {}, warn() {}, info() {} }
  });
  await new Promise(r => app1.server.listen(0, '127.0.0.1', r));
  const base0 = 'http://127.0.0.1:' + app1.server.address().port;
  const st0 = await (await fetch(base0 + '/api/admin/settings', { headers: ADMIN_HDR })).json();
  const editedMenus = st0.effective.menus.map(m => (m.id === 'cut' ? { ...m, priceYen: 4500, priceMaxYen: 4500 } : m));
  const saved = await (await fetch(base0 + '/api/admin/settings', {
    method: 'POST',
    headers: { ...ADMIN_HDR, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedRevision: st0.revision, patch: { menus: editedMenus } })
  })).json();
  assert.equal(saved.ok, true);
  const ovDoc = await app1.store.get('settings/overrides');
  await new Promise(r => app1.server.close(r));

  // Step 2: Owner edits my-salon.json to add a new menu 'newm' AND a coupon 'spa_wari' referencing 'newm', then redeploys
  const updatedCfgWithCoupon = {
    ...baseCfg,
    menus: [
      ...baseCfg.menus,
      { id: 'newm', name: '極上スパ', category: 'ケア', priceYen: 5000, durationMinutes: 40 }
    ],
    coupons: [
      { id: 'spa_wari', name: 'スパ割', menuIds: ['newm'], discountYen: 1000 }
    ]
  };

  // applyConfigOverrides directly must NOT throw and must append 'newm' at the end with continuing sortOrder
  const effDirect = applyConfigOverrides(updatedCfgWithCoupon, ovDoc.data.values);
  assert.equal(effDirect.menus.has('newm'), true);
  assert.equal(effDirect.menus.get('cut').priceYen, 4500);
  const maxOvOrder = Math.max(...ovDoc.data.values.menus.map(m => m.sortOrder));
  assert.equal(effDirect.menus.get('newm').sortOrder, maxOvOrder + 1);
  assert.equal(effDirect.coupons.has('spa_wari'), true);

  // Full server #2 booted against the SAME dataFile with updatedCfgWithCoupon
  const appWithCoupon = createApp({
    env: {
      CANCEL_SECRET: 'm'.repeat(40),
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      SALON_CONFIG: tmpConfig(updatedCfgWithCoupon),
      DATA_FILE: dataFile
    },
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    log: { error() {}, warn() {}, info() {} }
  });
  await new Promise(r => appWithCoupon.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => appWithCoupon.server.close(r)));
  const base1 = 'http://127.0.0.1:' + appWithCoupon.server.address().port;

  const pubMenus = await (await fetch(base1 + '/api/menus')).json();
  assert.equal(pubMenus.menus[pubMenus.menus.length - 1].id, 'newm');
  assert.equal(pubMenus.menus.find(m => m.id === 'cut').priceYen, 4500);
  assert.equal(pubMenus.coupons.some(c => c.id === 'spa_wari'), true);

  // Availability & booking with the new menu + coupon work!
  const av = await (await fetch(base1 + '/api/availability?menuIds=newm&couponId=spa_wari&startDate=2026-12-02&days=1')).json();
  assert.equal(av['2026-12-02'].pricing.total.minYen, 4000);
  assert.equal(av['2026-12-02'].pricing.coupon.id, 'spa_wari');

  const booked = await (await fetch(base1 + '/api/reservations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: rid(),
      menuIds: ['newm'],
      couponId: 'spa_wari',
      date: '2026-12-02',
      time: '11:00',
      customer: { name: 'スパ 花子', phone: '09012345678' }
    })
  })).json();
  assert.equal(booked.ok, true);
  assert.equal(booked.reservation.pricing.total.minYen, 4000);

  // Step 3: Menu-only addition in my-salon.json (no coupon) also shows up in /api/menus & homepage
  const updatedCfgMenuOnly = {
    ...baseCfg,
    menus: [
      ...baseCfg.menus,
      { id: 'new_only', name: '前髪カット', category: 'カット', priceYen: 1100, durationMinutes: 20 }
    ]
  };
  const appMenuOnly = createApp({
    env: {
      CANCEL_SECRET: 'm'.repeat(40),
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      SALON_CONFIG: tmpConfig(updatedCfgMenuOnly),
      DATA_FILE: dataFile
    },
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    log: { error() {}, warn() {}, info() {} }
  });
  await new Promise(r => appMenuOnly.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => appMenuOnly.server.close(r)));
  const base2 = 'http://127.0.0.1:' + appMenuOnly.server.address().port;

  const pub2 = await (await fetch(base2 + '/api/menus')).json();
  assert.equal(pub2.menus.some(m => m.id === 'new_only' && m.priceYen === 1100), true);
  assert.equal(pub2.menus.find(m => m.id === 'cut').priceYen, 4500);
  assert.equal(pub2.menus[pub2.menus.length - 1].id, 'new_only');
  const home2 = await (await fetch(base2 + '/')).text();
  assert.match(home2, /前髪カット/);

  // Step 4: pruneMatchingDefaults compares merged menus against config defaults
  const curSt = await appMenuOnly.svc.getSettings(STAFF);
  // Restore 'cut' back to 4000 (matching config.json) without explicitly listing 'new_only'
  const backToDefaultMinusNew = curSt.overrides.menus.map(m => (m.id === 'cut' ? { ...m, priceYen: 4000, priceMaxYen: 4000 } : m));
  const pruned = await appMenuOnly.svc.updateSettings({ expectedRevision: curSt.revision, patch: { menus: backToDefaultMinusNew } }, STAFF);
  assert.equal(pruned.ok, true);
  assert.equal(pruned.settings.changedKeys.includes('menus'), false, 'merged menus equal config defaults so override is pruned');
});

test('config.json backward compatibility: unknown keys (memo) and legacy values pass normalizeConfig, while admin UI saves reject them', async t => {
  const legacyCfg = {
    ...sample,
    menus: [
      {
        id: 'cut',
        name: 'あ'.repeat(45),
        category: 'カ'.repeat(25),
        description: '説'.repeat(250),
        priceYen: 1500000,
        durationMinutes: 660,
        memo: '店長用メモ（未知キー）'
      },
      ...sample.menus.slice(1)
    ]
  };

  // normalizeConfig succeeds and silently drops unknown key 'memo'
  const normalized = normalizeConfig(legacyCfg);
  assert.equal(normalized.menus.get('cut').name, 'あ'.repeat(45));
  assert.equal(normalized.menus.get('cut').priceYen, 1500000);
  assert.equal(normalized.menus.get('cut').durationMinutes, 660);
  assert.equal('memo' in normalized.menus.get('cut'), false);

  // Admin UI save (POST /api/admin/settings) rejects unknown key 'memo' and UI caps
  const s = await startServer();
  t.after(s.close);
  const st0 = (await s.call('/api/admin/settings', { headers: ADMIN_HDR })).body;

  const withMemo = st0.effective.menus.map(m => (m.id === 'cut' ? { ...m, memo: 'bad' } : m));
  const resMemo = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { menus: withMemo } }
  });
  assert.equal(resMemo.status, 400);
  assert.match(resMemo.body.message, /menus\.cut\.memo/);

  const withLongName = st0.effective.menus.map(m => (m.id === 'cut' ? { ...m, name: 'あ'.repeat(41) } : m));
  const resLongName = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { menus: withLongName } }
  });
  assert.equal(resLongName.status, 400);
  assert.match(resLongName.body.message, /1〜40文字/);

  const withOverPrice = st0.effective.menus.map(m => (m.id === 'cut' ? { ...m, priceYen: 1000001, priceMaxYen: 1000001 } : m));
  const resOverPrice = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { menus: withOverPrice } }
  });
  assert.equal(resOverPrice.status, 400);
  assert.match(resOverPrice.body.message, /1,000,000円/);

  const withOverDur = st0.effective.menus.map(m => (m.id === 'cut' ? { ...m, durationMinutes: 610 } : m));
  const resOverDur = await s.call('/api/admin/settings', {
    method: 'POST', headers: ADMIN_HDR,
    body: { expectedRevision: st0.revision, patch: { menus: withOverDur } }
  });
  assert.equal(resOverDur.status, 400);
  assert.match(resOverDur.body.message, /1〜600分/);
});
