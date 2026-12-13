'use strict';
// The homepage's hours table must show the hours in effect today (businessHours.schedule),
// the same hours the booking page and availability use.
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeConfig } = require('../src/index.cjs');
const { renderHomepage } = require('../examples/line-booking/homepage.cjs');
const sample = require('../examples/sample-salon/config.json');

const SITE = { address: '東京都どこか1-2-3', phone: '03-0000-0000' };
const NEW_RULE = {
  from: '2026-12-01',
  weekly: {
    mon: { open: '11:00', close: '20:00' }, tue: null, wed: { open: '11:00', close: '20:00' },
    thu: { open: '11:00', close: '20:00' }, fri: { open: '11:00', close: '20:00' },
    sat: { open: '11:00', close: '20:00' }, sun: { open: '11:00', close: '20:00' }
  },
  closedRules: []
};
const configWith = schedule => normalizeConfig({
  ...sample,
  features: { ...(sample.features || {}), homepage: true },
  site: SITE,
  businessHours: { ...sample.businessHours, schedule }
});
const hoursTable = html => html.match(/<h2>営業時間<\/h2><table>(.*?)<\/table>/s)[1];

test('homepage: hours table follows a business-hours change once it takes effect', () => {
  const config = configWith([NEW_RULE]);
  const after = hoursTable(renderHomepage(config, { now: new Date('2026-12-02T03:00:00Z') }));
  assert.match(after, /<th>火<\/th><td>定休日<\/td>/);
  assert.match(after, /11:00〜20:00/);
  assert.doesNotMatch(after, /10:30〜19:00/);
  assert.doesNotMatch(after, /第1・3日曜日はお休み/);
});

test('homepage: hours table keeps the current hours before a change takes effect', () => {
  const config = configWith([NEW_RULE]);
  const before = hoursTable(renderHomepage(config, { now: new Date('2026-11-30T03:00:00Z') }));
  assert.match(before, /<th>月<\/th><td>定休日<\/td>/);
  assert.match(before, /10:30〜19:00/);
  assert.match(before, /第1・3日曜日はお休み/);
  assert.doesNotMatch(before, /11:00〜20:00/);
});
