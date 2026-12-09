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

// The entry page: the salon's name, today's hours and two ways to book (LINE / WEB). Plain on purpose;
// it looks like the booking page so customers feel they are in the same place.
function renderHomepage(config, { specialDays = {}, now = new Date(), bookingPath = '/booking.html' } = {}) {
  const s = config.site, name = config.salon.name;
  const today = T.clockIn(config.salon.timeZone, now).date;
  const byCat = new Map();
  for (const m of [...config.menus.values()].sort((a, b) => a.sortOrder - b.sortOrder)) {
    const k = m.category || 'メニュー';
    if (!byCat.has(k)) byCat.set(k, []);
    byCat.get(k).push(m);
  }
  const menuHtml = [...byCat].map(([cat, ms]) => `<h3>${esc(cat)}</h3><ul class="menu">${ms.map(m => {
    const price = m.variants ? Object.values(m.variants).map(v => `${esc(v.label)} ${yen(v.priceYen, v.priceMaxYen ?? v.priceYen)}`).join('／') : yen(m.priceYen, m.priceMaxYen ?? m.priceYen);
    return `<li><span>${esc(m.name)}<small>${durationText(m)}${m.online ? '' : '・店頭で受付'}</small></span><span class="p">${price}</span></li>`;
  }).join('')}</ul>`).join('');
  const sets = setDiscounts(config);
  const setsHtml = sets.length ? `<h3>セット割</h3><ul class="menu">${sets.map(c => `<li><span>${esc(c.label)}<small>${esc(c.detail)}</small></span><span class="p">${esc(c.off)}</span></li>`).join('')}</ul>` : '';
  const closures = upcomingClosures(config, specialDays, today);
  const tel = s.phone ? s.phone.replace(/[^\d+]/g, '') : '';
  const addr = isPlaceholder(s.address) ? '' : s.address;
  const mapLink = s.mapUrl || (addr ? 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(addr) : '');
  const intro = s.catchcopy || (s.concept ? s.concept.split(/\n{2,}/)[0] : '');
  const info = [
    addr ? `<dt>住所</dt><dd>${esc(addr)}${mapLink ? ` <a href="${esc(mapLink)}" rel="noopener">地図</a>` : ''}</dd>` : '',
    s.access && !isPlaceholder(s.access) ? `<dt>アクセス</dt><dd>${esc(s.access)}</dd>` : '',
    s.phone ? `<dt>電話</dt><dd><a href="tel:${esc(tel)}">${esc(s.phone)}</a></dd>` : '',
    s.instagramUrl ? `<dt>Instagram</dt><dd><a href="${esc(s.instagramUrl)}" rel="noopener">見る</a></dd>` : '',
    s.notes ? `<dt>ご来店の前に</dt><dd>${paragraphs(s.notes)}</dd>` : ''
  ].join('');
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(name)} ご予約</title>
<meta name="description" content="${esc((name + ' のご予約ページ。' + intro).slice(0, 120))}">
<style>
  :root { --accent: ${s.themeColor}; --base: #f7f6f2; --rule: #dedbd4; --muted: #666; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px 16px 40px; background: var(--base); color: #222; font: 15px/1.8 -apple-system, BlinkMacSystemFont, "Helvetica Neue", "Hiragino Sans", "Noto Sans JP", sans-serif; }
  .wrap { max-width: 520px; margin: auto; }
  header { text-align: center; padding: 16px 0 8px; }
  h1 { font-size: 26px; font-weight: 400; letter-spacing: .15em; margin: 0; }
  .sub { font-size: 11px; letter-spacing: .12em; color: var(--muted); margin: 2px 0 0; }
  .intro { text-align: center; margin: 14px 0 0; }
  .today { text-align: center; font-size: 13px; color: var(--muted); margin: 8px 0 0; }
  .book { display: grid; gap: 10px; margin: 24px 0 6px; }
  .book a { display: block; text-align: center; padding: 15px 12px; border-radius: 8px; text-decoration: none; font-weight: 700; font-size: 16px; }
  .book .web { background: var(--accent); color: #fff; }
  .book .line { background: #06c755; color: #fff; }
  .hint { font-size: 12px; color: var(--muted); margin: 0 0 20px; text-align: center; }
  .panel { background: #fff; border: 1px solid var(--rule); border-radius: 8px; padding: 14px 16px; margin: 0 0 12px; }
  .panel h2 { font-size: 15px; font-weight: 600; margin: 0 0 6px; }
  summary { cursor: pointer; font-size: 15px; font-weight: 600; }
  h3 { font-size: 12px; color: var(--muted); font-weight: 600; margin: 14px 0 2px; }
  ul.menu { list-style: none; margin: 0; padding: 0; }
  ul.menu li { display: flex; justify-content: space-between; gap: 12px; padding: 7px 0; border-bottom: 1px solid #f0eee8; }
  ul.menu small { display: block; font-size: 11.5px; color: var(--muted); }
  .p { white-space: nowrap; text-align: right; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; font-weight: 400; padding: 5px 0; border-bottom: 1px solid #f0eee8; }
  th { width: 34%; color: var(--muted); }
  dl { margin: 0; } dt { font-size: 12px; color: var(--muted); margin-top: 8px; } dd { margin: 0; } dd p { margin: 0 0 .5em; }
  .note { font-size: 12px; color: var(--muted); margin: 8px 0 0; }
  footer { text-align: center; color: var(--muted); font-size: 11px; margin-top: 24px; }
</style>
</head>
<body>
<div class="wrap">
<header><h1>${esc(name)}</h1><p class="sub">RESERVATION / ご予約</p></header>
${intro ? `<p class="intro">${esc(intro)}</p>` : ''}
<p class="today">${esc(todayLine(config, specialDays, today))}</p>
<div class="book">
  ${s.lineUrl ? `<a class="line" href="${esc(s.lineUrl)}" rel="noopener">LINEで予約する</a>` : ''}
  <a class="web" href="${esc(bookingPath)}">WEBで予約する</a>
</div>
<p class="hint">${s.lineUrl ? 'LINEは友だち追加すると、予約の確認やお知らせがLINEに届きます。' : '空いている日時がその場でわかります。'}WEB予約は24時間受け付けています。</p>
<section class="panel"><h2>営業時間</h2><table>${hoursRows(config)}</table>${closures.length ? `<p class="note">お知らせ：${closures.map(esc).join('、')}</p>` : ''}</section>
<section class="panel"><details><summary>メニュー・料金</summary>${menuHtml}${setsHtml}<p class="note">料金は税込の目安です。髪の長さや状態により変わる場合があります。</p></details></section>
${info ? `<section class="panel"><h2>お店の情報</h2><dl>${info}</dl></section>` : ''}
<footer>&copy; ${esc(name)}</footer>
</div>
</body>
</html>`;
}

module.exports = { renderHomepage, esc };
