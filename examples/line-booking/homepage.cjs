'use strict';
// Homepage (features.homepage). Built from the same config as the booking page, so menus,
// prices and opening hours on the homepage can never disagree with what customers can book.
// All text is escaped; the config holds plain text only.

const { time: T, dayHours } = require('../../src/index.cjs');

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const paragraphs = s => String(s || '').split(/\n{2,}/).filter(Boolean).map(p => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
const yen = (a, b) => a === 0 && b === 0 ? '無料' : a === b ? `${a.toLocaleString('ja-JP')}円` : `${a.toLocaleString('ja-JP')}〜${b.toLocaleString('ja-JP')}円`;
const WD = { mon: '月', tue: '火', wed: '水', thu: '木', fri: '金', sat: '土', sun: '日' };
const ORDER = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function hoursRows(config) {
  const w = config.businessHours.weekly;
  // Group consecutive days with the same hours: "火〜金 10:30〜19:00".
  const rows = [];
  for (const d of ORDER) {
    const h = w[d], text = h ? `${h.open}〜${h.close}${h.lastStart ? '（最終受付 ' + h.lastStart + '）' : ''}` : '定休日';
    const last = rows[rows.length - 1];
    if (last && last.text === text) last.days.push(d); else rows.push({ days: [d], text });
  }
  const out = rows.map(r => `<tr><th>${r.days.length > 2 ? WD[r.days[0]] + '〜' + WD[r.days[r.days.length - 1]] : r.days.map(x => WD[x]).join('・')}</th><td>${esc(r.text)}</td></tr>`);
  for (const r of config.businessHours.closedRules) out.push(`<tr><th>${WD[r.weekday]}</th><td>第${r.weeksOfMonth.join('・')}${WD[r.weekday]}曜日はお休み</td></tr>`);
  return out.join('');
}

function upcomingClosures(config, specialDays, today) {
  const list = [];
  for (let i = 0; i < 45; i++) {
    const d = T.addDays(today, i), h = dayHours(config, d, specialDays);
    if (h.reason === 'special_closed') list.push(`${Number(d.slice(5, 7))}/${Number(d.slice(8))}（${WD[T.weekday(d)]}）お休み`);
    if (h.reason === 'special_open') list.push(`${Number(d.slice(5, 7))}/${Number(d.slice(8))}（${WD[T.weekday(d)]}）${h.open}〜${h.close} 営業`);
  }
  return list;
}

function setDiscounts(config) {
  // rules.pairDiscounts → "カット＋カラー/パーマ割  −1,000円" (shown like coupons).
  const name = id => config.menus.get(id)?.name || id;
  return (config.rules?.pairDiscounts || []).map(d => ({
    label: d.label || 'セット割',
    detail: `${d.a.map(name).join('・')} ＋ ${d.b.map(name).join('・')}`,
    off: `−${d.discountYen.toLocaleString('ja-JP')}円`
  }));
}

function todayLine(config, specialDays, today) {
  const h = dayHours(config, today, specialDays);
  return h.closed ? '本日はお休みです' : `本日 ${h.open}〜${h.close} 営業`;
}

const durationText = m => {
  if (m.variants) {
    const ds = Object.values(m.variants).map(v => v.durationMinutes), lo = Math.min(...ds), hi = Math.max(...ds);
    return lo === hi ? `約${lo}分` : `約${lo}〜${hi}分`;
  }
  return `約${m.durationMinutes}分`;
};
const isPlaceholder = s => !s || /^（.*）$/.test(s.trim());

function renderHomepage(config, { specialDays = {}, now = new Date(), bookingPath = '/booking.html' } = {}) {
  const s = config.site, name = config.salon.name;
  const today = T.clockIn(config.salon.timeZone, now).date;
  const byCat = new Map();
  for (const m of [...config.menus.values()].sort((a, b) => a.sortOrder - b.sortOrder)) {
    const k = m.category || 'メニュー';
    if (!byCat.has(k)) byCat.set(k, []);
    byCat.get(k).push(m);
  }
  const menuHtml = [...byCat].map(([cat, ms]) => `<div class="menu-cat"><h3>${esc(cat)}</h3><ul class="menu-list">${ms.map(m => {
    const price = m.variants
      ? `<span class="price">${Object.values(m.variants).map(v => `<span class="vline">${esc(v.label)}<b>${yen(v.priceYen, v.priceMaxYen ?? v.priceYen)}</b></span>`).join('')}</span>`
      : `<span class="price"><b>${yen(m.priceYen, m.priceMaxYen ?? m.priceYen)}</b></span>`;
    return `<li><div class="mrow"><span class="mname">${esc(m.name)}</span>${price}</div><div class="mmeta">${durationText(m)}${m.online ? '' : '・お電話/店頭で受付'}${m.description ? '・' + esc(m.description) : ''}</div></li>`;
  }).join('')}</ul></div>`).join('');
  const sets = setDiscounts(config);
  const setsHtml = sets.length ? `<div class="coupons"><h3>セット割</h3>${sets.map(c => `<div class="coupon"><div><p class="clabel">${esc(c.label)}</p><p class="cdetail">${esc(c.detail)}</p></div><p class="coff">${esc(c.off)}</p></div>`).join('')}<p class="note">対象のメニューを一緒にご予約いただくと、自動で割引されます。</p></div>` : '';
  const closures = upcomingClosures(config, specialDays, today);
  const tel = s.phone ? s.phone.replace(/[^\d+]/g, '') : '';
  const book = (cls = 'btn') => `<a class="${cls}" href="${esc(bookingPath)}">空き時間を見て予約する</a>`;
  const addr = isPlaceholder(s.address) ? '' : s.address;
  const mapLink = s.mapUrl || (addr ? 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(addr) : '');
  const mapEmbed = addr ? `<div class="map"><iframe title="地図" loading="lazy" referrerpolicy="no-referrer-when-downgrade" src="https://maps.google.com/maps?q=${esc(encodeURIComponent(addr))}&amp;z=16&amp;output=embed"></iframe></div>` : '';
  // Sections are numbered like a portfolio: "01 — CONCEPT".
  const parts = [];
  if (s.concept) parts.push(['concept', 'Concept', 'コンセプト', `<div class="prose">${paragraphs(s.concept)}</div>`]);
  s.sections.forEach((x, i) => parts.push(['about-' + (i + 1), 'About', esc(x.title), `<div class="prose">${paragraphs(x.body)}</div>`]));
  if (s.gallery.length) parts.push(['gallery', 'Gallery', 'ギャラリー', `<div class="gallery">${s.gallery.map((g, i) => `<figure><img src="${esc(g)}" alt="" loading="lazy"><figcaption>Fig. ${String(i + 2).padStart(2, '0')}</figcaption></figure>`).join('')}</div>`]);
  parts.push(['menu', 'Menu', 'メニュー・料金', `${menuHtml}${setsHtml}<p class="note">料金は税込です。髪の長さや状態により変わる場合があります。</p><p class="cta-in">${book()}</p>`]);
  parts.push(['hours', 'Hours', '営業時間', `<table class="hours">${hoursRows(config)}</table>${closures.length ? `<p class="notice">お知らせ：${closures.map(esc).join('、')}</p>` : ''}<p class="note">完全予約制。WEB予約は24時間受け付けています。</p>`]);
  parts.push(['access', 'Access', 'アクセス', `<dl class="access">${addr ? `<dt>住所</dt><dd>${esc(addr)}</dd>` : ''}${s.access && !isPlaceholder(s.access) ? `<dt>道順</dt><dd>${paragraphs(s.access)}</dd>` : ''}${s.phone ? `<dt>電話</dt><dd><a href="tel:${esc(tel)}">${esc(s.phone)}</a></dd>` : ''}</dl>${mapEmbed}<p class="links">${mapLink ? `<a href="${esc(mapLink)}" rel="noopener">地図アプリで開く ↗</a>` : ''}${s.instagramUrl ? `<a href="${esc(s.instagramUrl)}" rel="noopener">Instagram ↗</a>` : ''}${s.lineUrl ? `<a href="${esc(s.lineUrl)}" rel="noopener">LINE ↗</a>` : ''}</p>`]);
  if (s.notes) parts.push(['notes', 'Information', 'ご来店の前に', `<div class="prose">${paragraphs(s.notes)}</div>`]);
  const secHtml = parts.map(([id, en, ja, inner], i) => `<section id="${id}"><p class="label">${String(i + 1).padStart(2, '0')} — ${en}</p><h2>${ja}</h2>${inner}</section>`).join('\n');
  const visual = s.heroImage
    ? `<img class="photo" src="${esc(s.heroImage)}" alt="${esc(name)}">`
    : `<div class="plate" role="img" aria-label="${esc(name)}"><span class="plate-name">${esc(name)}</span></div>`;
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(name)}${s.catchcopy ? ' | ' + esc(s.catchcopy) : ''}</title>
<meta name="description" content="${esc((s.catchcopy + ' ' + s.concept).trim().slice(0, 120))}">
<meta property="og:title" content="${esc(name)}">
${s.heroImage && /^https:/.test(s.heroImage) ? `<meta property="og:image" content="${esc(s.heroImage)}">` : ''}
<meta name="theme-color" content="#ffffff">
<style>
  /* White canvas, one large picture, tiny type. --accent is site.themeColor. */
  :root { --accent: ${s.themeColor}; --ink: #111; --muted: #8a8a8a; --rule: #e6e6e6;
    --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, "Courier New", monospace;
    --serif: "Hiragino Mincho ProN", "Yu Mincho", "YuMincho", "Noto Serif JP", serif; }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; scroll-padding-top: 56px; }
  body { margin: 0; background: #fff; color: var(--ink); font: 14px/1.9 -apple-system, BlinkMacSystemFont, "Helvetica Neue", "Hiragino Sans", "Noto Sans JP", sans-serif; -webkit-font-smoothing: antialiased; }
  a { color: inherit; }
  .top { position: sticky; top: 0; z-index: 20; display: flex; justify-content: space-between; align-items: baseline; gap: 16px; padding: 14px 18px; background: rgba(255,255,255,.96); font-size: 13px; }
  .top .logo { font-weight: 600; text-decoration: none; letter-spacing: .02em; }
  .top nav { display: flex; gap: 14px; }
  .top nav a { text-decoration: none; color: var(--muted); }
  .top nav a.on { color: var(--ink); font-weight: 600; }
  .hero { position: relative; min-height: calc(100svh - 52px); display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 24px 20px 72px; }
  .hero figure { margin: 0; width: min(82vw, 520px); }
  .photo { display: block; width: 100%; max-height: 66svh; object-fit: cover; }
  .plate { width: 100%; aspect-ratio: 1; background: var(--accent); color: #fff; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; padding: 10%; }
  .plate-name { font-family: var(--serif); font-size: clamp(26px, 8vw, 46px); letter-spacing: .14em; line-height: 1.4; }
  .plate-name::after { content: ""; display: block; width: 48%; height: 3px; background: currentColor; opacity: .55; margin: 22px auto 0; }
  .hero figcaption { margin-top: 12px; text-align: center; font-size: 11.5px; color: #555; line-height: 1.7; }
  .hero figcaption .fig { font-family: var(--mono); color: var(--muted); margin-right: 6px; }
  .hero figcaption a { font-weight: 600; text-decoration: none; border-bottom: 1px solid currentColor; }
  .corner { position: absolute; font-family: var(--mono); font-size: 10.5px; letter-spacing: .06em; text-transform: uppercase; text-decoration: none; font-weight: 600; }
  .c-l { left: 18px; top: 50%; } .c-r { right: 18px; top: 50%; } .c-bl { left: 18px; bottom: 20px; } .c-br { right: 18px; bottom: 20px; }
  .today { font-family: var(--mono); font-size: 10.5px; color: var(--muted); margin-top: 6px; text-align: center; }
  main { padding: 0 20px; }
  section { max-width: 560px; margin: 0 auto; padding: 88px 0 24px; }
  .label { font-family: var(--mono); font-size: 10.5px; letter-spacing: .08em; text-transform: uppercase; color: var(--muted); margin: 0 0 4px; }
  h2 { font-size: 17px; font-weight: 600; margin: 0 0 28px; letter-spacing: .04em; }
  .prose p { margin: 0 0 1.1em; }
  .gallery { display: grid; grid-template-columns: repeat(2, 1fr); gap: 28px 16px; }
  .gallery figure { margin: 0; } .gallery img { width: 100%; aspect-ratio: 4/5; object-fit: cover; display: block; }
  .gallery figcaption { font-family: var(--mono); font-size: 10px; color: var(--muted); margin-top: 6px; text-align: center; }
  .menu-cat h3, .coupons h3 { font-family: var(--mono); font-size: 10.5px; letter-spacing: .08em; color: var(--muted); font-weight: 600; margin: 28px 0 0; }
  .menu-list { list-style: none; margin: 0; padding: 0; }
  .menu-list li { padding: 12px 0; border-bottom: 1px solid var(--rule); }
  .mrow { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
  .mname { font-weight: 600; }
  .price { text-align: right; white-space: nowrap; font-feature-settings: "tnum"; } .price b { font-weight: 500; }
  .vline { display: block; font-size: 12px; color: var(--muted); } .vline b { color: var(--ink); margin-left: 10px; font-size: 14px; }
  .mmeta { font-size: 11.5px; color: var(--muted); }
  .coupon { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--rule); }
  .coupon p { margin: 0; } .clabel { font-weight: 600; } .cdetail { font-size: 11.5px; color: var(--muted); }
  .coff { font-weight: 700; color: var(--accent); white-space: nowrap; font-feature-settings: "tnum"; }
  .note { font-size: 11.5px; color: var(--muted); margin-top: 14px; }
  .btn { display: block; text-align: center; padding: 14px 20px; background: var(--accent); color: #fff; text-decoration: none; font-weight: 600; letter-spacing: .04em; }
  .cta-in { margin: 32px 0 0; }
  table.hours { width: 100%; border-collapse: collapse; }
  .hours th, .hours td { padding: 10px 0; border-bottom: 1px solid var(--rule); text-align: left; font-weight: 400; }
  .hours th { width: 34%; font-family: var(--mono); font-size: 12px; color: var(--muted); }
  .notice { margin: 16px 0 0; padding-left: 10px; border-left: 2px solid var(--accent); font-size: 12.5px; }
  .access { margin: 0 0 20px; } .access dt { font-family: var(--mono); font-size: 10.5px; color: var(--muted); text-transform: uppercase; }
  .access dd { margin: 0 0 12px; } .access dd p { margin: 0; }
  .map iframe { display: block; width: 100%; height: 280px; border: 0; filter: grayscale(1) contrast(1.05); }
  .links { display: flex; flex-wrap: wrap; gap: 6px 18px; font-size: 13px; }
  .links a { text-decoration: none; border-bottom: 1px solid currentColor; }
  .final { max-width: 560px; margin: 0 auto; padding: 96px 0 40px; text-align: center; }
  .final p { font-size: 12.5px; color: #555; }
  footer { display: flex; justify-content: space-between; padding: 24px 18px 96px; font-family: var(--mono); font-size: 10.5px; color: var(--muted); text-transform: uppercase; }
  .bar { position: fixed; z-index: 30; left: 0; right: 0; bottom: 0; display: flex; background: #fff; border-top: 1px solid var(--ink); padding-bottom: env(safe-area-inset-bottom); }
  .bar a { flex: 1; text-align: center; padding: 15px 8px; text-decoration: none; font-weight: 600; font-size: 14px; }
  .bar .b { background: var(--accent); color: #fff; } .bar .t { flex: 0 0 30%; }
  @media (max-width: 599px) { .c-l, .c-r { display: none; } .hero { min-height: 0; padding: 40px 20px 72px; } }
  @media (min-width: 768px) {
    .top { padding: 16px 24px; } .c-l, .c-bl { left: 24px; } .c-r, .c-br { right: 24px; }
    .bar { display: none; } footer { padding-bottom: 28px; }
    section { padding-top: 120px; } .gallery { grid-template-columns: repeat(3, 1fr); }
  }
</style>
</head>
<body>
<header class="top"><a class="logo" href="#">${esc(name)}</a><nav><a href="#menu">メニュー</a><a class="on" href="${esc(bookingPath)}">予約</a><a href="#access">アクセス</a></nav></header>
<div class="hero">
  <figure>${visual}
    <figcaption><span class="fig">Fig. 01</span>${s.catchcopy ? esc(s.catchcopy) : esc(name)}　<a href="${esc(bookingPath)}">[空き時間を見て予約する]</a></figcaption>
  </figure>
  <p class="today">${esc(todayLine(config, specialDays, today))}${closures.length ? ' / お知らせ：' + esc(closures[0]) + (closures.length > 1 ? ' ほか' : '') : ''}</p>
  <span class="corner c-l">Hair Salon</span>
  <a class="corner c-r" href="${esc(bookingPath)}">Reservation →</a>
  <a class="corner c-bl" href="#menu">Menu ↓</a>
  <a class="corner c-br" href="#access">Access ↓</a>
</div>
<main>
${secHtml}
<div class="final"><p class="label">Reservation</p><p>空いている日時がその場でわかります。LINEからもご予約いただけます。</p>${book()}</div>
</main>
<footer><span>&copy; ${esc(name)}</span><a href="#">Top ↑</a></footer>
<div class="bar">${tel ? `<a class="t" href="tel:${esc(tel)}">電話</a>` : ''}<a class="b" href="${esc(bookingPath)}">空き時間を見て予約する</a></div>
</body>
</html>`;
}

module.exports = { renderHomepage, esc };
