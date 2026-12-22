'use strict';
// Tests for admin wide layout (iPad / desktop), dynamic px-per-minute scaling,
// compact 1-line short events, left sidebar navigation, shared settings renderer,
// sessionStorage section persistence, resize handling, and /admin-layout.js serving.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const AdminTime = require('../examples/line-booking/public/admin-time.js');
const AdminLayout = require('../examples/line-booking/public/admin-layout.js');
const AdminMenu = require('../examples/line-booking/public/admin-menu.js');
const AdminSettingsId = require('../examples/line-booking/public/admin-settings-id.js');
const { normalizeCancelReasons, normalizeFaq } = require('../src/config.cjs');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const ADMIN_HTML_PATH = path.join(__dirname, '../examples/line-booking/public/admin.html');
const ADMIN_LAYOUT_PATH = path.join(__dirname, '../examples/line-booking/public/admin-layout.js');
const ADMIN_HTML = fs.readFileSync(ADMIN_HTML_PATH, 'utf8');
const ADMIN_SCRIPT = ADMIN_HTML.match(/<script>([\s\S]*?)<\/script>/)[1];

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

// Minimal DOM tree supporting querySelector/append/textContent/attrs/events for running admin.html's script.
class FakeTextNode {
  constructor(text) { this.nodeType = 3; this._text = String(text); }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
}

class FakeElement {
  constructor(tagName = 'div', id = '') {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.id = id;
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.type = '';
    this.value = '';
    this.title = '';
    this.name = '';
    this.placeholder = '';
    this.dataset = {};
    this.style = {};
    this.attrs = {};
    this.childNodes = [];
    this.options = [];
    this.parentNode = null;
    this.listeners = {};
    this.onclick = null;
    this.scrollTop = 0;
    this.clientHeight = 0;
    this.offsetHeight = 0;
    this.classList = {
      add: (...cls) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.add(c);
        this.className = [...set].join(' ');
      },
      remove: (...cls) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.delete(c);
        this.className = [...set].join(' ');
      },
      contains: c => this.className.split(/\s+/).filter(Boolean).includes(c)
    };
  }
  get textContent() {
    return this.childNodes.map(n => n.textContent).join('');
  }
  set textContent(v) {
    this.childNodes = [];
    const s = v === null || v === undefined ? '' : String(v);
    if (s !== '') this.childNodes.push(new FakeTextNode(s));
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n === null || n === undefined) continue;
      const node = typeof n === 'string' ? new FakeTextNode(n) : n;
      node.parentNode = this;
      this.childNodes.push(node);
      if (this.tagName === 'SELECT' && node.tagName === 'OPTION') this.options.push(node);
    }
  }
  prepend(...nodes) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = typeof nodes[i] === 'string' ? new FakeTextNode(nodes[i]) : nodes[i];
      node.parentNode = this;
      this.childNodes.unshift(node);
    }
  }
  insertBefore(node, ref) {
    const idx = this.childNodes.indexOf(ref);
    node.parentNode = this;
    if (idx === -1) this.childNodes.push(node);
    else this.childNodes.splice(idx, 0, node);
    if (this.tagName === 'SELECT' && node.tagName === 'OPTION') {
      const oIdx = this.options.indexOf(ref);
      if (oIdx === -1) this.options.push(node);
      else this.options.splice(oIdx, 0, node);
    }
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatchEvent(type, ev = {}) {
    const event = {
      type,
      target: this,
      preventDefault() {},
      stopPropagation() {},
      ...ev
    };
    if (type === 'click' && typeof this.onclick === 'function') this.onclick(event);
    for (const fn of (this.listeners[type] || [])) fn(event);
  }
  click(ev = {}) { this.dispatchEvent('click', ev); }
  closest(sel) {
    let cur = this;
    const cls = sel.startsWith('.') ? sel.slice(1) : null;
    while (cur && cur.nodeType === 1) {
      if (cls && cur.classList.contains(cls)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  getBoundingClientRect() { return { top: 0, left: 0, width: 140, height: 600 }; }
  scrollIntoView() {}
  findAll(pred, out = []) {
    for (const c of this.childNodes) {
      if (c.nodeType !== 1) continue;
      if (pred(c)) out.push(c);
      c.findAll(pred, out);
    }
    return out;
  }
}

function makeFakeOption(text, value) {
  const opt = new FakeElement('option');
  opt.textContent = text;
  opt.value = value !== undefined ? String(value) : String(text);
  return opt;
}

function defaultSettingsPayload() {
  return {
    revision: 1,
    today: '2026-12-08',
    slotMinutes: 10,
    changedKeys: [],
    effective: {
      menus: [
        { id: 'cut', name: 'カット', category: 'カット', description: '', priceYen: 4000, priceMaxYen: 4000, priceFrom: false, durationMinutes: 60, online: true, hidden: false, sortOrder: 1 },
        { id: 'color', name: 'カラー', category: 'カラー', description: '', priceYen: 6000, priceMaxYen: 6000, priceFrom: false, durationMinutes: 90, online: true, hidden: false, sortOrder: 2 }
      ],
      booking: {
        sameDay: { enabled: true, leadMinutes: 60 },
        customerCancelMinutesBefore: 120,
        maxDaysAhead: 60,
        approval: { enabled: false },
        dailyLimits: { perPhone: 0, perEmail: 0, total: 0 },
        cancelReasons: [
          { id: 'customer_request', label: 'お客様のご都合', customerMessage: '承りました', notifyCustomer: true },
          { id: 'store', label: '店舗都合', customerMessage: '申し訳ありません', notifyCustomer: true }
        ]
      },
      businessHours: {
        weekly: {
          sun: { open: '10:00', close: '18:00' },
          mon: null,
          tue: { open: '10:00', close: '19:00' },
          wed: { open: '10:00', close: '19:00' },
          thu: { open: '10:00', close: '19:00' },
          fri: { open: '10:00', close: '19:00' },
          sat: { open: '10:00', close: '19:00' }
        },
        closedRules: [],
        schedule: []
      },
      notify: {
        owner: 'email',
        customer: { line: true, email: true },
        reminder: { enabled: true, time: '19:00' }
      },
      features: { aiReception: false },
      faq: []
    },
    activeBusinessHours: {
      weekly: {
        sun: { open: '10:00', close: '18:00' },
        mon: null,
        tue: { open: '10:00', close: '19:00' },
        wed: { open: '10:00', close: '19:00' },
        thu: { open: '10:00', close: '19:00' },
        fri: { open: '10:00', close: '19:00' },
        sat: { open: '10:00', close: '19:00' }
      },
      closedRules: []
    },
    channelStatus: { customerEmailReady: true },
    aiAvailability: { available: false, reason: '未設定' },
    backupInfo: { lastDownloadedAt: null }
  };
}

async function bootAdmin({
  width = 1180,
  calScrollHeight = 652,
  headHeight = 52,
  loggedIn = true,
  karteEnabled = true,
  sessionStorage = fakeStorage(),
  reservations = [],
  pendingList = [],
  openNotifications = [],
  customers = null,
  days = null,
  settingsPayload = null,
  hash = ''
} = {}) {
  let viewportWidth = width;
  const elements = new Map();
  const makeEl = (id, tag = 'div') => {
    const node = new FakeElement(tag, id);
    elements.set(id, node);
    return node;
  };

  // Pre-create all known static IDs from admin.html
  const knownIds = [
    'pageTitle', 'login', 'loginNotice', 'passwordLoginForm', 'password', 'passwordLoginBtn',
    'tokenLoginForm', 'token', 'tokenLoginBtn',
    'adminWorkspace', 'adminNav', 'adminContent',
    'pendingBar', 'notifBar', 'calendarSection', 'prevBtn', 'todayBtn', 'nextBtn', 'periodLabel',
    'viewWeek', 'viewDay', 'viewMonth', 'addBtn', 'settingsBtn', 'reloadBtn', 'calScroll', 'calGrid',
    'karte', 'k-new', 'k-q', 'k-search', 'k-all', 'k-list', 'k-more', 'k-detail', 'k-name', 'k-info',
    'k-stats', 'k-first-before', 'k-before-save', 'k-add-booking', 'k-merge', 'k-msg',
    'k-profile', 'k-profile-save', 'k-same-day', 'k-upcoming', 'k-past', 'k-notes-wrap', 'k-notes', 'k-delete',
    'settingsSection', 'settingsInlineBody',
    'account', 'sessionsList', 'logoutBtn', 'accountMsg',
    'error', 'modalBackdrop', 'modalPanel', 'modalTitle', 'modalClose', 'modalBody',
    'slotSheet', 'slotSheetTitle', 'slotSheetClose', 'slotSheetRes', 'slotSheetBlk'
  ];
  for (const id of knownIds) makeEl(id);

  // Hidden initial state matching HTML markup
  for (const id of ['login', 'adminWorkspace', 'pendingBar', 'notifBar', 'calendarSection', 'karte', 'k-more', 'k-detail', 'k-notes-wrap', 'settingsSection', 'account', 'modalBackdrop']) {
    elements.get(id).hidden = true;
  }

  // Left nav buttons matching HTML order
  const navButtons = AdminLayout.NAV_ITEMS.map(item => {
    const b = new FakeElement('button', item.id === 'karte' ? 'navKarteBtn' : '');
    b.type = 'button';
    b.className = 'admin-nav-btn';
    b.dataset.section = item.id;
    b.textContent = item.label;
    if (b.id) elements.set(b.id, b);
    elements.get('adminNav').append(b);
    return b;
  });

  // calScroll clientHeight reflects visibility
  const calScroll = elements.get('calScroll');
  Object.defineProperty(calScroll, 'clientHeight', {
    get() { return elements.get('calendarSection').hidden ? 0 : calScrollHeight; },
    set(v) { calScrollHeight = v; }
  });

  const body = new FakeElement('body');
  const docListeners = {};
  const winListeners = {};
  const timers = [];

  const document = {
    title: '予約カレンダー（お店用）',
    body,
    getElementById: id => elements.get(id) || null,
    querySelectorAll: sel => sel === '#adminNav .admin-nav-btn' ? navButtons : [],
    createElement: tag => {
      const node = new FakeElement(tag);
      Object.defineProperty(node, 'offsetHeight', {
        get() { return node.classList.contains('cal-head') ? headHeight : 0; }
      });
      return node;
    },
    createTextNode: txt => new FakeTextNode(txt),
    addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn); }
  };

  let isAuthenticated = loggedIn;
  const bizDays = days || {
    '2026-12-07': { closed: true, open: null, close: null, reason: 'regular_holiday' },
    '2026-12-08': { closed: false, open: '10:00', close: '19:00', reason: null },
    '2026-12-09': { closed: false, open: '10:00', close: '19:00', reason: null },
    '2026-12-10': { closed: false, open: '10:00', close: '19:00', reason: null },
    '2026-12-11': { closed: false, open: '10:00', close: '19:00', reason: null },
    '2026-12-12': { closed: false, open: '10:00', close: '19:00', reason: null },
    '2026-12-13': { closed: false, open: '10:00', close: '19:00', reason: null }
  };

  const apiCalls = [];
  const fetch = async (url, opts = {}) => {
    apiCalls.push({ url, method: opts.method || 'GET', body: opts.body });
    if (url === '/api/admin/login-mode') {
      return { ok: true, status: 200, json: async () => ({ passwordEnabled: true }) };
    }
    if (url === '/api/admin/login') {
      isAuthenticated = true;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (url === '/api/admin/logout') {
      isAuthenticated = false;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (!isAuthenticated) {
      return { ok: false, status: 401, json: async () => ({ code: 'unauthorized' }) };
    }
    if (url.startsWith('/api/admin/business-days')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          days: bizDays,
          admin: { calendarStart: '06:00', calendarEnd: '24:00' },
          slotMinutes: 10,
          timeZone: 'Asia/Tokyo',
          salonName: 'テスト美容室',
          menus: [{ id: 'cut', name: 'カット', priceYen: 4000, durationMinutes: 60 }],
          coupons: [],
          cancelReasons: []
        })
      };
    }
    if (url === '/api/admin/features') {
      return { ok: true, status: 200, json: async () => ({ karte: karteEnabled }) };
    }
    if (url.startsWith('/api/admin/reservations')) {
      const all = [...reservations, ...pendingList];
      return { ok: true, status: 200, json: async () => all };
    }
    if (url.startsWith('/api/admin/notifications')) {
      return { ok: true, status: 200, json: async () => openNotifications };
    }
    if (url === '/api/admin/sessions') {
      return { ok: true, status: 200, json: async () => [{ id: 's1', label: 'iPad Safari', current: true, createdAt: '2026-12-08T00:00:00Z', lastUsedAt: '2026-12-08T01:00:00Z' }] };
    }
    if (url === '/api/admin/settings') {
      const basePayload = settingsPayload ? JSON.parse(JSON.stringify(settingsPayload)) : defaultSettingsPayload();
      if (opts && opts.method === 'POST') {
        const body = JSON.parse(opts.body || '{}');
        const nextPayload = JSON.parse(JSON.stringify(basePayload));
        nextPayload.revision = (basePayload.revision || 1) + 1;
        if (body.patch?.booking?.cancelReasons) nextPayload.effective.booking.cancelReasons = body.patch.booking.cancelReasons;
        if (body.patch?.faq) nextPayload.effective.faq = body.patch.faq;
        return { ok: true, status: 200, json: async () => ({ ok: true, revision: nextPayload.revision, settings: nextPayload }) };
      }
      return { ok: true, status: 200, json: async () => basePayload };
    }
    if (url.startsWith('/api/admin/customers/')) {
      const cid = decodeURIComponent(url.split('/').pop());
      const custom = customers && customers[cid];
      return {
        ok: true,
        status: 200,
        json: async () => custom || ({
          id: cid,
          name: '山田 太郎',
          phone: '090-1234-5678',
          email: '',
          line: false,
          revision: 1,
          visitCount: 2,
          firstVisitDate: '2026-11-01',
          lastVisitDate: '2026-12-08',
          profileNote: '',
          upcoming: [],
          past: [],
          notes: []
        })
      };
    }
    if (url.startsWith('/api/admin/customers')) {
      const list = customers
        ? Object.values(customers).map(c => ({ id: c.id, name: c.name, phone: c.phone, visits: c.visitCount || 0, line: !!c.line }))
        : [{ id: 'cust-1', name: '山田 太郎', phone: '090-1234-5678', visits: 2, line: false }];
      return { ok: true, status: 200, json: async () => list };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  // Pin Date so anchorDate = 2026-12-08 (Tuesday in the 2026-12-07..12-13 week)
  const FixedDate = class extends Date {
    constructor(...args) {
      if (args.length === 0) super('2026-12-08T01:00:00.000Z');
      else super(...args);
    }
    static now() { return new Date('2026-12-08T01:00:00.000Z').getTime(); }
  };

  const windowObj = {
    get innerWidth() { return viewportWidth; },
    matchMedia: q => {
      const m = String(q).match(/min-width:\s*(\d+)px/);
      return { matches: m ? viewportWidth >= Number(m[1]) : false };
    },
    addEventListener: (t, fn) => { (winListeners[t] ||= []).push(fn); }
  };

  const sandbox = {
    console,
    Date: FixedDate,
    Intl,
    URLSearchParams,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    Promise,
    Error,
    encodeURIComponent,
    parseFloat,
    Option: makeFakeOption,
    crypto: { randomUUID: () => 'uuid-test-1' },
    document,
    window: windowObj,
    location: { hash },
    sessionStorage,
    fetch,
    AdminTime,
    AdminLayout,
    AdminMenu,
    AdminSettingsId,
    setTimeout: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: id => {
      const t = timers.find(x => x.id === id);
      if (t) t.cleared = true;
    }
  };
  sandbox.globalThis = sandbox;

  // Bind AdminLayout's defaultSessionStorage to this sandbox's sessionStorage by loading fresh module inside vm
  const layoutSrc = fs.readFileSync(ADMIN_LAYOUT_PATH, 'utf8');
  vm.runInNewContext(layoutSrc, sandbox);
  vm.runInNewContext(ADMIN_SCRIPT, sandbox);

  const flush = async () => {
    for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r));
  };
  await flush();

  const fireResize = async (newWidth, newCalScrollHeight = calScrollHeight) => {
    viewportWidth = newWidth;
    calScrollHeight = newCalScrollHeight;
    for (const fn of (winListeners.resize || [])) fn();
    // Run pending non-cleared timers
    const pending = timers.filter(t => !t.cleared);
    for (const t of pending) {
      t.cleared = true;
      t.fn();
    }
    await flush();
  };

  return {
    $,
    elements,
    navButtons,
    body,
    apiCalls,
    sessionStorage,
    flush,
    fireResize,
    getViewportWidth: () => viewportWidth
  };
  function $(id) { return elements.get(id); }
}

test('AdminLayout.calcPxPerMin: 10:00-19:00 @ 600px fits 9:30-19:30, clamps [0.6, 1.5], all-closed=1, mobile=1', () => {
  // 10:00-19:00 -> 9:30-19:30 = 600 min; containerHeight 600px -> 1.0 px/min
  assert.equal(
    AdminLayout.calcPxPerMin({ containerHeight: 600, open: '10:00', close: '19:00', isWide: true }),
    1
  );
  // 10:00-19:00 @ 480px -> 480 / 600 = 0.8 px/min
  assert.equal(
    AdminLayout.calcPxPerMin({ containerHeight: 480, open: '10:00', close: '19:00', isWide: true }),
    0.8
  );
  // Clamped at lower bound 0.6
  assert.equal(
    AdminLayout.calcPxPerMin({ containerHeight: 200, open: '08:00', close: '22:00', isWide: true }),
    0.6
  );
  // Clamped at upper bound 1.5
  assert.equal(
    AdminLayout.calcPxPerMin({ containerHeight: 1500, open: '10:00', close: '16:00', isWide: true }),
    1.5
  );
  // All-closed week returns 1
  assert.equal(
    AdminLayout.calcPxPerMin({
      containerHeight: 480,
      days: [{ closed: true }, { closed: true, open: null, close: null }],
      isWide: true
    }),
    1
  );
  // Mobile width always returns 1 regardless of container height
  assert.equal(
    AdminLayout.calcPxPerMin({ containerHeight: 480, open: '10:00', close: '19:00', isWide: false }),
    1
  );
  // Mixed week uses earliest open - 30m and latest close + 30m
  // Earliest 09:00 -> 08:30 (510), latest 20:00 -> 20:30 (1230), span = 720 min. 576 / 720 = 0.8
  assert.equal(
    AdminLayout.calcPxPerMin({
      containerHeight: 576,
      days: [
        { closed: true },
        { closed: false, open: '10:30', close: '19:00' },
        { closed: false, open: '09:00', close: '18:00' },
        { closed: false, open: '10:00', close: '20:00' }
      ],
      isWide: true
    }),
    0.8
  );
});

test('AdminLayout.yToMinutes: calculates accurate time with scaled pxPerMin (e.g. 0.8 from 9:30 at y=240 -> 14:30)', () => {
  // 9:30 = 570 min; y = 240px at 0.8 px/min => +300 min => 870 min = 14:30
  const m = AdminLayout.yToMinutes({ y: 240, startMin: 570, endMin: 1440, pxPerMin: 0.8, step: 10 });
  assert.equal(m, 870);
  assert.equal(AdminTime.toTime(m), '14:30');

  // Just before 14:30 (y = 239px -> 298.75 min -> floors to 290 min -> 14:20)
  assert.equal(
    AdminTime.toTime(AdminLayout.yToMinutes({ y: 239, startMin: 570, endMin: 1440, pxPerMin: 0.8, step: 10 })),
    '14:20'
  );

  // Scale 1.2 from 06:00 (360), y = 360px => +300 min => 11:00
  assert.equal(
    AdminTime.toTime(AdminLayout.yToMinutes({ y: 360, startMin: 360, endMin: 1440, pxPerMin: 1.2, step: 10 })),
    '11:00'
  );

  // Clamps to [startMin, endMin - step]
  assert.equal(AdminLayout.yToMinutes({ y: -50, startMin: 360, endMin: 1440, pxPerMin: 0.8, step: 10 }), 360);
  assert.equal(AdminLayout.yToMinutes({ y: 99999, startMin: 360, endMin: 1440, pxPerMin: 0.8, step: 10 }), 1430);
});

test('AdminLayout.isCompactEvent & calcEventHeightPx: 10 / 20 / 30 / 60 min reservations across scales', () => {
  // At pxPerMin = 1.0: < 30px is compact (10, 20 -> true; 30, 60 -> false)
  assert.equal(AdminLayout.isCompactEvent(10, 1.0), true);
  assert.equal(AdminLayout.isCompactEvent(20, 1.0), true);
  assert.equal(AdminLayout.isCompactEvent(30, 1.0), false);
  assert.equal(AdminLayout.isCompactEvent(60, 1.0), false);

  // At pxPerMin = 0.8: 30 * 0.8 = 24px < 30 -> compact; 60 * 0.8 = 48px -> normal
  assert.equal(AdminLayout.isCompactEvent(10, 0.8), true);
  assert.equal(AdminLayout.isCompactEvent(20, 0.8), true);
  assert.equal(AdminLayout.isCompactEvent(30, 0.8), true);
  assert.equal(AdminLayout.isCompactEvent(60, 0.8), false);

  // At pxPerMin = 0.6 (min scale): 60 * 0.6 = 36px -> still normal
  assert.equal(AdminLayout.isCompactEvent(10, 0.6), true);
  assert.equal(AdminLayout.isCompactEvent(20, 0.6), true);
  assert.equal(AdminLayout.isCompactEvent(30, 0.6), true);
  assert.equal(AdminLayout.isCompactEvent(60, 0.6), false);

  // At pxPerMin = 1.5 (max scale): 20 * 1.5 = 30px -> normal; 10 * 1.5 = 15px -> compact
  assert.equal(AdminLayout.isCompactEvent(10, 1.5), true);
  assert.equal(AdminLayout.isCompactEvent(20, 1.5), false);
  assert.equal(AdminLayout.isCompactEvent(30, 1.5), false);
  assert.equal(AdminLayout.isCompactEvent(60, 1.5), false);

  // Minimum height is always >= 20px even for 10-min event at 0.6 scale
  assert.equal(AdminLayout.calcEventHeightPx(10, 0.6), 20);
  assert.equal(AdminLayout.calcEventHeightPx(10, 1.0), 20);
  assert.equal(AdminLayout.calcEventHeightPx(60, 1.0), 58);
});

test('AdminLayout nav items & sessionStorage helpers: karte gating and safe storage fallback', () => {
  assert.equal(AdminLayout.NAV_ITEMS.some(x => x.id === 'days'), false);
  assert.deepEqual(
    AdminLayout.visibleNavItems({ karteEnabled: false }).map(x => x.id),
    ['calendar', 'settings', 'account']
  );
  assert.deepEqual(
    AdminLayout.visibleNavItems({ karteEnabled: true }).map(x => x.id),
    ['calendar', 'karte', 'settings', 'account']
  );
  assert.equal(AdminLayout.resolveActiveSection('days', { karteEnabled: true, isWide: true }), 'calendar');
  assert.equal(AdminLayout.resolveActiveSection('karte', { karteEnabled: false, isWide: true }), 'calendar');
  assert.equal(AdminLayout.resolveActiveSection('settings', { karteEnabled: true, isWide: false }), 'calendar');
  assert.equal(AdminLayout.resolveActiveSection('settings', { karteEnabled: true, isWide: true }), 'settings');
  assert.equal(AdminLayout.resolveActiveSection('bogus', { karteEnabled: true, isWide: true }), 'calendar');

  const st = fakeStorage();
  assert.equal(AdminLayout.loadActiveSection(st), 'calendar');
  assert.equal(AdminLayout.saveActiveSection('settings', st), true);
  assert.equal(AdminLayout.loadActiveSection(st), 'settings');
  assert.equal(AdminLayout.saveActiveSection('days', st), false);
  assert.equal(AdminLayout.saveActiveSection('invalid', st), false);
  assert.equal(AdminLayout.clearActiveSection(st), true);
  assert.equal(AdminLayout.loadActiveSection(st), 'calendar');

  // Legacy 'days' left in sessionStorage falls back cleanly to 'calendar'
  const legacyDays = fakeStorage({ [AdminLayout.ACTIVE_SECTION_KEY]: 'days' });
  assert.equal(AdminLayout.loadActiveSection(legacyDays), 'calendar');

  // Throwing storage never crashes
  const bad = throwingStorage();
  assert.equal(AdminLayout.saveActiveSection('karte', bad), false);
  assert.equal(AdminLayout.loadActiveSection(bad), 'calendar');
  assert.equal(AdminLayout.clearActiveSection(bad), false);
});

test('admin.html wide layout: short 10-min reservations render 1-line compact with title tooltip and side-by-side non-overlap', async () => {
  const reservations = [
    {
      id: 'res-short-confirmed',
      status: 'confirmed',
      start: { date: '2026-12-08', time: '16:00' },
      end: { date: '2026-12-08', time: '16:10' },
      durationMinutes: 10,
      customer: { name: '山田' },
      pricing: { items: [{ name: '前髪カット' }] }
    },
    {
      id: 'res-next',
      status: 'confirmed',
      start: { date: '2026-12-08', time: '16:10' },
      end: { date: '2026-12-08', time: '17:10' },
      durationMinutes: 60,
      customer: { name: '佐藤' },
      pricing: { items: [{ name: 'カット' }] }
    },
    {
      id: 'res-short-pending',
      status: 'pending',
      start: { date: '2026-12-09', time: '14:00' },
      end: { date: '2026-12-09', time: '14:10' },
      durationMinutes: 10,
      customer: { name: '鈴木' },
      pricing: { items: [{ name: '相談' }] }
    }
  ];

  // calScrollHeight = 532, headHeight = 52 -> availH = 480px; 10:00-19:00 -> span 600 min -> pxPerMin = 0.8
  const env = await bootAdmin({ width: 1180, calScrollHeight: 532, headHeight: 52, reservations });

  const evBtns = env.$('calGrid').findAll(n => n.tagName === 'BUTTON' && n.classList.contains('ev'));
  assert.equal(evBtns.length, 3);

  const shortConf = evBtns.find(b => b.dataset.id === 'res-short-confirmed');
  const nextLong = evBtns.find(b => b.dataset.id === 'res-next');
  const shortPend = evBtns.find(b => b.dataset.id === 'res-short-pending');

  // 10-min confirmed: compact 1-line, min height 20px, no menu, full title tooltip
  assert.equal(shortConf.classList.contains('ev-compact'), true);
  assert.equal(shortConf.style.height, '20px');
  assert.equal(shortConf.textContent, '16:00 山田 様');
  assert.equal(shortConf.title, '16:00〜16:10 山田 様（前髪カット）');

  // Back-to-back 16:10 booking placed side-by-side by layoutDayEvents (width calc(50% - 4px)) so 20px box is not covered
  assert.equal(shortConf.style.width, 'calc(50% - 4px)');
  assert.equal(nextLong.style.width, 'calc(50% - 4px)');
  assert.notEqual(shortConf.style.left, nextLong.style.left);

  // 60-min confirmed: normal multi-line (60 * 0.8 = 48px >= 30px)
  assert.equal(nextLong.classList.contains('ev-compact'), false);
  assert.equal(nextLong.style.height, '46px'); // 60 * 0.8 - 2
  assert.match(nextLong.textContent, /16:10–17:10/);
  assert.match(nextLong.textContent, /佐藤 様/);
  assert.match(nextLong.textContent, /カット/);
  assert.equal(nextLong.title, '16:10〜17:10 佐藤 様（カット）');

  // 10-min pending: compact 1-line with tiny 承 badge before name, no menu
  assert.equal(shortPend.classList.contains('ev-compact'), true);
  assert.equal(shortPend.style.height, '20px');
  assert.equal(shortPend.textContent, '14:00 承鈴木 様');
  assert.equal(shortPend.title, '［承認待ち］14:00〜14:10 鈴木 様（相談）');
  const miniTag = shortPend.findAll(n => n.classList.contains('ev-tag-mini'));
  assert.equal(miniTag.length, 1);
  assert.equal(miniTag[0].textContent, '承');

  // Empty-space click on day column at pxPerMin = 0.8 (start 06:00 = 360min):
  // y = 240px => 240 / 0.8 = 300 min => 06:00 + 5h = 11:00
  const tueCol = env.$('calGrid').findAll(n => n.classList.contains('cal-col') && n.dataset.date === '2026-12-08')[0];
  tueCol.dispatchEvent('click', { clientY: 240 });
  await env.flush();
  // The tap first shows the slot sheet (date + time, 予約を登録 / 個人予定を登録) and marks the slot; no form yet.
  assert.equal(env.$('modalBackdrop').hidden, true);
  assert.equal(env.$('slotSheet').hidden, false);
  assert.equal(env.$('slotSheetTitle').textContent, '12月8日（火）11:00 から');
  assert.equal(tueCol.findAll(n => n.classList.contains('cal-tap-mark')).length, 1);
  env.$('slotSheetRes').click();
  await env.flush();
  assert.equal(env.$('slotSheet').hidden, true);
  assert.equal(env.$('modalBackdrop').hidden, false);
  const startHourSel = env.$('modalBody').findAll(n => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '開始時刻 時')[0];
  const startMinSel = env.$('modalBody').findAll(n => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '開始時刻 分')[0];
  assert.equal(startHourSel.value, '11');
  assert.equal(startMinSel.value, '0');
});

test('admin.html wide layout: left menu gating, single active pane, inline vs modal shared settings, and karte transitions', async () => {
  // 1. Before login: workspace (including left menu) is hidden
  const loggedOutEnv = await bootAdmin({ width: 1180, loggedIn: false });
  assert.equal(loggedOutEnv.$('login').hidden, false);
  assert.equal(loggedOutEnv.$('adminWorkspace').hidden, true);

  // 2. Logged in with karte OFF: navKarteBtn is hidden
  const noKarteEnv = await bootAdmin({ width: 1180, loggedIn: true, karteEnabled: false });
  assert.equal(noKarteEnv.$('adminWorkspace').hidden, false);
  assert.equal(noKarteEnv.$('navKarteBtn').hidden, true);
  assert.equal(noKarteEnv.$('calendarSection').hidden, false);
  assert.equal(noKarteEnv.$('karte').hidden, true);
  assert.equal(noKarteEnv.$('settingsSection').hidden, true);
  assert.equal(noKarteEnv.$('account').hidden, true);

  // 3. Logged in with karte ON on wide screen (1180px)
  const reservations = [{
    id: 'r-1',
    status: 'confirmed',
    customerId: 'cust-1',
    start: { date: '2026-12-08', time: '11:00' },
    end: { date: '2026-12-08', time: '12:00' },
    durationMinutes: 60,
    customer: { name: '山田 太郎', phone: '090-1234-5678' },
    pricing: { items: [{ name: 'カット' }], total: { minYen: 4000, maxYen: 4000 } }
  }];
  const pendingList = [{
    id: 'r-pend',
    status: 'pending',
    start: { date: '2026-12-10', time: '13:00' },
    end: { date: '2026-12-10', time: '14:00' },
    durationMinutes: 60,
    customer: { name: '承認客' },
    pricing: { items: [{ name: 'カット' }] }
  }];
  const env = await bootAdmin({
    width: 1180,
    loggedIn: true,
    karteEnabled: true,
    reservations,
    pendingList,
    openNotifications: [{ id: 'n-1', status: 'failed', type: 'created', channel: 'email', target: 'customer', reservationId: 'r-1' }]
  });

  assert.equal(env.$('navKarteBtn').hidden, false);
  assert.equal(env.navButtons[0].getAttribute('aria-current'), 'page');
  assert.equal(env.$('pendingBar').hidden, false);
  assert.equal(env.$('notifBar').hidden, false);

  // Click Settings in left menu -> opens inline inside #settingsInlineBody (NOT modal!)
  const settingsNavBtn = env.navButtons.find(b => b.dataset.section === 'settings');
  settingsNavBtn.click();
  await env.flush();

  assert.equal(settingsNavBtn.getAttribute('aria-current'), 'page');
  assert.equal(env.navButtons[0].getAttribute('aria-current'), null);
  assert.equal(env.$('settingsSection').hidden, false);
  assert.equal(env.$('calendarSection').hidden, true);
  assert.equal(env.$('modalBackdrop').hidden, true);
  // pendingBar & notifBar remain visible above right content
  assert.equal(env.$('pendingBar').hidden, false);
  assert.equal(env.$('notifBar').hidden, false);
  // Settings tabs rendered inside #settingsInlineBody
  const inlineTabs = env.$('settingsInlineBody').findAll(n => n.classList.contains('settings-tabs'));
  assert.equal(inlineTabs.length, 1);
  assert.match(env.$('settingsInlineBody').textContent, /受付ルール/);
  assert.match(env.$('settingsInlineBody').textContent, /定休日・営業時間/);

  // Switch back to Calendar, click reservation, click "カルテを開く" -> switches left nav to karte!
  env.navButtons[0].click();
  await env.flush();
  assert.equal(env.$('calendarSection').hidden, false);
  assert.equal(env.$('settingsInlineBody').childNodes.length, 0);

  const evBtn = env.$('calGrid').findAll(n => n.dataset.id === 'r-1')[0];
  evBtn.click();
  await env.flush();
  assert.equal(env.$('modalBackdrop').hidden, false);

  const openKarteBtn = env.$('modalBody').findAll(n => n.tagName === 'BUTTON' && n.textContent === 'カルテを開く')[0];
  assert.ok(openKarteBtn);
  openKarteBtn.click();
  await env.flush();

  assert.equal(env.$('karte').hidden, false);
  assert.equal(env.$('calendarSection').hidden, true);
  assert.equal(env.$('navKarteBtn').getAttribute('aria-current'), 'page');
  assert.equal(env.$('k-detail').hidden, false);

  // Click "この方の予約を追加" in Karte -> switches left nav back to calendar & opens create modal
  env.$('k-add-booking').click();
  await env.flush();
  assert.equal(env.$('calendarSection').hidden, false);
  assert.equal(env.$('karte').hidden, true);
  assert.equal(env.navButtons[0].getAttribute('aria-current'), 'page');
  assert.equal(env.$('modalBackdrop').hidden, false);

  // 4. Mobile width (390px): all sections stacked, settings opens in modal via same renderer
  const mobEnv = await bootAdmin({ width: 390, loggedIn: true, karteEnabled: true });
  assert.equal(mobEnv.$('calendarSection').hidden, false);
  assert.equal(mobEnv.$('karte').hidden, false);
  assert.equal(mobEnv.$('account').hidden, false);
  assert.equal(mobEnv.$('settingsSection').hidden, true);

  mobEnv.$('settingsBtn').click();
  await mobEnv.flush();
  assert.equal(mobEnv.$('modalBackdrop').hidden, false);
  assert.equal(mobEnv.$('modalTitle').textContent, 'お店の設定');
  assert.match(mobEnv.$('modalBody').textContent, /受付ルール/);
  assert.equal(mobEnv.$('settingsInlineBody').childNodes.length, 0);
});

test('admin.html sessionStorage persistence across reload, reset via login/logout, and resize crossing 900px', async () => {
  const storage = fakeStorage();

  // Legacy 'days' saved in sessionStorage falls back cleanly to calendar without error
  const legacyDaysStorage = fakeStorage({ [AdminLayout.ACTIVE_SECTION_KEY]: 'days' });
  const envLegacyDays = await bootAdmin({ width: 1180, loggedIn: true, karteEnabled: true, sessionStorage: legacyDaysStorage });
  assert.equal(envLegacyDays.$('calendarSection').hidden, false);
  assert.equal(envLegacyDays.$('settingsSection').hidden, true);
  assert.equal(envLegacyDays.navButtons.find(b => b.dataset.section === 'calendar').getAttribute('aria-current'), 'page');

  // Open on wide screen, switch to account -> stored in sessionStorage
  const env1 = await bootAdmin({ width: 1180, loggedIn: true, karteEnabled: true, sessionStorage: storage });
  env1.navButtons.find(b => b.dataset.section === 'account').click();
  await env1.flush();
  assert.equal(AdminLayout.loadActiveSection(storage), 'account');

  // Reload while still logged in -> opens directly to 'account'
  const env2 = await bootAdmin({ width: 1180, loggedIn: true, karteEnabled: true, sessionStorage: storage });
  assert.equal(env2.$('account').hidden, false);
  assert.equal(env2.$('calendarSection').hidden, true);
  assert.equal(env2.navButtons.find(b => b.dataset.section === 'account').getAttribute('aria-current'), 'page');

  // Reload while still logged in with 'settings' saved -> opens inline settings directly, then switching to calendar auto-scrolls at real scale
  AdminLayout.saveActiveSection('settings', storage);
  const envSettingsReload = await bootAdmin({ width: 1180, calScrollHeight: 532, headHeight: 52, loggedIn: true, karteEnabled: true, sessionStorage: storage });
  assert.equal(envSettingsReload.$('settingsSection').hidden, false);
  assert.equal(envSettingsReload.$('calendarSection').hidden, true);
  assert.match(envSettingsReload.$('settingsInlineBody').textContent, /受付ルール/);
  envSettingsReload.navButtons[0].click();
  await envSettingsReload.flush();
  assert.equal(envSettingsReload.$('calendarSection').hidden, false);
  // Earliest open 10:00 -> 9:30 (570 min); startMin 06:00 (360 min); availH = 480 => pxPerMin = 0.8 => (570-360)*0.8 = 168px
  assert.equal(Math.round(envSettingsReload.$('calScroll').scrollTop), 168);

  // Logout clears left nav and stored section
  env2.$('logoutBtn').click();
  await env2.flush();
  assert.equal(env2.$('adminWorkspace').hidden, true);
  assert.equal(env2.$('login').hidden, false);
  assert.equal(AdminLayout.loadActiveSection(storage), 'calendar');

  // Even if storage had 'settings', going through login screen resets to calendar
  AdminLayout.saveActiveSection('settings', storage);
  const env3 = await bootAdmin({ width: 1180, loggedIn: false, karteEnabled: true, sessionStorage: storage });
  assert.equal(env3.$('login').hidden, false);
  env3.$('password').value = 'valid-passphrase';
  env3.$('passwordLoginForm').dispatchEvent('submit');
  await env3.flush();
  assert.equal(env3.$('calendarSection').hidden, false);
  assert.equal(env3.$('settingsSection').hidden, true);

  // Open inline settings, then narrow viewport below 900px -> cleanly returns to calendar/stacked without error
  env3.navButtons.find(b => b.dataset.section === 'settings').click();
  await env3.flush();
  assert.equal(env3.$('settingsSection').hidden, false);

  await env3.fireResize(700, 600);
  assert.equal(env3.$('settingsSection').hidden, true);
  assert.equal(env3.$('settingsInlineBody').childNodes.length, 0);
  assert.equal(env3.$('calendarSection').hidden, false);
  assert.equal(env3.$('karte').hidden, false);
  assert.equal(env3.$('account').hidden, false);

  // Widen back to 1440px, focus a reservation, scroll to 12:00, resize height -> preserves focus & scroll time!
  const focusedEnv = await bootAdmin({
    width: 1440,
    calScrollHeight: 652, // avail 600 -> pxPerMin = 1.0
    headHeight: 52,
    reservations: [{
      id: 'r-focus',
      status: 'confirmed',
      start: { date: '2026-12-08', time: '15:00' },
      end: { date: '2026-12-08', time: '16:00' },
      durationMinutes: 60,
      customer: { name: '注目客' },
      pricing: { items: [{ name: 'カット' }] }
    }]
  });
  // Click reservation to set state.focusedId = 'r-focus'
  focusedEnv.$('calGrid').findAll(n => n.dataset.id === 'r-focus')[0].click();
  await focusedEnv.flush();
  // Scroll to 12:00 -> (720 - 360) * 1.0 = 360px
  focusedEnv.$('calScroll').scrollTop = 360;
  // Resize window so availH = 480 -> pxPerMin = 0.8
  await focusedEnv.fireResize(1180, 532);
  // Scroll position should now be (720 - 360) * 0.8 = 288px, and focused class preserved!
  assert.equal(Math.round(focusedEnv.$('calScroll').scrollTop), 288);
  const focusedAfter = focusedEnv.$('calGrid').findAll(n => n.dataset.id === 'r-focus')[0];
  assert.equal(focusedAfter.classList.contains('focused'), true);
});

test('admin.html & admin-layout.js static guarantees and /admin-layout.js HTTP serving', async t => {
  const layoutJs = fs.readFileSync(ADMIN_LAYOUT_PATH, 'utf8');
  assert.doesNotThrow(() => new vm.Script(layoutJs), 'admin-layout.js parses cleanly');
  assert.doesNotThrow(() => new vm.Script(ADMIN_SCRIPT), 'admin.html inline script parses cleanly');

  // Shared settings content function used by both modal and inline paths (no duplication)
  assert.match(ADMIN_HTML, /function renderSettingsContent\(/);
  assert.match(ADMIN_HTML, /function openSettingsModal[\s\S]*?renderSettingsContent\(/);
  assert.match(ADMIN_HTML, /function openSettingsInline[\s\S]*?renderSettingsContent\(/);
  const settingsCalls = ADMIN_HTML.match(/\brenderSettingsContent\(/g) || [];
  assert.equal(settingsCalls.length, 3, '1 definition + 2 callers (modal and inline)');

  // Old 68vh / 660px cap removed; 100vh fallback + 100dvh present; wide breakpoint >= 900px
  assert.doesNotMatch(ADMIN_HTML, /min\(68vh,\s*660px\)/);
  assert.match(ADMIN_HTML, /100vh/);
  assert.match(ADMIN_HTML, /100dvh/);
  assert.match(ADMIN_HTML, /@media\s*\(min-width:\s*900px\)/);
  assert.match(ADMIN_HTML, /<script src="admin-layout\.js"><\/script>/);

  // Left nav uses keyboard-accessible <button> elements and excludes removed 'days'
  const navMatch = ADMIN_HTML.match(/<nav id="adminNav"[\s\S]*?<\/nav>/);
  assert.ok(navMatch);
  assert.equal((navMatch[0].match(/<button\b/g) || []).length, 5);
  assert.doesNotMatch(ADMIN_HTML, /data-section="days"/);
  assert.doesNotMatch(ADMIN_HTML, /<section[^>]*\bid="days"/);
  assert.equal(AdminLayout.NAV_ITEMS.some(x => x.id === 'days'), false);

  // Safety checks on admin-layout.js
  assert.doesNotMatch(layoutJs, /\binnerHTML\b/);
  assert.doesNotMatch(layoutJs, /\b(window\.)?(confirm|alert)\s*\(/);
  assert.doesNotMatch(layoutJs, /https?:\/\//);

  // Server serves /admin-layout.js as JavaScript
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-layout-'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(sample));
  const app = createApp({
    env: {
      CANCEL_SECRET: 'c'.repeat(40),
      ADMIN_TOKEN: 'admin-token-0123456789',
      PUBLIC_URL: 'https://booking.example',
      SALON_CONFIG: cfgPath
    },
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => app.server.close(r)));
  const res = await fetch('http://127.0.0.1:' + app.server.address().port + '/admin-layout.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /javascript/);
});

test('admin.html karte legacy notes: hidden when 0 notes, read-only textContent list when >=1 notes (wide & mobile)', async () => {
  const customers = {
    'cust-empty': {
      id: 'cust-empty',
      name: 'メモなし 花子',
      phone: '090-0000-0001',
      email: '',
      line: false,
      revision: 1,
      visitCount: 1,
      firstVisitDate: '2026-11-10',
      lastVisitDate: '2026-11-10',
      profileNote: '',
      upcoming: [],
      past: [],
      notes: []
    },
    'cust-with-notes': {
      id: 'cust-with-notes',
      name: 'メモあり 太郎',
      phone: '090-0000-0002',
      email: '',
      line: false,
      revision: 1,
      visitCount: 3,
      firstVisitDate: '2026-10-01',
      lastVisitDate: '2026-12-01',
      profileNote: '',
      upcoming: [],
      past: [],
      notes: [
        { at: '2026-12-01T02:00:00.000Z', text: 'カラー剤6トーン\n次回は少し明るめ希望' },
        { at: '2026-10-15T05:30:00.000Z', text: '<b>HTMLタグも文字列のまま</b>' }
      ]
    }
  };

  for (const width of [1180, 390]) {
    const env = await bootAdmin({ width, loggedIn: true, karteEnabled: true, customers });
    if (width >= 900) {
      env.navButtons.find(b => b.dataset.section === 'karte').click();
      await env.flush();
    }
    // The karte opens with no customer list; 一覧で見る shows it.
    assert.equal(env.$('k-list').findAll(n => n.tagName === 'BUTTON').length, 0);
    env.$('k-all').click();
    await env.flush();
    const custBtns = env.$('k-list').findAll(n => n.tagName === 'BUTTON');
    assert.equal(custBtns.length, 2);

    // 0 notes -> #k-notes-wrap stays hidden and #k-notes is empty
    const emptyBtn = custBtns.find(b => b.textContent.includes('メモなし 花子'));
    emptyBtn.click();
    await env.flush();
    assert.equal(env.$('k-detail').hidden, false);
    assert.equal(env.$('k-notes-wrap').hidden, true);
    assert.equal(env.$('k-notes').textContent, '');

    // 2 notes -> #k-notes-wrap visible, date + text rendered via textContent, no buttons
    const notesBtn = custBtns.find(b => b.textContent.includes('メモあり 太郎'));
    notesBtn.click();
    await env.flush();
    assert.equal(env.$('k-notes-wrap').hidden, false);
    assert.equal(env.$('k-notes').childNodes.length, 2);
    assert.equal(env.$('k-notes').childNodes[0].textContent, '2026-12-01\nカラー剤6トーン\n次回は少し明るめ希望');
    assert.equal(env.$('k-notes').childNodes[0].style.whiteSpace, 'pre-line');
    assert.equal(env.$('k-notes').childNodes[1].textContent, '2026-10-15\n<b>HTMLタグも文字列のまま</b>');
    assert.equal(env.$('k-notes').findAll(n => n.tagName === 'BUTTON').length, 0);

    // Switching back to 0-notes customer hides #k-notes-wrap again
    emptyBtn.click();
    await env.flush();
    assert.equal(env.$('k-notes-wrap').hidden, true);
    assert.equal(env.$('k-notes').textContent, '');
  }
});

test('admin.html special days tab in settings: position, hours shortcut, save/clear API payloads, and calendar reload (wide & mobile)', async () => {
  for (const width of [1180, 390]) {
    const env = await bootAdmin({ width, loggedIn: true, karteEnabled: true });
    let container;
    if (width >= 900) {
      env.navButtons.find(b => b.dataset.section === 'settings').click();
      await env.flush();
      container = env.$('settingsInlineBody');
    } else {
      env.$('settingsBtn').click();
      await env.flush();
      container = env.$('modalBody');
    }

    // Tab order: '臨時休業・臨時営業' is immediately after '定休日・営業時間'
    const tabBar = container.findAll(n => n.classList.contains('settings-tabs'))[0];
    assert.ok(tabBar);
    const tabLabels = tabBar.childNodes.map(b => b.textContent);
    const hoursIdx = tabLabels.indexOf('定休日・営業時間');
    const specialIdx = tabLabels.indexOf('臨時休業・臨時営業');
    assert.ok(hoursIdx >= 0, 'hours tab must exist');
    assert.equal(specialIdx, hoursIdx + 1, 'specialDays tab must be immediately after hours tab');

    // Open '定休日・営業時間' tab -> bottom hint & button switches to '臨時休業・臨時営業'
    tabBar.childNodes[hoursIdx].click();
    await env.flush();
    assert.match(container.textContent, /特定の日だけ休む・開けるときは『臨時休業・臨時営業』タブへ/);
    const jumpBtn = container.findAll(n => n.tagName === 'BUTTON' && n.textContent === '臨時休業・臨時営業を開く')[0];
    assert.ok(jumpBtn);
    jumpBtn.click();
    await env.flush();
    assert.equal(tabBar.childNodes[specialIdx].getAttribute('aria-pressed'), 'true');
    assert.equal(tabBar.childNodes[hoursIdx].getAttribute('aria-pressed'), 'false');

    const dateIn = container.findAll(n => n.tagName === 'INPUT' && n.type === 'date')[0];
    const closedCb = container.findAll(n => n.tagName === 'INPUT' && n.type === 'checkbox')[0];
    const openHourSel = container.findAll(n => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '臨時営業 開店 時')[0];
    const openMinSel = container.findAll(n => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '臨時営業 開店 分')[0];
    const closeHourSel = container.findAll(n => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '臨時営業 閉店 時')[0];
    const closeMinSel = container.findAll(n => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '臨時営業 閉店 分')[0];
    const saveBtn = container.findAll(n => n.tagName === 'BUTTON' && n.textContent === '保存')[0];
    const clearBtn = container.findAll(n => n.tagName === 'BUTTON' && n.textContent === 'この日の設定を消す')[0];
    const statusP = container.findAll(n => n.tagName === 'P' && n.getAttribute('role') === 'status')[0];

    assert.ok(dateIn && closedCb && openHourSel && openMinSel && closeHourSel && closeMinSel && saveBtn && clearBtn && statusP);
    assert.equal(openHourSel.value, '10');
    assert.equal(openMinSel.value, '0');
    assert.equal(closeHourSel.value, '19');
    assert.equal(closeMinSel.value, '0');

    // Empty date -> validation message, no API call
    const specialCallsBefore = env.apiCalls.filter(c => c.url === '/api/admin/special-days').length;
    saveBtn.click();
    await env.flush();
    assert.equal(statusP.textContent, '日付を選んでください。');
    assert.equal(env.apiCalls.filter(c => c.url === '/api/admin/special-days').length, specialCallsBefore);

    // 1) Save special closed day
    dateIn.value = '2026-12-20';
    closedCb.checked = true;
    closedCb.dispatchEvent('change');
    const bizBeforeClosed = env.apiCalls.filter(c => c.url.startsWith('/api/admin/business-days')).length;
    saveBtn.click();
    await env.flush();

    const closedCall = env.apiCalls.filter(c => c.url === '/api/admin/special-days').slice(-1)[0];
    assert.equal(closedCall.method, 'POST');
    assert.deepEqual(JSON.parse(closedCall.body), { date: '2026-12-20', value: { closed: true } });
    assert.equal(statusP.textContent, '2026-12-20 を休みにしました。');
    assert.ok(env.apiCalls.filter(c => c.url.startsWith('/api/admin/business-days')).length > bizBeforeClosed);

    // 2) Save special open hours using AdminTime wheels
    closedCb.checked = false;
    closedCb.dispatchEvent('change');
    openHourSel.value = '11';
    openMinSel.value = '30';
    closeHourSel.value = '17';
    closeMinSel.value = '0';
    const bizBeforeOpen = env.apiCalls.filter(c => c.url.startsWith('/api/admin/business-days')).length;
    saveBtn.click();
    await env.flush();

    const openCall = env.apiCalls.filter(c => c.url === '/api/admin/special-days').slice(-1)[0];
    assert.equal(openCall.method, 'POST');
    assert.deepEqual(JSON.parse(openCall.body), { date: '2026-12-20', value: { open: '11:30', close: '17:00' } });
    assert.equal(statusP.textContent, '2026-12-20 を 11:30〜17:00 の営業にしました。');
    assert.ok(env.apiCalls.filter(c => c.url.startsWith('/api/admin/business-days')).length > bizBeforeOpen);

    // 3) Clear special day setting
    const bizBeforeClear = env.apiCalls.filter(c => c.url.startsWith('/api/admin/business-days')).length;
    clearBtn.click();
    await env.flush();

    const clearCall = env.apiCalls.filter(c => c.url === '/api/admin/special-days').slice(-1)[0];
    assert.equal(clearCall.method, 'POST');
    assert.deepEqual(JSON.parse(clearCall.body), { date: '2026-12-20', value: null });
    assert.equal(statusP.textContent, '2026-12-20 の設定を消しました。');
    assert.ok(env.apiCalls.filter(c => c.url.startsWith('/api/admin/business-days')).length > bizBeforeClear);
  }
});

test('AdminSettingsId: generates valid, non-colliding IDs for cancel reasons (r_*) and FAQ (faq_*) and serves /admin-settings-id.js', async t => {
  // Format & server validator compatibility
  const rId = AdminSettingsId.generateCancelReasonId(['customer_request', 'store', 'no_show']);
  assert.match(rId, /^r_[a-z0-9]{8}$/);
  assert.doesNotThrow(() => normalizeCancelReasons([
    { id: 'customer_request', label: 'お客様のご都合', customerMessage: '承りました', notifyCustomer: true },
    { id: 'store', label: '店舗都合', customerMessage: '申し訳ありません', notifyCustomer: true },
    { id: rId, label: '台風', customerMessage: '台風のため取消', notifyCustomer: true }
  ]));

  const fId = AdminSettingsId.generateFaqId(['faq-1', 'parking']);
  assert.match(fId, /^faq_[a-z0-9]{8}$/);
  assert.doesNotThrow(() => normalizeFaq([
    { id: 'faq-1', question: '駐車場は？', answer: 'あります', keywords: [] },
    { id: fId, question: '支払い方法は？', answer: '現金とカードです', keywords: [] }
  ]));

  // Collision avoidance (when randomFn collides initially, picks next non-colliding)
  const seq = ['abcd1234', 'abcd1234', 'zyxw9876'];
  let idx = 0;
  assert.equal(AdminSettingsId.generateCancelReasonId(['r_abcd1234'], () => seq[idx++]), 'r_zyxw9876');
  idx = 0;
  assert.equal(AdminSettingsId.generateFaqId(['faq_abcd1234'], () => seq[idx++]), 'faq_zyxw9876');

  // Exhausted randomFn collisions still fall back to a unique valid ID
  const forcedR = AdminSettingsId.generateCancelReasonId(['r_aaaaaaaa'], () => 'aaaaaaaa');
  assert.match(forcedR, /^r_[a-z0-9]{8}$/);
  assert.notEqual(forcedR, 'r_aaaaaaaa');
  const forcedF = AdminSettingsId.generateFaqId(['faq_aaaaaaaa'], () => 'aaaaaaaa');
  assert.match(forcedF, /^faq_[a-z0-9]{8}$/);
  assert.notEqual(forcedF, 'faq_aaaaaaaa');

  // Static safety & HTTP serving
  const idJsPath = path.join(__dirname, '../examples/line-booking/public/admin-settings-id.js');
  const idJs = fs.readFileSync(idJsPath, 'utf8');
  assert.doesNotMatch(idJs, /\binnerHTML\b/);
  assert.doesNotMatch(idJs, /\b(window\.)?(confirm|alert)\s*\(/);
  assert.ok(ADMIN_HTML.includes('<script src="admin-settings-id.js"></script>'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-setid-'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(sample));
  const app = createApp({
    env: { CANCEL_SECRET: 'c'.repeat(40), ADMIN_TOKEN: 'admin-token-0123456789', SALON_CONFIG: cfgPath },
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => app.server.close(r)));
  const res = await fetch(`http://127.0.0.1:${app.server.address().port}/admin-settings-id.js`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), idJs);
});

test('admin.html settings UI hides internal IDs in cancel reasons, FAQ, and Current tab, and auto-generates IDs on add while preserving IDs on edit', async () => {
  // Static checks: no ID input labels or (${item.id}) / (${f.id}) interpolation
  assert.doesNotMatch(ADMIN_HTML, /理由ID（/);
  assert.doesNotMatch(ADMIN_HTML, /ID（英数字・ハイフン・_）/);
  assert.doesNotMatch(ADMIN_HTML, /customer_request と store は削除できません/);

  const payload = defaultSettingsPayload();
  payload.effective.booking.cancelReasons = [
    { id: 'customer_request', label: 'お客様ご都合', customerMessage: '承りました', notifyCustomer: true },
    { id: 'store', label: 'お店都合', customerMessage: '申し訳ありません', notifyCustomer: true },
    { id: 'no_show', label: '無断キャンセル', customerMessage: '', notifyCustomer: false }
  ];
  payload.effective.faq = [
    { id: 'faq-1', question: '駐車場はありますか？', answer: '2台分あります。', keywords: ['駐車場'] }
  ];

  const env = await bootAdmin({ width: 1180, settingsPayload: payload });
  env.navButtons.find(b => b.dataset.section === 'settings').click();
  await env.flush();
  const container = env.$('settingsInlineBody');
  const tabBar = container.findAll(n => n.classList.contains('settings-tabs'))[0];
  const openTab = label => {
    const btn = tabBar.childNodes.find(b => b.textContent === label);
    assert.ok(btn, `tab ${label} should exist`);
    btn.click();
  };

  // --- 1) Cancel Reasons tab ---
  openTab('取消理由・文面');
  await env.flush();
  const crText = container.textContent;
  assert.doesNotMatch(crText, /customer_request/, 'description and cards must not show customer_request');
  assert.doesNotMatch(crText, /\bstore\b/, 'description and cards must not show store');
  assert.doesNotMatch(crText, /no_show/, 'cards must not show no_show');
  assert.match(crText, /「お客様ご都合」と「お店都合」は削除できませんが、文面や通知の有無は変更できます。/, 'description uses live labels');
  const crTitles = container.findAll(n => n.classList.contains('settings-sched-card')).map(c => c.findAll(x => x.tagName === 'STRONG')[0].textContent);
  assert.deepEqual(crTitles, ['お客様ご都合', 'お店都合', '無断キャンセル']);
  const reqBadges = container.findAll(n => n.classList.contains('settings-badge') && n.textContent === '必須');
  assert.equal(reqBadges.length, 2, 'required badges preserved');

  // Add new cancel reason -> NO ID input; saves with auto-generated r_xxxxxxxx ID
  const addCrBtn = container.findAll(n => n.tagName === 'BUTTON' && n.textContent === '取消理由を追加')[0];
  addCrBtn.click();
  await env.flush();
  assert.doesNotMatch(container.textContent, /理由ID/);
  const crEditor = container.findAll(n => n.classList.contains('k-visit-editor'))[0];
  const crTextInputs = crEditor.findAll(n => n.tagName === 'INPUT' && n.type === 'text');
  assert.equal(crTextInputs.length, 1, 'only label text input (no ID input)');
  crTextInputs[0].value = '体調不良';
  crEditor.findAll(n => n.tagName === 'TEXTAREA')[0].value = 'お大事になさってください。';
  crEditor.findAll(n => n.tagName === 'BUTTON' && n.textContent === 'この理由を追加')[0].click();
  await env.flush();
  const crAddCall = env.apiCalls.filter(c => c.url === '/api/admin/settings' && c.method === 'POST').slice(-1)[0];
  const addedCrList = JSON.parse(crAddCall.body).patch.booking.cancelReasons;
  assert.equal(addedCrList.length, 4);
  assert.match(addedCrList[3].id, /^r_[a-z0-9]{8}$/);
  assert.equal(addedCrList[3].label, '体調不良');

  // Edit existing cancel reason -> NO ID input; preserves original ID ('customer_request')
  const firstEditCr = container.findAll(n => n.classList.contains('settings-sched-card'))[0]
    .findAll(n => n.tagName === 'BUTTON' && n.textContent === '編集')[0];
  firstEditCr.click();
  await env.flush();
  const crEditBox = container.findAll(n => n.classList.contains('k-visit-editor'))[0];
  assert.equal(crEditBox.findAll(n => n.tagName === 'INPUT' && n.type === 'text').length, 1, 'no ID input when editing');
  crEditBox.findAll(n => n.tagName === 'INPUT' && n.type === 'text')[0].value = 'お客様のご都合（改）';
  crEditBox.findAll(n => n.tagName === 'BUTTON' && n.textContent === 'この理由を更新')[0].click();
  await env.flush();
  const crEditCall = env.apiCalls.filter(c => c.url === '/api/admin/settings' && c.method === 'POST').slice(-1)[0];
  assert.equal(JSON.parse(crEditCall.body).patch.booking.cancelReasons[0].id, 'customer_request');
  assert.equal(JSON.parse(crEditCall.body).patch.booking.cancelReasons[0].label, 'お客様のご都合（改）');

  // --- 2) FAQ tab ---
  openTab('よくある質問');
  await env.flush();
  const faqText = container.textContent;
  assert.doesNotMatch(faqText, /faq-1/, 'FAQ list must not show internal faq-1 ID');
  const faqTitles = container.findAll(n => n.classList.contains('settings-sched-card')).map(c => c.findAll(x => x.tagName === 'STRONG')[0].textContent);
  assert.deepEqual(faqTitles, ['駐車場はありますか？']);

  // Add new FAQ -> NO ID input; saves with auto-generated faq_xxxxxxxx ID
  const addFaqBtn = container.findAll(n => n.tagName === 'BUTTON' && n.textContent === 'よくある質問を追加')[0];
  addFaqBtn.click();
  await env.flush();
  assert.doesNotMatch(container.textContent, /ID（英数字/);
  const faqEditor = container.findAll(n => n.classList.contains('k-visit-editor'))[0];
  const faqInputs = faqEditor.findAll(n => n.tagName === 'INPUT' && n.type === 'text');
  assert.equal(faqInputs.length, 2, 'only question & keywords text inputs (no ID input)');
  faqInputs[0].value = 'カードは使えますか？';
  faqEditor.findAll(n => n.tagName === 'TEXTAREA')[0].value = '各種クレジットカードをご利用いただけます。';
  faqInputs[1].value = 'カード、クレジット';
  faqEditor.findAll(n => n.tagName === 'BUTTON' && n.textContent === 'この質問を追加')[0].click();
  await env.flush();
  const faqAddCall = env.apiCalls.filter(c => c.url === '/api/admin/settings' && c.method === 'POST').slice(-1)[0];
  const addedFaqList = JSON.parse(faqAddCall.body).patch.faq;
  assert.equal(addedFaqList.length, 2);
  assert.match(addedFaqList[1].id, /^faq_[a-z0-9]{8}$/);
  assert.equal(addedFaqList[1].question, 'カードは使えますか？');

  // Edit existing FAQ -> NO ID input; preserves original ID ('faq-1')
  const firstEditFaq = container.findAll(n => n.classList.contains('settings-sched-card'))[0]
    .findAll(n => n.tagName === 'BUTTON' && n.textContent === '編集')[0];
  firstEditFaq.click();
  await env.flush();
  const faqEditBox = container.findAll(n => n.classList.contains('k-visit-editor'))[0];
  assert.equal(faqEditBox.findAll(n => n.tagName === 'INPUT' && n.type === 'text').length, 2, 'no ID input when editing FAQ');
  faqEditBox.findAll(n => n.tagName === 'INPUT' && n.type === 'text')[0].value = '駐車場について';
  faqEditBox.findAll(n => n.tagName === 'BUTTON' && n.textContent === 'この質問を更新')[0].click();
  await env.flush();
  const faqEditCall = env.apiCalls.filter(c => c.url === '/api/admin/settings' && c.method === 'POST').slice(-1)[0];
  assert.equal(JSON.parse(faqEditCall.body).patch.faq[0].id, 'faq-1');
  assert.equal(JSON.parse(faqEditCall.body).patch.faq[0].question, '駐車場について');

  // --- 3) Current Settings tab ---
  openTab('現在の設定値');
  await env.flush();
  const curText = container.textContent;
  assert.doesNotMatch(curText, /customer_request|\bstore\b|no_show|faq-1/);
});

test('admin.html month view: whole Mon–Sun weeks, bookings and 個人予定 per day, tap a day to open the day view', async () => {
  const reservations = [
    { id: 'm-res', kind: 'reservation', status: 'confirmed', start: { date: '2026-12-08', time: '10:30' }, end: { date: '2026-12-08', time: '11:30' }, customer: { name: '山田' }, pricing: { items: [{ name: 'カット' }] } },
    { id: 'm-blk', kind: 'block', status: 'confirmed', title: '買い出し', start: { date: '2026-12-08', time: '13:00' }, end: { date: '2026-12-08', time: '14:00' } },
    { id: 'm-gone', kind: 'reservation', status: 'cancelled', start: { date: '2026-12-09', time: '10:00' }, end: { date: '2026-12-09', time: '11:00' }, customer: { name: '取消' } }
  ];
  const env = await bootAdmin({ width: 1180, calScrollHeight: 532, headHeight: 52, reservations });
  env.$('viewMonth').onclick();
  await env.flush();

  assert.equal(env.$('viewMonth').getAttribute('aria-pressed'), 'true');
  assert.equal(env.$('viewWeek').getAttribute('aria-pressed'), 'false');
  assert.equal(env.$('periodLabel').textContent, '2026年 12月');
  assert.equal(env.$('prevBtn').getAttribute('aria-label'), '前の月');
  // December 2026: Mon 11/30 .. Sun 1/3 = 5 weeks
  assert.ok(env.apiCalls.some(c => c.url === '/api/admin/business-days?from=2026-11-30&to=2027-01-03'));
  const cells = env.$('calGrid').findAll(n => n.classList.contains('mon-cell'));
  assert.equal(cells.length, 35);
  assert.equal(cells[0].classList.contains('other'), true);
  const tue = cells.find(c => c.dataset.date === '2026-12-08');
  const evs = tue.findAll(n => n.classList.contains('mon-ev'));
  assert.deepEqual(evs.map(e => e.textContent), ['10:30 山田 様', '13:00 個人予定：買い出し']);
  assert.equal(evs[1].classList.contains('block'), true);
  const wed = cells.find(c => c.dataset.date === '2026-12-09');
  assert.equal(wed.findAll(n => n.classList.contains('mon-ev')).length, 0, 'cancelled bookings stay off the calendar');
  assert.equal(cells.find(c => c.dataset.date === '2026-12-07').classList.contains('closed'), true);

  tue.dispatchEvent('click', {});
  await env.flush();
  assert.equal(env.$('viewDay').getAttribute('aria-pressed'), 'true');
  assert.match(env.$('periodLabel').textContent, /12\/8（火）/);
});

test('admin.html phone week view: 7 days fit the width, names only, rows scaled to the opening hours', async () => {
  const reservations = [
    {
      id: 'res-phone',
      status: 'confirmed',
      start: { date: '2026-12-08', time: '10:30' },
      end: { date: '2026-12-08', time: '12:00' },
      durationMinutes: 90,
      customer: { name: '見本花子' },
      pricing: { items: [{ name: 'カット' }] }
    },
    {
      id: 'res-phone-short',
      status: 'pending',
      start: { date: '2026-12-09', time: '14:00' },
      end: { date: '2026-12-09', time: '14:10' },
      durationMinutes: 10,
      customer: { name: '鈴木' },
      pricing: { items: [{ name: '相談' }] }
    },
    {
      id: 'blk-phone',
      kind: 'block',
      status: 'confirmed',
      title: '買い出し',
      start: { date: '2026-12-10', time: '13:00' },
      end: { date: '2026-12-10', time: '15:00' },
      durationMinutes: 120
    }
  ];
  // availH = 532 - 52 = 480px; 10:00-19:00 (+30 min each side) -> 600 min -> 0.8 px/min (phone used to stay at 1)
  const env = await bootAdmin({ width: 390, calScrollHeight: 532, headHeight: 52, reservations });
  const grid = env.$('calGrid');
  assert.equal(grid.classList.contains('fit'), true);

  const evBtns = grid.findAll(n => n.tagName === 'BUTTON' && n.classList.contains('ev'));
  const cust = evBtns.find(b => b.dataset.id === 'res-phone');
  const short = evBtns.find(b => b.dataset.id === 'res-phone-short');
  const block = evBtns.find(b => b.dataset.id === 'blk-phone');

  assert.equal(cust.textContent, '見本花子');
  assert.equal(cust.style.height, '70px'); // 90 * 0.8 - 2
  assert.equal(cust.title, '10:30〜12:00 見本花子 様（カット）');
  assert.equal(cust.classList.contains('ev-fit'), true);

  assert.equal(short.classList.contains('ev-compact'), false);
  assert.equal(short.textContent, '承鈴木');
  assert.equal(block.textContent, '買い出し');
  assert.equal(block.title, '13:00〜15:00 個人予定：買い出し');

  // Wide screens keep the full card (name, time, menu) and no fit class.
  const wide = await bootAdmin({ width: 1180, calScrollHeight: 532, headHeight: 52, reservations });
  assert.equal(wide.$('calGrid').classList.contains('fit'), false);
  const wideCust = wide.$('calGrid').findAll(n => n.tagName === 'BUTTON' && n.dataset.id === 'res-phone')[0];
  assert.match(wideCust.textContent, /見本花子 様/);
  assert.match(wideCust.textContent, /10:30–12:00/);
});

test('admin.html phone calendar toolbar: one row of ‹ 今日 › and 日/週/月, no ＋予約/設定/更新 or note below 900px', () => {
  const html = fs.readFileSync(path.join(__dirname, '../examples/line-booking/public/admin.html'), 'utf8');
  const m = html.match(/\/\* Phone calendar toolbar:[^]*?@media \(max-width: 899px\) \{([^]*?)\n  \}/);
  assert.ok(m, 'phone toolbar block present');
  const css = m[1];
  assert.match(css, /#calendarSection \.toolbar-group \{ display: contents; \}/);
  assert.match(css, /#calendarSection #addBtn, #calendarSection #settingsBtn, #calendarSection #reloadBtn, #calendarSection \.cal-note \{ display: none; \}/);
  assert.match(css, /#periodLabel \{ order: 10; flex-basis: 100%;/);
  // Wide screens keep the buttons and the note (no min-width rule hides them).
  assert.doesNotMatch(html.replace(m[0], ''), /#addBtn[^{]*\{ display: none/);
});

test('AdminLayout.tapStepMinutes: tapping an empty slot snaps to 30 minutes when the slot length divides 30', () => {
  assert.equal(AdminLayout.tapStepMinutes(10), 30);
  assert.equal(AdminLayout.tapStepMinutes(15), 30);
  assert.equal(AdminLayout.tapStepMinutes(30), 30);
  assert.equal(AdminLayout.tapStepMinutes(20), 20);
  assert.equal(AdminLayout.tapStepMinutes(60), 60);
  assert.equal(AdminLayout.tapStepMinutes(undefined), 30);
});

test('AdminLayout.yToMinutes: a tap in the lower part of the 16:30 row opens 16:30, not 16:40/16:50', () => {
  const step = AdminLayout.tapStepMinutes(10);
  // 9:00 start, 1 px/min: y = 450 -> 16:30, y = 479 -> 16:59 -> still 16:30
  assert.equal(AdminTime.toTime(AdminLayout.yToMinutes({ y: 450, startMin: 540, endMin: 1200, pxPerMin: 1, step })), '16:30');
  assert.equal(AdminTime.toTime(AdminLayout.yToMinutes({ y: 459, startMin: 540, endMin: 1200, pxPerMin: 1, step })), '16:30');
  assert.equal(AdminTime.toTime(AdminLayout.yToMinutes({ y: 479, startMin: 540, endMin: 1200, pxPerMin: 1, step })), '16:30');
  assert.equal(AdminTime.toTime(AdminLayout.yToMinutes({ y: 480, startMin: 540, endMin: 1200, pxPerMin: 1, step })), '17:00');
});

test('AdminLayout.yToMinutes: snaps on the clock even when the calendar starts off the grid (9:45 start)', () => {
  // 9:45 start: grid lines are at 10:00, 10:30, ... ; a tap at 10:40 opens 10:30
  assert.equal(AdminTime.toTime(AdminLayout.yToMinutes({ y: 55, startMin: 585, endMin: 1200, pxPerMin: 1, step: 30 })), '10:30');
  // a tap above the first line (9:50) opens the first full slot 10:00, never 9:30 (before the calendar start)
  assert.equal(AdminTime.toTime(AdminLayout.yToMinutes({ y: 5, startMin: 585, endMin: 1200, pxPerMin: 1, step: 30 })), '10:00');
});

test('admin.html new booking: slot sheet first, then 「カルテから探す」 / 「新規のお客様」 before the rest of the form', async () => {
  const env = await bootAdmin({ width: 390, loggedIn: true, karteEnabled: true });
  const col = env.$('calGrid').findAll(n => n.classList.contains('cal-col') && n.dataset.date === '2026-12-08')[0];
  col.dispatchEvent('click', { clientY: 240 });
  await env.flush();
  assert.equal(env.$('slotSheet').hidden, false);
  assert.match(env.$('slotSheetTitle').textContent, /^12月8日（火）\d\d:\d\d から$/);

  // 個人予定を登録 opens the 個人予定 tab directly.
  env.$('slotSheetBlk').click();
  await env.flush();
  const blkSave = env.$('modalBody').findAll(n => n.tagName === 'BUTTON' && n.textContent === '個人予定を登録する');
  assert.equal(blkSave.length, 1);
  env.$('modalClose').click();

  col.dispatchEvent('click', { clientY: 240 });
  await env.flush();
  env.$('slotSheetRes').click();
  await env.flush();
  const body = env.$('modalBody');
  const rest = body.findAll(n => n.classList.contains('cust-rest'))[0];
  assert.equal(rest.hidden, true, 'date/time/menu wait until the customer is decided');
  const choices = body.findAll(n => n.classList.contains('cust-choice'));
  assert.deepEqual(choices.map(b => b.childNodes[0].textContent), ['カルテから探す', '新規のお客様']);
  assert.equal(body.findAll(n => n.tagName === 'INPUT' && n.placeholder === '山田 太郎').length, 0);

  // カルテから探す: no names until 一覧で見る (or typing); tapping a row fills the customer and shows the rest.
  choices[0].click();
  await env.flush();
  assert.equal(body.findAll(n => n.classList.contains('cust-row')).length, 0);
  body.findAll(n => n.tagName === 'BUTTON' && n.textContent === '一覧で見る')[0].click();
  await env.flush();
  const rows = body.findAll(n => n.classList.contains('cust-row'));
  assert.equal(rows.length, 1);
  rows[0].click();
  await env.flush();
  const picked = body.findAll(n => n.classList.contains('cust-picked'))[0];
  assert.ok(picked);
  assert.match(picked.textContent, /山田 太郎 様/);
  assert.equal(body.findAll(n => n.classList.contains('cust-rest'))[0].hidden, false);

  // 変更 → list again → 選び直す → 新規のお客様 shows the name / phone / email fields.
  body.findAll(n => n.tagName === 'BUTTON' && n.textContent === '変更')[0].click();
  await env.flush();
  body.findAll(n => n.tagName === 'BUTTON' && n.textContent === '← 選び直す')[0].click();
  await env.flush();
  body.findAll(n => n.classList.contains('cust-choice'))[1].click();
  await env.flush();
  const nameIn = body.findAll(n => n.tagName === 'INPUT' && n.placeholder === '山田 太郎')[0];
  assert.ok(nameIn);
  assert.equal(nameIn.value, '');
  assert.equal(body.findAll(n => n.classList.contains('cust-rest'))[0].hidden, false);
});

test('admin.html new booking without karte: name / phone fields at once, no choice step', async () => {
  const env = await bootAdmin({ width: 390, loggedIn: true, karteEnabled: false });
  env.$('addBtn').click();
  await env.flush();
  const body = env.$('modalBody');
  assert.equal(body.findAll(n => n.classList.contains('cust-choice')).length, 0);
  assert.equal(body.findAll(n => n.tagName === 'INPUT' && n.placeholder === '山田 太郎').length, 1);
  assert.equal(body.findAll(n => n.classList.contains('cust-rest'))[0].hidden, false);
});
