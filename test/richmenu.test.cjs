'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// LINE Official Account Manager accepts rich menu images of these sizes (PNG/JPEG, 1MB or less).
const SIZES = { large: [2500, 1686], small: [2500, 843] };
const dir = path.join(__dirname, '..', 'assets', 'richmenu');

test('同梱のリッチメニュー画像がLINEの規定サイズ・1MB以下のPNG', () => {
  for (const size of Object.keys(SIZES)) for (const layout of ['2buttons', '1button']) for (const color of ['green', 'beige', 'gray']) {
    const name = `richmenu-${size}-${layout}-${color}.png`;
    const buf = fs.readFileSync(path.join(dir, name));
    assert.ok(buf.length <= 1024 * 1024, `${name} is over 1MB`);
    assert.strictEqual(buf.subarray(1, 4).toString('latin1'), 'PNG', name);
    assert.deepStrictEqual([buf.readUInt32BE(16), buf.readUInt32BE(20)], SIZES[size], name);
  }
});

test('画像メーカーは外部ファイルを読み込まない', () => {
  const html = fs.readFileSync(path.join(dir, 'maker.html'), 'utf8');
  assert.doesNotMatch(html, /<(script|link)[^>]+(src|href)=/i);
});
