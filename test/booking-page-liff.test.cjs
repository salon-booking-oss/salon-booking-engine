'use strict';
// The booking page (examples/line-booking/public/app.js) run in a fake browser with a fake LIFF SDK.
// WEB予約 in an ordinary browser must never send the customer to the LINE login screen;
// inside the LINE app the page still logs in and ties the booking to the customer's LINE.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/app.js'), 'utf8');

// Any element: every property can be read, written or called.
function fakeElement() {
  const props = { value: '', textContent: '', hidden: true, style: { setProperty() {} } };
  const fn = () => fakeElement();
  return new Proxy(props, { get: (t, k) => (k in t ? t[k] : fn), set: (t, k, v) => { t[k] = v; return true; } });
}

async function openPage({ liffId = '1000000000-dummyLif', inClient, loggedIn, askEmail = false, lineUrl = '', friendFlag = true, friendshipError = false }) {
  const calls = [];
  const elements = new Map();
  const $ = id => { if (!elements.has(id)) elements.set(id, fakeElement()); return elements.get(id); };
  const liff = {
    init: async o => { calls.push(['init', o.liffId]); },
    isInClient: () => inClient,
    isLoggedIn: () => loggedIn,
    login: () => { calls.push(['login']); },
    getIDToken: () => 'id-token',
    getProfile: async () => ({ displayName: 'LINEの名前' }),
    getFriendship: async () => {
      calls.push(['getFriendship']);
      if (friendshipError) throw new Error('not_linked');
      return { friendFlag };
    },
    openWindow: opts => { calls.push(['openWindow', opts]); }
  };
  const document = {
    getElementById: $,
    documentElement: { style: { setProperty() {} } },
    createElement: tag => (tag === 'script' ? {} : fakeElement()),
    head: { append: s => { calls.push(['sdk']); setImmediate(s.onload); } },
    addEventListener() {}
  };
  const fetched = [];
  const fetch = async url => { fetched.push(url); return { ok: true, status: 200, json: async () => ({ menus: [] }) }; };
  const window = { SALON: { name: 'テストヘア', timeZone: 'Asia/Tokyo', liffId, askEmail, lineUrl }, scrollTo() {}, addEventListener() {} };
  const errors = [];
  const ctx = vm.createContext({ window, document, liff, fetch, crypto: { randomUUID: () => 'x' }, Intl, Date, Math, JSON, Promise, URLSearchParams,
    console: { error: e => errors.push(e), log() {} } });
  vm.runInContext(APP, ctx);
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  return { calls, fetched, errors, $ };
}

test('WEB予約 in an ordinary browser: no LINE login, the menus load and the customer books on the web', async () => {
  const p = await openPage({ inClient: false, loggedIn: false });
  assert.deepEqual(p.calls.filter(c => c[0] === 'login'), []);
  assert.ok(p.fetched.includes('/api/menus'));
  assert.equal(p.$('line-status').hidden, true);
  assert.equal(p.$('name').value, '');
  assert.deepEqual(p.errors, []);
});

test('LINE予約 inside the LINE app, not logged in yet: goes to LINE login (and stops there)', async () => {
  const p = await openPage({ inClient: true, loggedIn: false });
  assert.deepEqual(p.calls.filter(c => c[0] === 'login'), [['login']]);
  assert.deepEqual(p.fetched, []);
});

test('inside the LINE app, logged in: name from LINE, LINE通知 notice, no extra login', async () => {
  const p = await openPage({ inClient: true, loggedIn: true });
  assert.deepEqual(p.calls.filter(c => c[0] === 'login'), []);
  assert.equal(p.$('name').value, 'LINEの名前');
  assert.equal(p.$('line-status').hidden, false);
  assert.ok(p.fetched.includes('/api/menus'));
});

test('ordinary browser with a LINE login left over: still a plain WEB booking (no LINE通知, no LINE name)', async () => {
  const p = await openPage({ inClient: false, loggedIn: true });
  assert.deepEqual(p.calls.filter(c => c[0] === 'login'), []);
  assert.equal(p.$('line-status').hidden, true);
  assert.equal(p.$('name').value, '');
  assert.ok(p.fetched.includes('/api/menus'));
});

test('no LIFF id (e.g. the GitHub Pages demo): the LINE SDK is not even loaded', async () => {
  const p = await openPage({ liffId: null, inClient: false, loggedIn: false });
  assert.deepEqual(p.calls, []);
  assert.ok(p.fetched.includes('/api/menus'));
});

test('askEmail: shown and required for WEB booking, hidden when opened inside LINE (LIFF) as friend', async () => {
  const web = await openPage({ inClient: false, loggedIn: false, askEmail: true });
  assert.equal(web.$('emailField').hidden, false);
  assert.equal(web.$('email').required, true);
  const line = await openPage({ inClient: true, loggedIn: true, askEmail: true, friendFlag: true });
  assert.equal(line.$('emailField').hidden, true);
  assert.notEqual(line.$('email').required, true);
  assert.equal(line.$('line-status').hidden, false);
  assert.equal(line.$('line-status').textContent, 'ご予約の内容はLINEにもお送りします。');
});

test('LIFF not-friend (friendFlag=false): hides LINE notice, shows friend prompt + add button + optional email + empty-email warning', async () => {
  const p = await openPage({ inClient: true, loggedIn: true, askEmail: true, lineUrl: 'https://lin.ee/example', friendFlag: false });
  assert.equal(p.$('line-status').hidden, true);
  assert.equal(p.$('lineFriendBox').hidden, false);
  assert.equal(p.$('lineFriendMsg').textContent, 'LINEでお知らせを受け取るには、公式アカウントの友だち追加が必要です。');
  assert.equal(p.$('lineAddFriendBtn').hidden, false);
  p.$('lineAddFriendBtn').onclick();
  const opened = p.calls.filter(c => c[0] === 'openWindow');
  assert.equal(opened.length, 1);
  assert.equal(opened[0][1].url, 'https://lin.ee/example');
  assert.equal(opened[0][1].external, true);
  assert.equal(p.$('emailField').hidden, false);
  assert.equal(p.$('email').required, false);
  assert.equal(p.$('emailNoNoticeWarn').hidden, false);
  assert.equal(p.$('emailNoNoticeWarn').textContent, 'メールも入れない場合、ご予約の確認やリマインドは届きません');

  // Without salon.lineUrl -> add button stays hidden
  const pNoUrl = await openPage({ inClient: true, loggedIn: true, askEmail: true, lineUrl: '', friendFlag: false });
  assert.equal(pNoUrl.$('lineFriendBox').hidden, false);
  assert.equal(pNoUrl.$('lineAddFriendBtn').hidden, true);
});

test('LIFF getFriendship fails: hides LINE notice and friend box, shows optional email field', async () => {
  const p = await openPage({ inClient: true, loggedIn: true, askEmail: true, lineUrl: 'https://lin.ee/example', friendshipError: true });
  assert.equal(p.$('line-status').hidden, true);
  assert.equal(p.$('lineFriendBox').hidden, true);
  assert.equal(p.$('emailField').hidden, false);
  assert.equal(p.$('email').required, false);
  assert.equal(p.$('emailNoNoticeWarn').hidden, true);
});
