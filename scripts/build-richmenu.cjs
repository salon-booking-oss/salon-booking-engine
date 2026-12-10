#!/usr/bin/env node
'use strict';
// Regenerates assets/richmenu/*.png from assets/richmenu/maker.html (the same page shop owners use),
// and builds LINE rich-menu button actions (booking LIFF URL + My Page LIFF URL or AI受付 text).
// Maintainers only. Needs Google Chrome / Chromium and a bold Japanese font (Noto Sans JP) installed.
//   node scripts/build-richmenu.cjs [path/to/chrome]
//   node scripts/build-richmenu.cjs --actions --liff-id=<LIFF_ID> [--target=mypage|ai]
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function richmenuActions({ liffId = '', rightTarget = 'mypage' } = {}) {
  const id = String(liffId || '').trim();
  const bookUrl = id ? `https://liff.line.me/${id}` : 'https://liff.line.me/<LIFF_ID>';
  const mypageUrl = id ? `https://liff.line.me/${id}/mypage.html` : 'https://liff.line.me/<LIFF_ID>/mypage.html';
  const left = { label: '予約する', type: 'uri', uri: bookUrl };
  const right = rightTarget === 'ai'
    ? { label: '予約の確認', type: 'message', text: '予約の確認' }
    : { label: '予約の確認・キャンセル', type: 'uri', uri: mypageUrl };
  return { left, right };
}

function buildAll(chromePath) {
  const dir = path.join(__dirname, '..', 'assets', 'richmenu');
  const chrome = chromePath || process.env.CHROME || 'google-chrome';
  const url = pathToFileURL(path.join(dir, 'maker.html')).href + '?export=all';
  const html = execFileSync(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--virtual-time-budget=10000', '--dump-dom', url], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const m = /<pre id="out">([^<]*)<\/pre>/.exec(html);
  if (!m || !m[1]) { console.error('maker.html の書き出しに失敗しました'); process.exit(1); }
  const files = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  for (const [name, dataUrl] of Object.entries(files)) {
    const buf = Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
    if (buf.length > 1024 * 1024) { console.error(`${name} が1MBを超えています（LINEの上限）`); process.exit(1); }
    fs.writeFileSync(path.join(dir, name), buf);
    console.log(`${name}  ${(buf.length / 1024).toFixed(0)} KB`);
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--actions')) {
    const liffArg = (args.find(a => a.startsWith('--liff-id=')) || '').slice('--liff-id='.length);
    const targetArg = (args.find(a => a.startsWith('--target=')) || '--target=mypage').slice('--target='.length);
    console.log(JSON.stringify(richmenuActions({ liffId: liffArg, rightTarget: targetArg }), null, 2));
  } else {
    buildAll(args[0]);
  }
}

module.exports = { richmenuActions, buildAll };
