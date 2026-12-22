'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { build, demoConfig } = require('../scripts/build-demo.cjs');
const { renderHomepage } = require('../examples/line-booking/homepage.cjs');
const { normalizeConfig } = require('../src/index.cjs');

const out = build(fs.mkdtempSync(path.join(os.tmpdir(), 'demo-')));
const file = f => fs.readFileSync(path.join(out, f), 'utf8');

test('demo: entry page shows LINE (green, opens nothing), WEB and phone, and the made-up shop', () => {
  const html = file('index.html');
  assert.match(html, /テストヘア/);
  assert.match(html, /架空県架空町1234番地/);
  assert.match(html, /000-0000-0001/);
  assert.match(html, /ご予約は、下のLINE・WEB・お電話からお願いいたします。/);
  assert.match(html, /class="btn line" href="#" id="demoLine"/);
  assert.doesNotMatch(html, /準備中\）/);
  assert.match(html, /href="booking\.html"/);
  assert.ok(html.indexOf('LINEからのご予約') < html.indexOf('WEBからのご予約') && html.indexOf('WEBからのご予約') < html.indexOf('お電話でのご予約'));
  assert.match(html, /AI受付（LINEのトーク）の様子/);
  assert.doesNotMatch(html, /liff\.line\.me/);
});

test('demo: booking page is the real page with the in-browser engine', () => {
  const html = file('booking.html');
  assert.match(html, /demo-engine\.js/);
  assert.doesNotMatch(html, /src="\/config\.js"/);
  assert.match(html, /デモなので、実際には予約されません/);
  assert.strictEqual(file('app.js'), fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/app.js'), 'utf8'));
});

test('demo: bundled engine answers menus and availability, and never saves a booking', async () => {
  const calls = [];
  const window = { crypto: { randomUUID: () => crypto.randomUUID() }, fetch: async u => { calls.push(u); return new Response('x'); } };
  const ctx = vm.createContext({ window, document: { addEventListener() {}, getElementById() {} }, location: { href: 'https://example.github.io/salon-booking-engine/booking.html' },
    TextEncoder, URL, Response, Intl, Date, Math, JSON, Promise, console });
  const html = file('booking.html');
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], ctx);
  vm.runInContext(file('demo-engine.js'), ctx);
  const menus = await (await window.fetch('/api/menus')).json();
  assert.ok(menus.menus.some(m => m.id === 'cut'));
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
  const week = await (await window.fetch(`/salon-booking-engine/api/availability?menuIds=cut&startDate=${today}&days=7`)).json();
  assert.strictEqual(Object.keys(week).length, 7);
  const post = await window.fetch('/api/reservations', { method: 'POST', body: '{}' });
  assert.strictEqual(post.status, 404);
  assert.deepStrictEqual(calls, []);
});

test('demo: sha256 in the bundle matches node:crypto', () => {
  const ctx = vm.createContext({ window: {}, TextEncoder });
  vm.runInContext(file('demo-engine.js').split('window.__demoRequire = load;')[0] + 'window.__demoRequire = load; window.h = load("node:crypto");})();', ctx);
  for (const s of ['', 'abc', 'テストヘア'.repeat(20)]) {
    assert.strictEqual(ctx.window.h.createHash('sha256').update(s).digest('hex'), crypto.createHash('sha256').update(s).digest('hex'));
  }
});

test('demo: rich menu maker and the bundled images are published under richmenu/', () => {
  assert.ok(fs.existsSync(path.join(out, 'richmenu', 'index.html')));
  assert.ok(fs.existsSync(path.join(out, 'richmenu', 'richmenu-large-2buttons-green.png')));
});

test('demo: AI reception section shows only existing shots (04, 05, 06) without placeholders or 01-buttons', () => {
  const html = file('index.html');
  assert.doesNotMatch(html, /スクショ準備中/);
  assert.doesNotMatch(html, /shot-todo/);
  assert.doesNotMatch(html, /01-buttons\.png/);
  assert.ok(!fs.existsSync(path.join(out, 'ai-reception', '01-buttons.png')));
  for (const f of ['04-check.png', '05-change.png', '06-cancel.png']) {
    assert.match(html, new RegExp(`<img src="ai-reception/${f.replace('.', '\\.')}"`));
    assert.ok(fs.existsSync(path.join(out, 'ai-reception', f)));
  }
  for (const f of ['02-ask.png', '03-book.png', '07-owner.png']) {
    assert.doesNotMatch(html, new RegExp(f.replace('.', '\\.')));
  }
  assert.strictEqual((html.match(/<figure>/g) || []).length, 3);
});

test('demo: AI reception section is omitted when no shot PNGs exist', () => {
  const tmpShots = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-shots-empty-'));
  fs.writeFileSync(path.join(tmpShots, 'shots.json'), JSON.stringify([{ file: '02-ask.png', caption: '空き確認' }]));
  const emptyOut = build(fs.mkdtempSync(path.join(os.tmpdir(), 'demo-empty-')), { shotsDir: tmpShots });
  try {
    const html = fs.readFileSync(path.join(emptyOut, 'index.html'), 'utf8');
    assert.doesNotMatch(html, /AI受付（LINEのトーク）の様子/);
    assert.doesNotMatch(html, /<div class="demo-shots">/);
    assert.doesNotMatch(html, /空き確認/);
    assert.ok(!fs.existsSync(path.join(emptyOut, 'ai-reception')));
  } finally {
    fs.rmSync(tmpShots, { recursive: true, force: true });
    fs.rmSync(emptyOut, { recursive: true, force: true });
  }
});


test('demo: admin page is built with banner, demo-engine.js and admin-*.js helpers', () => {
  const html = file('admin.html');
  assert.match(html, /demo-engine\.js/);
  assert.match(html, /デモ（架空の店です）　変更はこの画面の中だけで、再読み込みすると元に戻ります/);
  assert.match(html, /id="demoLineSent"[^>]*>デモなので実際には送っていません/);
  for (const f of ['admin-time.js', 'admin-layout.js', 'admin-menu.js', 'admin-settings-id.js']) {
    assert.strictEqual(file(f), fs.readFileSync(path.join(__dirname, '../examples/line-booking/public', f), 'utf8'));
  }
});

test('demo: entry page links to admin.html, while real homepage.cjs does not', () => {
  const html = file('index.html');
  assert.match(html, /<h2>お店側の画面（店舗画面）<\/h2>/);
  assert.match(html, /空いている時間を押すと予約登録、カルテからお客様にLINEを送る、なども試せます（送信はされません）。/);
  assert.match(html, /href="admin\.html">店舗画面を開く<\/a>/);
  assert.ok(html.indexOf('お店側の画面（店舗画面）') < html.indexOf('<footer>'));

  const realHome = renderHomepage(normalizeConfig(demoConfig()), { bookingPath: '/booking.html' });
  assert.doesNotMatch(realHome, /admin\.html/);
  assert.doesNotMatch(realHome, /店舗画面を開く/);
  assert.doesNotMatch(realHome, /カルテからお客様にLINEを送る/);
});

test('demo: admin runtime answers /api/admin/* in memory with fake data and zero outbound fetch', async () => {
  const calls = [];
  const makeRuntime = (pageFile, pageUrl) => {
    const demoLineSent = { hidden: true };
    const window = {
      crypto: { randomUUID: () => crypto.randomUUID() },
      fetch: async u => { calls.push(u); return new Response('x'); }
    };
    const ctx = vm.createContext({
      window,
      document: { addEventListener() {}, getElementById: id => (id === 'demoLineSent' ? demoLineSent : null) },
      location: { href: pageUrl },
      TextEncoder, URL, Response, Intl, Date, Math, JSON, Promise, console
    });
    const html = file(pageFile);
    vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], ctx);
    vm.runInContext(file('demo-engine.js'), ctx);
    return { window, demoLineSent };
  };

  const { window: adminWin, demoLineSent } = makeRuntime('admin.html', 'https://salon-booking-oss.github.io/salon-booking-engine/admin.html');
  const { window: bookingWin } = makeRuntime('booking.html', 'https://salon-booking-oss.github.io/salon-booking-engine/booking.html');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
  const addDays = (iso, n) => {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + n));
    return dt.toISOString().slice(0, 10);
  };

  // Booking page and admin page share the exact same seeded occupancy.
  const [bookingAvail, adminAvail] = await Promise.all([
    (await bookingWin.fetch(`/salon-booking-engine/api/availability?menuIds=cut&startDate=${today}&days=7`)).json(),
    (await adminWin.fetch(`/salon-booking-engine/api/availability?menuIds=cut&startDate=${today}&days=7`)).json()
  ]);
  assert.deepStrictEqual(bookingAvail, adminAvail);

  // Login mode, features, sessions, notifications, logout, backup, scheduled
  const loginMode = await (await adminWin.fetch('/api/admin/login-mode')).json();
  assert.strictEqual(loginMode.passwordEnabled, false);

  const features = await (await adminWin.fetch('/api/admin/features')).json();
  assert.strictEqual(features.karte, true);
  assert.strictEqual(features.lineMessage, true);
  assert.strictEqual(features.aiReception, false);
  assert.strictEqual(features.aiReceptionRunning, false);

  const sessions = await (await adminWin.fetch('/api/admin/sessions')).json();
  assert.strictEqual(sessions.length, 1);
  assert.strictEqual(sessions[0].label, 'この端末（デモ）');
  assert.strictEqual(sessions[0].current, true);
  const revokeRes = await (await adminWin.fetch('/api/admin/sessions/demo-session/revoke', { method: 'POST', body: '{}' })).json();
  assert.strictEqual(revokeRes.ok, true);

  const notifs = await (await adminWin.fetch('/api/admin/notifications?status=open')).json();
  assert.deepStrictEqual(notifs, []);
  assert.strictEqual((await (await adminWin.fetch('/api/admin/notifications/n1/resend', { method: 'POST', body: '{}' })).json()).ok, true);
  assert.strictEqual((await (await adminWin.fetch('/api/admin/notifications/n1/dismiss', { method: 'POST', body: '{}' })).json()).ok, true);

  const logoutRes = await adminWin.fetch('/api/admin/logout', { method: 'POST', body: '{}' });
  assert.strictEqual(logoutRes.ok, false);
  assert.match((await logoutRes.json()).message, /デモなのでこの操作はできません/);

  const backupRes = await adminWin.fetch('/api/admin/backup');
  assert.strictEqual(backupRes.ok, false);
  assert.match((await backupRes.json()).message, /デモなのでこの操作はできません/);

  assert.strictEqual((await (await adminWin.fetch('/api/admin/auto-confirm', { method: 'POST', body: '{}' })).json()).ok, true);
  assert.strictEqual((await (await adminWin.fetch('/api/admin/run-scheduled', { method: 'POST', body: '{}' })).json()).ok, true);

  // Seeded reservations: multiple clearly fake names, 000-prefixed phones, example.com-only emails, pending & block
  const from = addDays(today, -14);
  const to = addDays(today, 30);
  const reservations = await (await adminWin.fetch(`/api/admin/reservations?from=${from}&to=${to}`)).json();
  assert.ok(reservations.length > 10, 'expected seeded reservations');
  const customerReservations = reservations.filter(r => r.kind === 'reservation');
  const names = new Set(customerReservations.map(r => r.customer.name));
  assert.ok(names.size >= 5, `expected multiple fake customer names, got ${names.size}`);
  for (const r of customerReservations) {
    assert.match(r.customer.name, /^(架空|試験|見本)\s/, `name must be clearly fake: ${r.customer.name}`);
    assert.match(r.customer.phone, /^000\d{7,8}$/, `phone must start with 000: ${r.customer.phone}`);
    if (r.customer.email) {
      assert.match(r.customer.email, /@example\.com$/, `email must be example.com: ${r.customer.email}`);
    }
  }
  assert.ok(reservations.some(r => r.status === 'pending'), 'expected a seeded pending reservation');
  assert.ok(reservations.some(r => r.kind === 'block'), 'expected a seeded personal block');

  // Seeded customers (karte): non-empty, with profile notes, past visit records, realistic spacing,
  // mixed LINE-linked / unlinked customers, and past LINE message history.
  const customers = await (await adminWin.fetch('/api/admin/customers')).json();
  assert.ok(customers.length >= 12, `expected seeded customers, got ${customers.length}`);
  const linkedCustomers = customers.filter(c => c.line);
  const unlinkedCustomers = customers.filter(c => !c.line);
  assert.ok(linkedCustomers.length >= 1, 'expected at least one LINE-linked customer');
  assert.ok(unlinkedCustomers.length >= 1, 'expected at least one non-LINE customer');
  const ninetyDaysAgo = addDays(today, -90);
  let hasProfileNote = false;
  let hasVisitRecord = false;
  let hasPastOlderThan90Days = false;
  let hasSeededLineMessage = false;
  for (const c of customers) {
    assert.match(c.name, /^(架空|試験|見本)\s/, `customer name must be clearly fake: ${c.name}`);
    assert.match(c.phone, /^000\d{7,8}$/, `customer phone must start with 000: ${c.phone}`);
    const detail = await (await adminWin.fetch(`/api/admin/customers/${c.id}`)).json();
    if (detail.profileNote) hasProfileNote = true;
    if (detail.visitRecords && Object.keys(detail.visitRecords).length > 0) hasVisitRecord = true;
    if (Array.isArray(detail.lineMessages) && detail.lineMessages.length > 0) hasSeededLineMessage = true;
    assert.ok(detail.upcoming.length <= 2, `${c.name} has too many upcoming bookings: ${detail.upcoming.length}`);
    const allDates = [...detail.past, ...detail.upcoming].map(r => r.date);
    assert.strictEqual(new Set(allDates).size, allDates.length, `${c.name} has duplicate bookings on the same day`);
    if (detail.past.some(r => r.date <= ninetyDaysAgo)) hasPastOlderThan90Days = true;
  }
  assert.ok(hasProfileNote, 'expected at least one seeded customer profile note');
  assert.ok(hasVisitRecord, 'expected at least one seeded past visit record');
  assert.ok(hasPastOlderThan90Days, 'expected past visits older than 90 days');
  assert.ok(hasSeededLineMessage, 'expected at least one customer with seeded past LINE message history');

  // POST /api/admin/customers/:id/line-message records in memory without outbound fetch and toggles demo notice
  const lineTarget = linkedCustomers[0];
  const beforeLineDetail = await (await adminWin.fetch(`/api/admin/customers/${lineTarget.id}`)).json();
  assert.strictEqual(demoLineSent.hidden, true);
  const beforeMsgCount = (beforeLineDetail.lineMessages || []).length;
  const lineSendRes = await (await adminWin.fetch(`/api/admin/customers/${lineTarget.id}/line-message`, {
    method: 'POST',
    body: JSON.stringify({ text: 'デモ送信テストです。次回もお待ちしております。', requestId: 'demo-line-msg-test-1' })
  })).json();
  assert.strictEqual(lineSendRes.ok, true);
  assert.strictEqual(lineSendRes.sent, true);
  assert.strictEqual(demoLineSent.hidden, false);
  const afterLineDetail = await (await adminWin.fetch(`/api/admin/customers/${lineTarget.id}`)).json();
  assert.strictEqual(afterLineDetail.lineMessages.length, beforeMsgCount + 1);
  assert.strictEqual(afterLineDetail.lineMessages[0].text, 'デモ送信テストです。次回もお待ちしております。');
  assert.strictEqual(afterLineDetail.lineMessages[0].ok, true);
  assert.strictEqual(demoLineSent.hidden, false);
  // Switching to another customer hides the demo sent notice again
  await adminWin.fetch(`/api/admin/customers/${unlinkedCustomers[0].id}`);
  assert.strictEqual(demoLineSent.hidden, true);

  // Business-days metadata
  const biz = await (await adminWin.fetch(`/api/admin/business-days?from=${today}&to=${addDays(today, 6)}`)).json();
  assert.strictEqual(biz.salonName, 'テストヘア');
  assert.strictEqual(Object.keys(biz.days).length, 7);
  assert.ok(biz.menus.some(m => m.id === 'cut'));

  // Settings GET & in-memory POST (and AI reception cannot be enabled)
  const settings = await (await adminWin.fetch('/api/admin/settings')).json();
  assert.deepStrictEqual(settings.backupInfo, { lastDownloadedAt: null });
  assert.strictEqual(settings.aiAvailability.available, false);
  assert.deepStrictEqual(settings.channelStatus, {
    customerEmailReady: false,
    customerLineReady: false,
    ownerEmailReady: false,
    ownerLineReady: false
  });
  const saveSettingsRes = await (await adminWin.fetch('/api/admin/settings', {
    method: 'POST',
    body: JSON.stringify({ patch: { booking: { maxDaysAhead: 45 } }, expectedRevision: settings.revision })
  })).json();
  assert.strictEqual(saveSettingsRes.ok, true);
  assert.strictEqual(saveSettingsRes.settings.effective.booking.maxDaysAhead, 45);
  const enableAiRes = await (await adminWin.fetch('/api/admin/settings', {
    method: 'POST',
    body: JSON.stringify({ patch: { features: { aiReception: true } }, expectedRevision: saveSettingsRes.revision })
  })).json();
  assert.strictEqual(enableAiRes.ok, false);
  assert.strictEqual(enableAiRes.code, 'ai_not_available');

  // Creating a reservation via POST /api/admin/reservations reflects in subsequent GET (in memory)
  const targetDate = addDays(today, 20);
  const created = await (await adminWin.fetch('/api/admin/reservations', {
    method: 'POST',
    body: JSON.stringify({
      requestId: 'demo-test-add-1',
      menuIds: ['cut'],
      date: targetDate,
      time: '10:30',
      force: true,
      customer: { name: '見本 テスト', phone: '00099990001' }
    })
  })).json();
  assert.strictEqual(created.ok, true);
  const afterList = await (await adminWin.fetch(`/api/admin/reservations?from=${targetDate}&to=${targetDate}`)).json();
  assert.ok(afterList.some(r => r.id === created.reservation.id && r.customer.name === '見本 テスト'));

  // Zero outbound network calls
  assert.deepStrictEqual(calls, []);
});
