'use strict';
// Builds the static demo for GitHub Pages (no server, no database, no AI):
//
//   node scripts/build-demo.cjs [outDir]     # default: demo-dist/
//
// Everything comes from the real code, so the demo never drifts from it:
//   index.html    the entry page, rendered by examples/line-booking/homepage.cjs
//   booking.html  examples/line-booking/public/index.html + app.js + style.css, unchanged
//   demo-engine.js  src/ (the booking engine) bundled for the browser + examples/demo/demo-runtime.js
// The salon is examples/sample-salon/config.json with examples/demo/overrides.json on top (a made-up shop).
// 「予約を確定する」 never books: the demo says so instead. LINE予約 looks exactly like a live shop's (green),
// but pressing it only says that the demo does not open LINE.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const rel = (...p) => path.join(ROOT, ...p);
const read = (...p) => fs.readFileSync(rel(...p), 'utf8');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  return out;
}

function demoConfig() {
  return merge(JSON.parse(read('examples/sample-salon/config.json')), JSON.parse(read('examples/demo/overrides.json')));
}

// Tiny CommonJS bundler for the engine's own files (they only use relative requires and node:crypto).
function bundle(entries) {
  const mods = new Map();
  const visit = id => {
    if (mods.has(id)) return;
    const src = read(id);
    mods.set(id, src);
    for (const m of src.matchAll(/require\('(\.[^']+)'\)/g)) visit(path.posix.normalize(path.posix.join(path.posix.dirname(id), m[1])));
  };
  entries.forEach(visit);
  const defs = [...mods].map(([id, src]) => `${JSON.stringify(id)}: function (module, exports, require) {\n${src}\n}`).join(',\n');
  return `/* Bundled by scripts/build-demo.cjs from the files named below. Do not edit: edit those and rebuild. */
(function () {
'use strict';
${CRYPTO_SHIM}
var defs = {
${defs}
};
var cache = {};
function load(id) {
  if (id === 'node:crypto') return nodeCrypto;
  if (cache[id]) return cache[id].exports;
  if (!defs[id]) throw new Error('demo bundle: missing ' + id);
  var module = cache[id] = { exports: {} };
  var dir = id.split('/').slice(0, -1);
  defs[id](module, module.exports, function (r) {
    if (r.charAt(0) !== '.') return load(r);
    var parts = dir.slice();
    r.split('/').forEach(function (s) { if (s === '..') parts.pop(); else if (s !== '.') parts.push(s); });
    return load(parts.join('/'));
  });
  return module.exports;
}
window.__demoRequire = load;
})();
`;
}

// node:crypto as the engine uses it in the demo: sha256 hex digests (idempotency hashes, customer keys) and
// randomUUID. No HMAC: the demo runs without a cancel secret and never makes cancel links.
const CRYPTO_SHIM = String.raw`
function sha256hex(str) {
  var bytes = new TextEncoder().encode(str), K = [], H = [], i, j;
  var prime = function (n) { for (var d = 2; d * d <= n; d++) if (n % d === 0) return false; return true; };
  for (var n = 2, c = 0; c < 64; n++) if (prime(n)) { if (c < 8) H[c] = (Math.pow(n, 1 / 2) % 1) * 4294967296 | 0; K[c++] = (Math.pow(n, 1 / 3) % 1) * 4294967296 | 0; }
  var len = bytes.length, total = ((len + 9 + 63) >> 6) << 6, m = new Uint8Array(total);
  m.set(bytes); m[len] = 0x80;
  var bits = len * 8; for (i = 0; i < 8; i++) m[total - 1 - i] = i < 4 ? (bits >>> (8 * i)) & 255 : Math.floor(bits / 4294967296 / Math.pow(256, i - 4)) & 255;
  var w = new Int32Array(64), r = function (x, s) { return (x >>> s) | (x << (32 - s)); };
  for (i = 0; i < total; i += 64) {
    for (j = 0; j < 16; j++) w[j] = (m[i + 4 * j] << 24) | (m[i + 4 * j + 1] << 16) | (m[i + 4 * j + 2] << 8) | m[i + 4 * j + 3];
    for (j = 16; j < 64; j++) {
      var s0 = r(w[j - 15], 7) ^ r(w[j - 15], 18) ^ (w[j - 15] >>> 3), s1 = r(w[j - 2], 17) ^ r(w[j - 2], 19) ^ (w[j - 2] >>> 10);
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) | 0;
    }
    var a = H[0], b = H[1], cc = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (j = 0; j < 64; j++) {
      var t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K[j] + w[j]) | 0;
      var t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & cc) ^ (b & cc))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = cc; cc = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + cc) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  return H.map(function (x) { return ('00000000' + (x >>> 0).toString(16)).slice(-8); }).join('');
}
var nodeCrypto = {
  createHash: function () { var s = ''; var o = { update: function (v) { s += v; return o; }, digest: function () { return sha256hex(s); } }; return o; },
  randomUUID: function () {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, function () { return (Math.random() * 16 | 0).toString(16); });
  },
  createHmac: function () { throw new Error('not available in the demo'); },
  timingSafeEqual: function () { return false; }
};
`;

const BANNER = '<div class="demo-banner" role="note">デモ（架空の店です）　実際には予約されません</div>';
const ADMIN_BANNER = '<div class="demo-banner" role="note">デモ（架空の店です）　変更はこの画面の中だけで、再読み込みすると元に戻ります</div>';
const ADMIN_SECTION = '<section class="panel"><h2>お店側の画面（店舗画面）</h2><p>お店の人が使う予約カレンダー・カルテ・設定画面です。本物では合言葉でログインします。このデモでは架空のお客様で自由に触れます（保存はされません）。空いている時間を押すと予約登録、カルテからお客様にLINEを送る、なども試せます（送信はされません）。</p><a class="btn web" href="admin.html">店舗画面を開く</a></section>';
const ADMIN_LINE_SENT_NOTE = '<p id="demoLineSent" class="demo-inline-note" role="status" hidden>デモなので実際には送っていません。本物ではお客様のLINEに届きます（この画面の履歴だけに表示しています）。</p>';
const BANNER_CSS = `.demo-banner { background: #222; color: #fff; text-align: center; font-size: 12.5px; letter-spacing: .08em; padding: 6px 8px; margin: -24px -16px 16px; }
body.booking .demo-banner { margin: -32px -16px 20px; }
body.admin .demo-banner { margin: 0; flex: none; }
.demo-inline-note { margin: 8px 0 0; padding: 8px 10px; border: 1px solid #d7d2c6; border-radius: 6px; background: #f7f5ef; font-size: 13px; color: #333; }
.demo-shots { display: grid; gap: 14px; margin: 8px 0 0; }
.demo-shots figure { margin: 0; }
.demo-shots img { display: block; width: 100%; max-width: 360px; margin: auto; border: 1px solid #dedbd4; border-radius: 8px; }
.demo-links { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
.demo-links a { color: inherit; }
.demo-links .demo-again { background: var(--accent); color: #fff; text-decoration: none; font-weight: 700; padding: 12px 20px; border-radius: 8px; }
.demo-shots figcaption { font-size: 13px; color: #555; margin-top: 4px; }`;

function replaceOnce(html, from, to) {
  if (!html.includes(from)) throw new Error('build-demo: the page changed, cannot find: ' + from.slice(0, 60));
  return html.replace(from, () => to);
}

function aiSection(outDir, shotsDir = rel('examples/demo/ai-reception')) {
  const shotsPath = path.join(shotsDir, 'shots.json');
  if (!fs.existsSync(shotsPath)) return '';
  const shots = JSON.parse(fs.readFileSync(shotsPath, 'utf8'));
  const available = shots.filter(s => fs.existsSync(path.join(shotsDir, s.file)));
  if (!available.length) return '';
  fs.mkdirSync(path.join(outDir, 'ai-reception'), { recursive: true });
  const items = available.map(s => {
    fs.copyFileSync(path.join(shotsDir, s.file), path.join(outDir, 'ai-reception', s.file));
    return `<figure><img src="ai-reception/${esc(s.file)}" alt="${esc(s.caption)}" loading="lazy"><figcaption>${esc(s.caption)}</figcaption></figure>`;
  }).join('');
  return `<section class="panel"><h2>AI受付（LINEのトーク）の様子</h2><p>お客様がお店の公式LINEに普通の言葉で話しかけると、AIが空き時間を調べて予約・変更・キャンセルを受け付けます。このデモでは動かさず、実際の画面をスクショでお見せします。</p><div class="demo-shots">${items}</div></section>`;
}

function build(outDir = rel('demo-dist'), opts = {}) {
  const { renderHomepage } = require(rel('examples/line-booking/homepage.cjs'));
  const { browserConfigScript } = require(rel('examples/line-booking/public-api.cjs'));
  const { normalizeConfig } = require(rel('src/index.cjs'));
  const raw = demoConfig();
  const config = normalizeConfig(raw);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // Entry page, as a shop with LINE set up sees it. A made-up LIFF id gives the real green LINE予約 button;
  // its link is swapped for an in-page note, so it never opens LINE.
  const FAKE_LIFF = '0000000000-demo';
  let home = renderHomepage(config, { bookingPath: 'booking.html', liffId: FAKE_LIFF });
  home = replaceOnce(home, `href="https://liff.line.me/${FAKE_LIFF}" rel="noopener">LINE予約 ↗</a>`,
    `href="#" id="demoLine">LINE予約 ↗</a><p id="demoLineNote" class="note" role="status" hidden>デモなのでLINEは開きません。本物では、ここからLINEアプリの中の予約画面が開きます。</p>`);
  home = replaceOnce(home, '</body>', `<script>document.getElementById('demoLine').addEventListener('click', function (e) { e.preventDefault(); document.getElementById('demoLineNote').hidden = false; });</script>\n</body>`);
  home = replaceOnce(home, '</style>', BANNER_CSS + '\n</style>');
  home = replaceOnce(home, '<div class="wrap">', '<div class="wrap">\n' + BANNER);
  const ai = aiSection(outDir, opts.shotsDir);
  if (ai) home = replaceOnce(home, '<footer>', ai + '\n<footer>');
  home = replaceOnce(home, '<footer>', ADMIN_SECTION + '\n<footer>');
  fs.writeFileSync(path.join(outDir, 'index.html'), home);

  // Booking page: the real page, with the config and the in-browser engine in place of the server.
  let page = read('examples/line-booking/public/index.html');
  page = replaceOnce(page, '<script src="/config.js"></script>', `<script>${browserConfigScript(config)}\nwindow.__DEMO_CONFIG=${JSON.stringify(raw).replace(/</g, '\\u003c')};</script>\n<script src="demo-engine.js"></script>\n<style>${BANNER_CSS}</style>`);
  page = replaceOnce(page, 'href="/" hidden>', 'href="index.html" hidden>');
  page = replaceOnce(page, '<div class="container">', '<div class="container">\n' + BANNER);
  page = replaceOnce(page, '  <p id="error" class="error" role="alert"></p>', `  <section id="demoDone" class="panel" aria-labelledby="demoDoneHeading" hidden>
    <h2 id="demoDoneHeading" tabindex="-1">デモなので、実際には予約されません</h2>
    <dl id="demoDetails" class="review"></dl>
    <p>本物では、ここで予約が保存され、空き状況からこの時間が消えます。LINEから予約したお客様にはLINEで予約内容が届き、お店にも通知が届きます。</p>
    <p class="demo-links"><a class="demo-again" href="booking.html">最初からやり直す</a><a href="index.html">入口ページへ</a></p>
  </section>
  <p id="error" class="error" role="alert"></p>`);
  fs.writeFileSync(path.join(outDir, 'booking.html'), page);

  // Admin page: the real admin screen, with karte enabled and the in-browser engine in place of the server.
  const adminRaw = { ...raw, features: { ...raw.features, karte: true } };
  let admin = read('examples/line-booking/public/admin.html');
  admin = replaceOnce(admin, '</head>', `<script>window.__DEMO_CONFIG=${JSON.stringify(adminRaw).replace(/</g, '\\u003c')};</script>\n<script src="demo-engine.js"></script>\n<style>${BANNER_CSS}</style>\n</head>`);
  admin = replaceOnce(admin, '<body class="admin">', '<body class="admin">\n' + ADMIN_BANNER);
  admin = replaceOnce(admin, '<button id="k-line-send" type="button" class="btn-primary">内容を確認して送る</button>', '<button id="k-line-send" type="button" class="btn-primary">内容を確認して送る</button>\n            ' + ADMIN_LINE_SENT_NOTE);
  fs.writeFileSync(path.join(outDir, 'admin.html'), admin);

  for (const f of ['app.js', 'style.css', 'admin-time.js', 'admin-layout.js', 'admin-menu.js', 'admin-settings-id.js']) {
    fs.copyFileSync(rel('examples/line-booking/public', f), path.join(outDir, f));
  }

  const engine = bundle(['src/index.cjs', 'examples/line-booking/public-api.cjs']) + '\n' + read('examples/demo/demo-runtime.js');
  fs.writeFileSync(path.join(outDir, 'demo-engine.js'), engine);
  fs.writeFileSync(path.join(outDir, '.nojekyll'), '');

  // リッチメニュー画像メーカーと同梱画像（…/richmenu/ で開ける・保存できる）
  const rm = rel('assets/richmenu');
  fs.mkdirSync(path.join(outDir, 'richmenu'), { recursive: true });
  for (const f of fs.readdirSync(rm)) {
    if (f === 'maker.html') fs.copyFileSync(path.join(rm, f), path.join(outDir, 'richmenu', 'index.html'));
    else if (f.endsWith('.png')) fs.copyFileSync(path.join(rm, f), path.join(outDir, 'richmenu', f));
  }
  return outDir;
}

if (require.main === module) console.log('demo built:', build(process.argv[2] ? path.resolve(process.argv[2]) : undefined));

module.exports = { build, demoConfig };
