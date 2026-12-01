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

function renderHomepage(config, { specialDays = {}, now = new Date(), bookingPath = '/booking.html' } = {}) {
  const s = config.site, name = config.salon.name;
  const today = T.clockIn(config.salon.timeZone, now).date;
  const byCat = new Map();
  for (const m of [...config.menus.values()].sort((a, b) => a.sortOrder - b.sortOrder)) {
    const k = m.category || 'メニュー';
    if (!byCat.has(k)) byCat.set(k, []);
    byCat.get(k).push(m);
  }
  const menuHtml = [...byCat].map(([cat, ms]) => `<h3>${esc(cat)}</h3><dl class="menu-list">${ms.map(m => {
    const price = m.variants ? Object.values(m.variants).map(v => `${esc(v.label)} ${yen(v.priceYen, v.priceMaxYen)}`).join('／') : yen(m.priceYen, m.priceMaxYen);
    return `<div><dt>${esc(m.name)}${m.online ? '' : '<small>（お電話・店頭で受付）</small>'}</dt><dd>${price}</dd>${m.description ? `<dd class="desc">${esc(m.description)}</dd>` : ''}</div>`;
  }).join('')}</dl>`).join('');
  const closures = upcomingClosures(config, specialDays, today);
  const btn = `<a class="book" href="${esc(bookingPath)}">空き時間を見て予約する</a>`;
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(name)}</title>
<meta name="description" content="${esc((s.catchcopy || s.concept).slice(0, 120))}">
<link rel="stylesheet" href="/style.css">
<style>
  :root { --accent: ${s.themeColor}; }
  .hero { padding: 48px 16px 32px; text-align: center; background: linear-gradient(180deg, color-mix(in srgb, var(--accent) 14%, #fff), #fafafa); }
  .hero h1 { font-size: 1.8rem; margin: 0 0 8px; } .hero .catch { font-size: 1.1rem; margin: 0 0 20px; }
  .book { display: inline-block; background: var(--accent); color: #fff; text-decoration: none; padding: 14px 22px; border-radius: 999px; font-weight: bold; }
  .menu-list div { display: flex; flex-wrap: wrap; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #f0f0f0; }
  .menu-list dt { font-weight: bold; } .menu-list dd { margin: 0; } .menu-list .desc { flex-basis: 100%; color: var(--muted); font-size: .9rem; }
  table { border-collapse: collapse; } th, td { text-align: left; padding: 4px 12px 4px 0; }
  footer { text-align: center; color: var(--muted); font-size: .85rem; padding: 24px; }
</style>
</head>
<body>
<header class="hero"><h1>${esc(name)}</h1>${s.catchcopy ? `<p class="catch">${esc(s.catchcopy)}</p>` : ''}${btn}</header>
<main>
${s.concept ? `<section><h2>コンセプト</h2>${paragraphs(s.concept)}</section>` : ''}
${s.sections.map(x => `<section><h2>${esc(x.title)}</h2>${paragraphs(x.body)}</section>`).join('\n')}
<section><h2>メニュー・料金</h2>${menuHtml}<p class="note">料金は税込です。髪の長さや状態により変わる場合があります。</p></section>
<section><h2>営業時間</h2><table>${hoursRows(config)}</table>${closures.length ? `<p class="note">お知らせ：${closures.map(esc).join('、')}</p>` : ''}</section>
<section><h2>アクセス</h2>${s.address ? `<p>${esc(s.address)}</p>` : ''}${s.access ? paragraphs(s.access) : ''}${s.mapUrl ? `<p><a href="${esc(s.mapUrl)}" rel="noopener">地図を開く</a></p>` : ''}${s.phone ? `<p>電話：<a href="tel:${esc(s.phone.replace(/[^\d+]/g, ''))}">${esc(s.phone)}</a></p>` : ''}${s.instagramUrl ? `<p><a href="${esc(s.instagramUrl)}" rel="noopener">Instagram</a></p>` : ''}</section>
${s.notes ? `<section><h2>ご来店の前に</h2>${paragraphs(s.notes)}</section>` : ''}
<p style="text-align:center">${btn}</p>
</main>
<footer>&copy; ${esc(name)}</footer>
</body>
</html>`;
}

module.exports = { renderHomepage, esc };
