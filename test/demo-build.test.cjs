'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { build } = require('../scripts/build-demo.cjs');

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
