'use strict';
// Tests for opt-in customer info persistence in localStorage (examples/line-booking/public/app.js + index.html).
// Uses the exact same functions exported by app.js and also drives the full booking page flow in a fake browser.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_PATH = path.join(__dirname, '../examples/line-booking/public/app.js');
const HTML_PATH = path.join(__dirname, '../examples/line-booking/public/index.html');
const APP_SRC = fs.readFileSync(APP_PATH, 'utf8');
const {
  customerStorageKey,
  canUseStorage,
  loadRememberedCustomer,
  saveRememberedCustomer,
  clearRememberedCustomer
} = require(APP_PATH);

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); }
  };
}

function throwingStorage() {
  return {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError'); }
  };
}

function fakeElement() {
  const listeners = {};
  const props = {
    value: '',
    textContent: '',
    hidden: true,
    checked: false,
    disabled: false,
    required: false,
    href: '',
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {} },
    tBodies: [{ rows: [] }],
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    getBoundingClientRect: () => ({ top: 0, height: 30 }),
    querySelector: () => fakeElement(),
    append() {},
    focus() {},
    setAttribute() {}
  };
  const fn = () => fakeElement();
  return new Proxy(props, {
    get: (t, k) => (k in t ? t[k] : fn),
    set: (t, k, v) => { t[k] = v; return true; }
  });
}

async function openBookingPage({
  salonName = 'テストヘア',
  askEmail = true,
  emailInLine = false,
  liffId = null,
  inClient = false,
  loggedIn = false,
  localStorage = fakeStorage(),
  localStorageGetterThrows = false,
  postResponse = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, reservation: { id: 'r1', status: 'confirmed' }, cancelUrl: 'https://example/cancel' })
  })
} = {}) {
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, fakeElement());
    return elements.get(id);
  };
  const posted = [];
  const fetch = async (url, opts) => {
    if (url === '/api/menus') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ menus: [{ id: 'cut', name: 'カット', priceYen: 4000, durationMinutes: 60 }] })
      };
    }
    if (String(url).startsWith('/api/availability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          '2026-12-10': {
            state: 'allowed',
            closed: false,
            open: '10:00',
            close: '19:00',
            durationMinutes: 60,
            pricing: { total: { minYen: 4000, maxYen: 4000 }, discount: { amountYen: 0 } },
            availableStartTimes: ['10:00']
          }
        })
      };
    }
    if (url === '/api/reservations') {
      posted.push(JSON.parse(opts.body));
      return postResponse(opts);
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const liff = {
    init: async () => {},
    isInClient: () => inClient,
    isLoggedIn: () => loggedIn,
    login: () => {},
    getIDToken: () => 'id-token-1',
    getProfile: async () => ({ displayName: 'LINE太郎' }),
    getFriendship: async () => ({ friendFlag: true })
  };
  const menuButtons = [];
  const slotButtons = [];
  const document = {
    title: '',
    getElementById: $,
    documentElement: { style: { setProperty() {} } },
    createElement: tag => {
      if (tag === 'script') return {};
      const node = fakeElement();
      if (tag === 'button') {
        const orig = node;
        return new Proxy(orig, {
          set(t, k, v) {
            t[k] = v;
            if (k === 'className' && v === 'menu-card') menuButtons.push(t);
            if (k === 'textContent' && v === '◎') slotButtons.push(t);
            return true;
          }
        });
      }
      return node;
    },
    head: { append: s => setImmediate(s.onload) },
    addEventListener() {}
  };
  const window = {
    SALON: { name: salonName, timeZone: 'Asia/Tokyo', liffId, askEmail, ...(emailInLine ? { emailInLine: true } : {}) },
    scrollTo() {},
    addEventListener() {}
  };
  if (localStorageGetterThrows) {
    Object.defineProperty(window, 'localStorage', {
      get() { throw new Error('SecurityError'); }
    });
  } else {
    window.localStorage = localStorage;
  }
  const errors = [];
  // The page builds its calendar from "today"; pin the clock to the mocked availability day
  // (2026-12-10 12:00 JST) so the test does not break once that date is in the past.
  const PAGE_NOW = Date.parse('2026-12-10T03:00:00.000Z');
  class PageDate extends Date {
    constructor(...args) { if (args.length) super(...args); else super(PAGE_NOW); }
    static now() { return PAGE_NOW; }
  }
  const ctx = vm.createContext({
    window,
    document,
    liff,
    fetch,
    history: { pushState() {}, replaceState() {} },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => {},
    crypto: { randomUUID: () => 'req-uuid-1' },
    Intl, Date: PageDate, Math, JSON, Promise, URLSearchParams, Map, Set, Object, Array, Number, String, Error,
    console: { error: e => errors.push(e), log() {} }
  });
  vm.runInContext(APP_SRC, ctx);
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  await flush();

  async function selectSlotAndSubmit() {
    // 1. Pick menu
    menuButtons[0].onclick();
    await flush();
    // 2. Open date step and pick ◎ slot
    $('toDate').onclick();
    await flush();
    slotButtons[0].onclick();
    await flush();
    // 3. Submit booking
    await $('submitBtn').onclick();
    await flush();
  }

  return { $, posted, errors, localStorage, selectSlotAndSubmit, flush };
}

test('storage helpers: key per salon, save/load/clear, and shape validation', () => {
  assert.equal(customerStorageKey('テストヘア'), 'salon-booking:customer:テストヘア');
  assert.notEqual(customerStorageKey('サロンA'), customerStorageKey('サロンB'));

  const st = fakeStorage();
  assert.equal(canUseStorage(st), true);

  const ok = saveRememberedCustomer(
    st,
    'サロンA',
    { name: ' 山田 花子 ', phone: ' 090-1234-5678 ', email: ' hanako@example.com ', note: '無視されるべき' },
    () => new Date('2026-12-10T03:00:00.000Z')
  );
  assert.equal(ok, true);

  // Stored JSON has ONLY { v: 1, name, phone, email, savedAt }
  const raw = JSON.parse(st.getItem('salon-booking:customer:サロンA'));
  assert.deepEqual(raw, {
    v: 1,
    name: '山田 花子',
    phone: '090-1234-5678',
    email: 'hanako@example.com',
    savedAt: '2026-12-10T03:00:00.000Z'
  });

  // Other salon does not see サロンA's data
  assert.equal(loadRememberedCustomer(st, 'サロンB'), null);
  assert.deepEqual(loadRememberedCustomer(st, 'サロンA'), raw);

  // Clear removes the key
  clearRememberedCustomer(st, 'サロンA');
  assert.equal(st.getItem('salon-booking:customer:サロンA'), null);
  assert.equal(loadRememberedCustomer(st, 'サロンA'), null);
});

test('storage helpers: corrupt JSON, wrong shape, over-length values are silently discarded; throwing storage never crashes', () => {
  const key = customerStorageKey('テストヘア');
  const badValues = [
    '{not-json',
    '[]',
    '"string"',
    JSON.stringify({ v: 2, name: 'a', phone: '090', email: '', savedAt: '2026-12-10T00:00:00Z' }),
    JSON.stringify({ v: 1, name: 123, phone: '090', email: '', savedAt: '2026-12-10T00:00:00Z' }),
    JSON.stringify({ v: 1, name: 'a', phone: '090', email: '' }), // missing savedAt
    JSON.stringify({ v: 1, name: 'あ'.repeat(41), phone: '090', email: '', savedAt: '2026-12-10T00:00:00Z' }),
    JSON.stringify({ v: 1, name: 'a', phone: '0'.repeat(41), email: '', savedAt: '2026-12-10T00:00:00Z' }),
    JSON.stringify({ v: 1, name: 'a', phone: '090', email: 'a'.repeat(255), savedAt: '2026-12-10T00:00:00Z' }),
    JSON.stringify({ v: 1, name: '', phone: '', email: '', savedAt: '2026-12-10T00:00:00Z' })
  ];
  for (const bad of badValues) {
    const st = fakeStorage({ [key]: bad });
    assert.equal(loadRememberedCustomer(st, 'テストヘア'), null, 'must reject: ' + bad.slice(0, 40));
    assert.equal(st.getItem(key), null, 'corrupt value must be silently removed');
  }

  // Throwing storage never throws
  const broken = throwingStorage();
  assert.equal(canUseStorage(broken), false);
  assert.equal(loadRememberedCustomer(broken, 'テストヘア'), null);
  assert.equal(saveRememberedCustomer(broken, 'テストヘア', { name: 'a', phone: '090', email: '' }), false);
  assert.equal(clearRememberedCustomer(broken, 'テストヘア'), false);
});

test('booking page: checked + booking success saves to localStorage without adding fields to server payload; unchecked + success clears old data', async () => {
  const st = fakeStorage();
  const p1 = await openBookingPage({ localStorage: st });

  // Initially unchecked and clear button hidden
  assert.equal(p1.$('rememberField').hidden, false);
  assert.equal(p1.$('rememberCustomer').checked, false);
  assert.equal(p1.$('clearRemembered').hidden, true);

  // Fill fields, check remember, submit successfully
  p1.$('name').value = '佐藤 健';
  p1.$('phone').value = '090-1111-2222';
  p1.$('email').value = 'ken@example.com';
  p1.$('note').value = '短めでお願いします';
  p1.$('cancelPolicy').checked = true;
  p1.$('rememberCustomer').checked = true;
  await p1.selectSlotAndSubmit();

  assert.equal(p1.$('completedPanel').hidden, false);
  assert.equal(p1.posted.length, 1);
  // Server payload MUST NOT contain any remember flag
  assert.deepEqual(Object.keys(p1.posted[0]).sort(), ['customer', 'date', 'lineIdToken', 'menuIds', 'note', 'requestId', 'time', 'variants']);
  assert.deepEqual(p1.posted[0].customer, { name: '佐藤 健', phone: '090-1111-2222', email: 'ken@example.com' });

  // Saved in localStorage (only name/phone/email, never note)
  const saved = loadRememberedCustomer(st, 'テストヘア');
  assert.equal(saved.name, '佐藤 健');
  assert.equal(saved.phone, '090-1111-2222');
  assert.equal(saved.email, 'ken@example.com');
  assert.equal('note' in saved, false);

  // Reopen page -> prefilled, checkbox checked, clear button shown
  const p2 = await openBookingPage({ localStorage: st });
  assert.equal(p2.$('name').value, '佐藤 健');
  assert.equal(p2.$('phone').value, '090-1111-2222');
  assert.equal(p2.$('email').value, 'ken@example.com');
  assert.equal(p2.$('note').value, '');
  assert.equal(p2.$('cancelPolicy').checked, false);
  assert.equal(p2.$('rememberCustomer').checked, true);
  assert.equal(p2.$('clearRemembered').hidden, false);

  // Uncheck remember + submit successfully -> previous saved info is cleared
  p2.$('rememberCustomer').checked = false;
  p2.$('cancelPolicy').checked = true;
  await p2.selectSlotAndSubmit();
  assert.equal(p2.$('completedPanel').hidden, false);
  assert.equal(st.getItem(customerStorageKey('テストヘア')), null);
});

test('booking page: failed booking (409, 429, network error) neither saves nor deletes remembered data', async () => {
  const key = customerStorageKey('テストヘア');
  const existing = JSON.stringify({
    v: 1,
    name: '前の名前',
    phone: '090-0000-0000',
    email: 'old@example.com',
    savedAt: '2026-12-09T00:00:00.000Z'
  });

  // 1) 409 conflict with remember unchecked -> must NOT delete existing
  const st409 = fakeStorage({ [key]: existing });
  const p409 = await openBookingPage({
    localStorage: st409,
    postResponse: async () => ({ ok: false, status: 409, json: async () => ({ ok: false, code: 'slot_taken' }) })
  });
  p409.$('rememberCustomer').checked = false;
  await p409.selectSlotAndSubmit();
  assert.equal(st409.getItem(key), existing, '409 must not delete existing remembered info');

  // 2) 429 daily_limit_reached with remember checked -> must NOT save new info
  const st429 = fakeStorage();
  const p429 = await openBookingPage({
    localStorage: st429,
    postResponse: async () => ({ ok: false, status: 429, json: async () => ({ ok: false, code: 'daily_limit_reached' }) })
  });
  p429.$('name').value = '新規';
  p429.$('phone').value = '090-9999-8888';
  p429.$('email').value = 'new@example.com';
  p429.$('rememberCustomer').checked = true;
  await p429.selectSlotAndSubmit();
  assert.equal(st429.getItem(key), null, '429 must not save');

  // 3) Network error with remember unchecked -> must NOT delete existing
  const stNet = fakeStorage({ [key]: existing });
  const pNet = await openBookingPage({
    localStorage: stNet,
    postResponse: async () => { throw new Error('network down'); }
  });
  pNet.$('rememberCustomer').checked = false;
  await pNet.selectSlotAndSubmit();
  assert.equal(stNet.getItem(key), existing, 'network error must not delete existing');
});

test('booking page: clear button wipes storage, empties 3 fields, and unchecks checkbox', async () => {
  const st = fakeStorage();
  saveRememberedCustomer(st, 'テストヘア', { name: '田中', phone: '080-1111-2222', email: 'tanaka@example.com' });
  const p = await openBookingPage({ localStorage: st });

  assert.equal(p.$('clearRemembered').hidden, false);
  p.$('clearRemembered').onclick();

  assert.equal(st.getItem(customerStorageKey('テストヘア')), null);
  assert.equal(p.$('name').value, '');
  assert.equal(p.$('phone').value, '');
  assert.equal(p.$('email').value, '');
  assert.equal(p.$('rememberCustomer').checked, false);
  assert.equal(p.$('clearRemembered').hidden, true);
});

test('booking page: unavailable/throwing localStorage hides checkbox and still allows booking normally', async () => {
  const p = await openBookingPage({ localStorageGetterThrows: true });
  assert.equal(p.$('rememberField').hidden, true);
  assert.deepEqual(p.errors, []);

  p.$('name').value = 'プライベート 太郎';
  p.$('phone').value = '090-3333-4444';
  p.$('email').value = 'priv@example.com';
  p.$('cancelPolicy').checked = true;
  await p.selectSlotAndSubmit();
  assert.equal(p.$('completedPanel').hidden, false);
  assert.equal(p.posted.length, 1);
  assert.deepEqual(p.errors, []);
});

test('booking page in LINE (LIFF): fills phone & remembered name, keeps email hidden/empty, and saves with empty email', async () => {
  const st = fakeStorage();
  saveRememberedCustomer(st, 'テストヘア', { name: '記憶 太郎', phone: '090-5555-6666', email: 'web@example.com' });

  const p = await openBookingPage({ localStorage: st, liffId: '1000000000-dummy', inClient: true, loggedIn: true, askEmail: true });
  assert.equal(p.$('emailField').hidden, true);
  assert.equal(p.$('name').value, '記憶 太郎');
  assert.equal(p.$('phone').value, '090-5555-6666');
  assert.equal(p.$('email').value, '', 'email must stay empty in LIFF');
  assert.equal(p.$('rememberField').hidden, false);
  assert.equal(p.$('rememberLabel').textContent, '次回のために、お名前・電話番号をこの端末に記憶する', 'no email field, so the sentence leaves email out');
  assert.equal(p.$('rememberCustomer').checked, true);

  // Submit in LIFF -> saves with email: ''
  await p.selectSlotAndSubmit();
  const saved = loadRememberedCustomer(st, 'テストヘア');
  assert.equal(saved.name, '記憶 太郎');
  assert.equal(saved.phone, '090-5555-6666');
  assert.equal(saved.email, '');
});

test('booking page in LINE with emailInLine: friends see an optional email field and it is sent', async () => {
  const p = await openBookingPage({ liffId: '1000000000-dummy', inClient: true, loggedIn: true, askEmail: true, emailInLine: true });
  assert.equal(p.$('emailField').hidden, false);
  assert.equal(p.$('emailLabel').textContent, 'メールアドレス（任意）');
  assert.match(p.$('emailHint').textContent, /LINEでお送りします/);
  assert.notEqual(p.$('rememberLabel').textContent, '次回のために、お名前・電話番号をこの端末に記憶する', 'email field shown, so the sentence keeps email');
  p.$('email').value = 'friend@example.com';
  await p.selectSlotAndSubmit();
  assert.equal(p.posted.length, 1);
  assert.equal(p.posted[0].customer.email, 'friend@example.com');
});

test('index.html and app.js have required remember UI copy and use no innerHTML / confirm / alert', () => {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  assert.match(html, /次回のために、お名前・電話番号・メールアドレスをこの端末に記憶する/);
  assert.match(html, /共用のパソコン・タブレットではチェックしないでください/);
  assert.match(html, /記憶した情報を消す/);
  assert.doesNotMatch(APP_SRC, /\binnerHTML\b/);
  assert.doesNotMatch(APP_SRC, /\b(window\.)?(confirm|alert)\s*\(/);
});
