#!/usr/bin/env node
'use strict';
// Checks a salon config file and prints a short summary, or the first problem.
//   node scripts/check-config.cjs my-salon.json
// If it fails, paste the error message back to the AI that wrote the file.
const fs = require('node:fs');
const { normalizeConfig, dayHours, time } = require('../src/index.cjs');

const file = process.argv[2];
if (!file) { console.error('使い方: node scripts/check-config.cjs <設定ファイル.json>'); process.exit(2); }
let raw;
try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
catch (e) { console.error('NG: JSONとして読めません。' + e.message); process.exit(1); }
try {
  const c = normalizeConfig(raw);
  console.log(`OK: ${c.salon.name}（${c.salon.timeZone}）`);
  const on = k => c.features[k] ? '使う' : '使わない';
  console.log(`ホームページ: ${on('homepage')}　AI受付: ${on('aiReception')}${c.features.aiReception ? '（' + c.ai.model + (c.ai.dailyLimitPerUser ? '・1人1日' + c.ai.dailyLimitPerUser + '回まで' : '') + (c.ai.dailyLimitTotal ? '・全体で1日' + c.ai.dailyLimitTotal + '回まで' : '') + '）' : ''}　カルテ: ${on('karte')}`);
  console.log(`店主への通知: ${{ email: 'メール（OWNER_EMAIL・GMAIL_APP_PASSWORD が必要）', line: 'LINE（OWNER_LINE_USER_ID が必要。LINEの月の通数を使います）', none: '送らない' }[c.notify.owner]}`);
  console.log(`お客様への通知: LINE ${c.notify.customer.line ? '送る' : '送らない'}　メール ${c.notify.customer.email ? '送る（WEB予約でメール必須）' : '送らない'}`);
  console.log(`リマインド: ${c.notify.reminder.enabled ? `${c.notify.reminder.daysBefore === 0 ? '当日' : c.notify.reminder.daysBefore + '日前'}の ${c.notify.reminder.time}` : '送らない'}`);
  const dl = c.booking.dailyLimits;
  const lim = n => n === 0 ? '上限なし' : `${n}件`;
  console.log(`1日の予約上限: 電話番号ごと ${lim(dl.perPhone)}　メールごと ${lim(dl.perEmail)}　全体 ${lim(dl.total)}`);
  console.log(`メニュー ${c.menus.size}件`);
  for (const m of c.menus.values()) {
    const p = m.variants ? Object.values(m.variants).map(v => `${v.label} ${v.priceYen}円/${v.durationMinutes}分`).join('、')
      : `${m.priceYen}円${m.priceMaxYen > m.priceYen ? '〜' + m.priceMaxYen + '円' : ''}/${m.durationMinutes}分`;
    console.log(`  - ${m.name}: ${p}${m.online ? '' : '（店頭のみ）'}`);
  }
  const today = time.clockIn(c.salon.timeZone).date;
  console.log('この先7日の営業時間:');
  for (let i = 0; i < 7; i++) {
    const d = time.addDays(today, i), h = dayHours(c, d);
    console.log(`  ${d}(${'日月火水木金土'[['sun','mon','tue','wed','thu','fri','sat'].indexOf(time.weekday(d))]}) ${h.closed ? '休み' : h.open + '〜' + h.close + (h.lastStart ? '（最終受付 ' + h.lastStart + '）' : '')}`);
  }
} catch (e) {
  console.error('NG: ' + e.message);
  process.exit(1);
}
