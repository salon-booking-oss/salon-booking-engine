#!/usr/bin/env node
'use strict';
// Builds my-salon.json from installer answers, using examples/sample-salon/config.json as the base.
// Exports functions for unit tests and also runs directly from the command line.

const fs = require('node:fs');
const path = require('node:path');
const { normalizeConfig } = require('../src/config.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const SAMPLE_CONFIG_PATH = path.join(REPO_ROOT, 'examples', 'sample-salon', 'config.json');
const DEFAULT_OUTPUT_PATH = path.join(REPO_ROOT, 'my-salon.json');
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function loadSampleConfig() {
  return JSON.parse(fs.readFileSync(SAMPLE_CONFIG_PATH, 'utf8'));
}

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'y') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === 'n') return false;
  throw new Error(`真偽値（true / false）で指定してください: ${value}`);
}

function buildConfig(options = {}) {
  const sample = loadSampleConfig();

  const name = options.name;
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('店名（name）は必須です');
  }

  const address = options.address === undefined || options.address === null ? '' : String(options.address);
  const phone = options.phone === undefined || options.phone === null ? '' : String(options.phone);
  const phoneBooking = parseBool(options.phoneBooking, false);

  const notifyOwner = options.notifyOwner === undefined || options.notifyOwner === null || options.notifyOwner === ''
    ? 'none'
    : String(options.notifyOwner).trim();
  if (notifyOwner !== 'email' && notifyOwner !== 'none') {
    throw new Error('店主へのお知らせ（notifyOwner）は "email" か "none" を指定してください');
  }

  const useEmail = notifyOwner === 'email';
  const weekly = {};
  for (const day of WEEKDAYS) {
    weekly[day] = { open: '10:00', close: '19:00' };
  }

  const config = {
    salon: {
      name,
      timeZone: 'Asia/Tokyo'
    },
    features: {
      homepage: true,
      aiReception: false,
      karte: true
    },
    notify: {
      owner: notifyOwner,
      customer: {
        line: true,
        email: useEmail
      },
      reminder: {
        enabled: true,
        daysBefore: 1,
        time: '19:00'
      }
    },
    site: {
      address,
      access: '',
      phone,
      phoneBooking,
      instagramUrl: '',
      mapUrl: '',
      lineUrl: '',
      themeColor: sample.site.themeColor
    },
    booking: JSON.parse(JSON.stringify(sample.booking)),
    businessHours: {
      weekly,
      closedRules: [],
      specialDays: {}
    },
    menus: [
      {
        id: 'cut',
        name: 'カット（仮）',
        category: 'カット',
        priceYen: 4000,
        durationMinutes: 60
      }
    ],
    coupons: [],
    rules: {
      contains: [],
      normalizations: [],
      exclusions: [],
      combinationDurations: [],
      pairDiscounts: []
    }
  };

  // Validate with the exact same validator as scripts/check-config.cjs (src/config.cjs).
  normalizeConfig(config);
  return config;
}

function writeConfigFile(filePath, options) {
  const target = filePath || DEFAULT_OUTPUT_PATH;
  if (fs.existsSync(target)) {
    return { written: false, path: target, config: null };
  }
  const config = buildConfig(options);
  const json = JSON.stringify(config, null, 2) + '\n';
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  try {
    fs.writeFileSync(target, json, { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      return { written: false, path: target, config: null };
    }
    throw err;
  }
  return { written: true, path: target, config };
}

function parseCliArgs(argv, env = process.env) {
  const opts = {
    name: env.SALON_NAME,
    address: env.SALON_ADDRESS !== undefined ? env.SALON_ADDRESS : '',
    phone: env.SALON_PHONE !== undefined ? env.SALON_PHONE : '',
    phoneBooking: env.SALON_PHONE_BOOKING !== undefined ? env.SALON_PHONE_BOOKING : 'false',
    notifyOwner: env.SALON_NOTIFY_OWNER !== undefined ? env.SALON_NOTIFY_OWNER : 'none',
    output: env.SALON_OUTPUT || DEFAULT_OUTPUT_PATH
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} の値がありません`);
      return argv[++i];
    };
    if (arg === '--name') opts.name = next();
    else if (arg === '--address') opts.address = next();
    else if (arg === '--phone') opts.phone = next();
    else if (arg === '--phone-booking') opts.phoneBooking = next();
    else if (arg === '--notify-owner') opts.notifyOwner = next();
    else if (arg === '--output' || arg === '-o') opts.output = next();
    else throw new Error(`不明な引数です: ${arg}`);
  }
  return opts;
}

if (require.main === module) {
  try {
    const opts = parseCliArgs(process.argv.slice(2), process.env);
    const res = writeConfigFile(opts.output, opts);
    if (!res.written) {
      console.log(`前に作った設定を使います: ${res.path}`);
    } else {
      console.log(`設定ファイルを作成しました: ${res.path}`);
    }
  } catch (err) {
    console.error('NG: ' + (err && err.message ? err.message : String(err)));
    process.exit(1);
  }
}

module.exports = {
  buildConfig,
  writeConfigFile,
  parseBool,
  parseCliArgs,
  DEFAULT_OUTPUT_PATH
};
