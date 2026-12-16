'use strict';
// Homepage (features.homepage). Built from the same config as the booking page, so menus,
// prices and opening hours on the homepage can never disagree with what customers can book.
// All text is escaped; the config holds plain text only.

const { time: T, dayHours, businessHoursForDate } = require('../../src/index.cjs');

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const WD = { mon: '月', tue: '火', wed: '水', thu: '木', fri: '金', sat: '土', sun: '日' };
const ORDER = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

// Weekly hours in effect on `today`: a change saved in the admin screen (businessHours.schedule)
// shows here from its start date, the same day the booking page starts using it.
function hoursRows(config, today) {
  const bh = businessHoursForDate(config, today);
  const w = bh.weekly;
  // Group consecutive days with the same hours: "火〜金 10:30〜19:00".
  const rows = [];
  for (const d of ORDER) {
    const h = w[d], text = h ? `${h.open}〜${h.close}${h.lastStart ? '（最終受付 ' + h.lastStart + '）' : ''}` : '定休日';
    const last = rows[rows.length - 1];
    if (last && last.text === text) last.days.push(d); else rows.push({ days: [d], text });
  }
  const out = rows.map(r => `<tr><th>${r.days.length > 2 ? WD[r.days[0]] + '〜' + WD[r.days[r.days.length - 1]] : r.days.map(x => WD[x]).join('・')}</th><td>${esc(r.text)}</td></tr>`);
  for (const r of bh.closedRules) out.push(`<tr><th>${WD[r.weekday]}</th><td>第${r.weeksOfMonth.join('・')}${WD[r.weekday]}曜日はお休み</td></tr>`);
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

function todayLine(config, specialDays, today) {
  const h = dayHours(config, today, specialDays);
  return h.closed ? '本日はお休みです' : `本日 ${h.open}〜${h.close} 営業`;
}

const isPlaceholder = s => !s || /^（.*）$/.test(s.trim());

function menuPrice(m) {
  if (m.variants) {
    const vs = Object.values(m.variants);
    const lo = Math.min(...vs.map(v => v.priceYen));
    const hi = Math.max(...vs.map(v => v.priceMaxYen ?? v.priceYen));
    return lo === hi ? `${lo.toLocaleString('ja-JP')}円` : `${lo.toLocaleString('ja-JP')}〜${hi.toLocaleString('ja-JP')}円`;
  }
  const max = m.priceMaxYen ?? m.priceYen;
  if (max > m.priceYen) return `${m.priceYen.toLocaleString('ja-JP')}〜${max.toLocaleString('ja-JP')}円`;
  return m.priceFrom ? `${m.priceYen.toLocaleString('ja-JP')}円〜` : `${m.priceYen.toLocaleString('ja-JP')}円`;
}

function menuDuration(m) {
  if (m.variants) {
    const ds = Object.values(m.variants).map(v => v.durationMinutes);
    const lo = Math.min(...ds), hi = Math.max(...ds);
    return lo === hi ? `約${lo}分` : `約${lo}〜${hi}分`;
  }
  return `約${m.durationMinutes}分`;
}

function menuRows(config) {
  const list = [...(config.menus instanceof Map ? config.menus.values() : [])]
    .filter(m => m.online !== false && !m.hidden)
    .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1));
  if (!list.length) return '';
  const cats = [...new Set(list.map(m => m.category || ''))];
  const ordered = cats.flatMap(c => list.filter(m => (m.category || '') === c));
  return ordered.map(m => `<tr><th>${esc(m.name)}</th><td>${esc(menuPrice(m))}　${esc(menuDuration(m))}</td></tr>`).join('');
}

// The entry page (features.homepage): where to book. Paste its URL into Google Business Profile's website
// field or the Instagram profile link. Salon name, phone policy, "LINE予約" / "WEB予約", hours and the address.
// Plain on purpose, in the same look as the booking page.
function renderHomepage(config, { specialDays = {}, now = new Date(), bookingPath = '/booking.html', liffId = '' } = {}) {
  const s = config.site, name = config.salon.name;
  const today = T.clockIn(config.salon.timeZone, now).date;
  const closures = upcomingClosures(config, specialDays, today);
  const menuHtml = menuRows(config);
  const tel = s.phone ? s.phone.replace(/[^\d+]/g, '') : '';
  const addr = isPlaceholder(s.address) ? '' : s.address;
  const mapLink = s.mapUrl || (addr ? 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(addr) : '');
  // LINE予約 opens the booking page inside LINE (LIFF). Without a LIFF id, the official account's friend-add URL.
  // With neither, the LINE panel still shows, with a greyed-out 「LINE予約（準備中）」 that cannot be pressed.
  const lineBook = /^[0-9]+-[A-Za-z0-9]+$/.test(liffId) ? 'https://liff.line.me/' + liffId : s.lineUrl;
  const phoneOk = s.phoneBooking && !!s.phone;
  const phoneLine = phoneOk ? '' : '<p class="lead"><strong>お電話でのご予約は、基本的に承っておりません。</strong></p>';
  const ways = [lineBook ? 'LINE' : '', 'WEB', phoneOk ? 'お電話' : ''].filter(Boolean).join('・');
  const ask = s.lineUrl ? `ご質問・ご相談は公式LINEからメッセージでどうぞ。<a class="ext" href="${esc(s.lineUrl)}" rel="noopener">公式LINE ↗</a>`
    : phoneOk ? `ご質問・ご相談はお電話でどうぞ：<a href="tel:${esc(tel)}">${esc(s.phone)}</a>` : '';
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>RESERVATION | ${esc(name)}</title>
<meta name="description" content="${esc(name + 'のご予約はLINEまたはWEBから。')}">
<style>
  :root { --accent: ${s.themeColor}; --base: #f7f6f2; --rule: #dedbd4; --muted: #666; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px 16px 40px; background: var(--base); color: #222; font: 15px/1.8 -apple-system, BlinkMacSystemFont, "Helvetica Neue", "Hiragino Sans", "Noto Sans JP", sans-serif; }
  .wrap { max-width: 560px; margin: auto; }
  .salon { text-align: center; font-size: 15px; letter-spacing: .15em; margin: 8px 0 0; }
  h1 { text-align: center; font-size: 26px; font-weight: 400; letter-spacing: .2em; margin: 4px 0 20px; }
  .lead { margin: 0 0 10px; }
  .panel { background: #fff; border: 1px solid var(--rule); border-radius: 8px; padding: 16px; margin: 0 0 12px; }
  h2 { font-size: 16px; font-weight: 600; margin: 0 0 4px; }
  .panel p { margin: 0 0 12px; font-size: 14px; }
  .btn { display: block; text-align: center; padding: 14px 12px; border-radius: 8px; text-decoration: none; font-weight: 700; font-size: 16px; color: #fff; }
  .btn.line { background: #06c755; } .btn.web { background: var(--accent); }
  .btn.off { background: #c9c7c1; color: #fff; cursor: default; }
  .btn.tel { background: #fff; color: #222; border: 1px solid #222; }
  .panel p.tel { font-size: 20px; letter-spacing: .06em; text-align: center; margin: 0 0 10px; }
  .note { font-size: 12.5px; color: var(--muted); margin: 6px 0 0; }
  table { border-collapse: collapse; width: 100%; font-size: 14px; }
  th, td { text-align: left; font-weight: 400; padding: 4px 0; border-bottom: 1px solid #f0eee8; }
  th { width: 34%; color: var(--muted); }
  dl { margin: 0; font-size: 14px; } dt { font-size: 12px; color: var(--muted); margin-top: 8px; } dd { margin: 0; } dd p { margin: 0 0 .4em; }
  footer { text-align: center; color: var(--muted); font-size: 11px; letter-spacing: .12em; margin-top: 24px; }
</style>
</head>
<body>
<div class="wrap">
<p class="salon">${esc(name)}</p>
<h1>RESERVATION</h1>
${phoneLine}
<p class="lead">ご予約は、下の${ways}からお願いいたします。</p>
${lineBook ? `<section class="panel"><h2>LINEからのご予約</h2><p>会員登録は不要です。お名前と電話番号だけでご予約いただけます。LINEアプリが開きます。</p><a class="btn line" href="${esc(lineBook)}" rel="noopener">LINE予約 ↗</a></section>`
  : `<section class="panel"><h2>LINEからのご予約</h2><p>LINE予約は現在準備中です。準備が整うまでは、WEB予約をご利用ください。</p><span class="btn line off" aria-disabled="true">LINE予約（準備中）</span></section>`}
<section class="panel"><h2>WEBからのご予約</h2><p>アプリのインストールや会員登録は不要です。ブラウザからそのままご予約いただけます。</p><a class="btn web" href="${esc(bookingPath)}">WEB予約 ↗</a></section>
${phoneOk ? `<section class="panel"><h2>お電話でのご予約</h2><p class="tel">${esc(s.phone)}</p><a class="btn tel" href="tel:${esc(tel)}">電話する</a></section>` : ''}
${ask ? `<p class="lead">${ask}</p>` : ''}
<section class="panel"><h2>営業時間</h2><table>${hoursRows(config, today)}</table><p class="note">本日：${esc(todayLine(config, specialDays, today).replace(/^本日は?\s*/, ''))}${closures.length ? '　お知らせ：' + closures.map(esc).join('、') : ''}</p></section>
${menuHtml ? `<section class="panel"><h2>メニュー</h2><table>${menuHtml}</table></section>` : ''}
${addr || s.instagramUrl ? `<section class="panel"><h2>店舗情報</h2><dl>${addr ? `<dt>住所</dt><dd>${esc(addr)}${mapLink ? ` <a href="${esc(mapLink)}" rel="noopener">地図 ↗</a>` : ''}</dd>` : ''}${s.access && !isPlaceholder(s.access) ? `<dt>アクセス</dt><dd>${esc(s.access)}</dd>` : ''}${s.instagramUrl ? `<dt>Instagram</dt><dd><a href="${esc(s.instagramUrl)}" rel="noopener">Instagram ↗</a></dd>` : ''}</dl></section>` : ''}
<footer>${esc(name)}</footer>
</div>
</body>
</html>`;
}

module.exports = { renderHomepage, esc };
