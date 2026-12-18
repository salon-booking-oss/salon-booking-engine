'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { buildConfig, writeConfigFile } = require('../scripts/make-config.cjs');
const { normalizeConfig } = require('../src/config.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const SAMPLE_CONFIG = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'examples', 'sample-salon', 'config.json'), 'utf8')
);
const MAKE_CONFIG_SCRIPT = path.join(REPO_ROOT, 'scripts', 'make-config.cjs');
const CHECK_CONFIG_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-config.cjs');

test('make-config: combinations of address, phone, phoneBooking, and Gmail pass src/config.cjs validation', () => {
  const cases = [
    { name: 'ヘアサロン 花', address: '東京都渋谷区1-2-3', phone: '03-1234-5678', phoneBooking: true, notifyOwner: 'email' },
    { name: 'ヘアサロン 花', address: '東京都渋谷区1-2-3', phone: '03-1234-5678', phoneBooking: false, notifyOwner: 'email' },
    { name: 'ひとり美容室', address: '', phone: '', phoneBooking: false, notifyOwner: 'none' },
    { name: 'カットハウス空', address: '大阪府大阪市北区', phone: '090-0000-0000', phoneBooking: true, notifyOwner: 'none' }
  ];

  for (const input of cases) {
    const cfg = buildConfig(input);
    const normalized = normalizeConfig(cfg);
    assert.equal(normalized.salon.name, input.name);
    assert.equal(normalized.salon.timeZone, 'Asia/Tokyo');
    assert.equal(normalized.site.address, input.address);
    assert.equal(normalized.site.phone, input.phone);
    assert.equal(normalized.site.phoneBooking, input.phoneBooking);
    assert.equal(normalized.site.access, '');
    assert.equal(normalized.site.instagramUrl, '');
    assert.equal(normalized.site.mapUrl, '');
    assert.equal(normalized.site.lineUrl, '');
    assert.equal(normalized.site.themeColor, SAMPLE_CONFIG.site.themeColor);
    assert.deepEqual(cfg.booking, SAMPLE_CONFIG.booking);
  }
});

test('make-config: features has homepage/karte true, aiReception false, and no ai key', () => {
  const cfg = buildConfig({ name: 'テスト美容室', notifyOwner: 'none' });
  assert.deepEqual(cfg.features, {
    homepage: true,
    aiReception: false,
    karte: true
  });
  assert.equal('ai' in cfg, false);
  assert.equal(Object.prototype.hasOwnProperty.call(cfg, 'ai'), false);
});

test('make-config: notify switches owner and customer.email according to Gmail setting', () => {
  const noMail = buildConfig({ name: 'テスト美容室', notifyOwner: 'none' });
  assert.equal(noMail.notify.owner, 'none');
  assert.deepEqual(noMail.notify.customer, { line: true, email: false });
  assert.deepEqual(noMail.notify.reminder, { enabled: true, daysBefore: 1, time: '19:00' });

  const withMail = buildConfig({ name: 'テスト美容室', notifyOwner: 'email' });
  assert.equal(withMail.notify.owner, 'email');
  assert.deepEqual(withMail.notify.customer, { line: true, email: true });
  assert.deepEqual(withMail.notify.reminder, { enabled: true, daysBefore: 1, time: '19:00' });
});

test('make-config: handles Japanese, spaces, double quotes, and backslashes without breaking JSON', () => {
  const trickyName = '美容室 "花" \\ 花々 店';
  const trickyAddress = '東京都 渋谷区 "桜丘町" 1\\2-3 ビル 2F';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'make-config-tricky-'));
  try {
    const outFile = path.join(tmpDir, 'my-salon.json');
    const res = spawnSync(
      process.execPath,
      [
        MAKE_CONFIG_SCRIPT,
        '--name', trickyName,
        '--address', trickyAddress,
        '--phone', '03-0000-0000',
        '--phone-booking', 'false',
        '--notify-owner', 'none',
        '--output', outFile
      ],
      { encoding: 'utf8' }
    );
    assert.equal(res.status, 0, res.stderr);

    const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(parsed.salon.name, trickyName);
    assert.equal(parsed.site.address, trickyAddress);
    assert.doesNotThrow(() => normalizeConfig(parsed));

    const check = spawnSync(process.execPath, [CHECK_CONFIG_SCRIPT, outFile], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /^OK: /);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('make-config: has single placeholder menu "カット（仮）", all 7 days open 10:00-19:00, empty rules & coupons', () => {
  const cfg = buildConfig({ name: 'テスト美容室', notifyOwner: 'none' });
  assert.deepEqual(cfg.menus, [
    {
      id: 'cut',
      name: 'カット（仮）',
      category: 'カット',
      priceYen: 4000,
      durationMinutes: 60
    }
  ]);

  const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  assert.deepEqual(Object.keys(cfg.businessHours.weekly).sort(), [...weekdays].sort());
  for (const day of weekdays) {
    assert.deepEqual(cfg.businessHours.weekly[day], { open: '10:00', close: '19:00' });
  }
  assert.deepEqual(cfg.businessHours.closedRules, []);
  assert.deepEqual(cfg.businessHours.specialDays, {});
  assert.deepEqual(cfg.coupons, []);
  assert.deepEqual(cfg.rules, {
    contains: [],
    normalizations: [],
    exclusions: [],
    combinationDurations: [],
    pairDiscounts: []
  });
});

test('make-config: writeConfigFile does not overwrite an existing file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'make-config-nooverwrite-'));
  try {
    const outFile = path.join(tmpDir, 'my-salon.json');
    const original = '{"sentinel":"keep-me"}\n';
    fs.writeFileSync(outFile, original, 'utf8');

    const res = writeConfigFile(outFile, {
      name: '新しい店名',
      address: '新しい住所',
      phone: '03-9999-9999',
      phoneBooking: true,
      notifyOwner: 'email'
    });
    assert.equal(res.written, false);
    assert.equal(fs.readFileSync(outFile, 'utf8'), original);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('make-config: rejects missing name or invalid notifyOwner', () => {
  assert.throws(() => buildConfig({ name: '' }), /店名/);
  assert.throws(() => buildConfig({ name: '   ' }), /店名/);
  assert.throws(() => buildConfig({ name: 'テスト', notifyOwner: 'line' }), /email.*none/);
});
