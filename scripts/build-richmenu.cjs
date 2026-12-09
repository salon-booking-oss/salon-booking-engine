#!/usr/bin/env node
'use strict';
// Regenerates assets/richmenu/*.png from assets/richmenu/maker.html (the same page shop owners use).
// Maintainers only. Needs Google Chrome / Chromium and a bold Japanese font (Noto Sans JP) installed.
//   node scripts/build-richmenu.cjs [path/to/chrome]
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const dir = path.join(__dirname, '..', 'assets', 'richmenu');
const chrome = process.argv[2] || process.env.CHROME || 'google-chrome';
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
