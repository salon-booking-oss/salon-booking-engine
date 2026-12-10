'use strict';
// Salon configuration: menus, combination rules, business hours and booking policy.
// Everything shop-specific lives here, so a new salon only writes a JSON file.

const { fail } = require('./errors.cjs');
const T = require('./time.cjs');

const DEFAULT_BOOKING = Object.freeze({
  slotMinutes: 10,                    // every start and duration is a multiple of this
  customerStartIntervalMinutes: 30,   // customers pick starts on this grid (plus gap-fill starts)
  gapFill: true,                      // also offer the end time of an existing booking as a start
  capacity: 1,                        // bookings that may overlap (number of seats / stylists)
  maxDaysAhead: 90,                   // customers cannot book further ahead than this
  customerCancelMinutesBefore: 0,     // customers can cancel online until this many minutes before the start
  sameDay: { enabled: true, leadMinutes: 60 },
  approval: { enabled: false, autoConfirmMinutesBefore: 60 },
  dailyLimits: Object.freeze({ perPhone: 3, perEmail: 3, total: 30 })
});

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, min = 0) => Number.isSafeInteger(v) && v >= min;

function hours(value, where) {
  if (value === null) return null;
  if (!isObj(value) || !T.isTime(value.open) || !T.isTime(value.close) || T.toMinutes(value.open) >= T.toMinutes(value.close)) {
    fail('invalid_config', where + ': {open:"HH:MM", close:"HH:MM"} か null を指定してください');
  }
  // lastStart (最終受付): the latest start time. The treatment must still end by close.
  if (value.lastStart !== undefined && value.lastStart !== null &&
    (!T.isTime(value.lastStart) || T.toMinutes(value.lastStart) < T.toMinutes(value.open) || T.toMinutes(value.lastStart) >= T.toMinutes(value.close))) {
    fail('invalid_config', where + '.lastStart（最終受付）は open 以上・close より前の "HH:MM"');
  }
  return { open: value.open, close: value.close, lastStart: value.lastStart || null };
}

function normalizeConfig(input) {
  if (!isObj(input)) fail('invalid_config', 'config must be an object');
  const salon = { name: 'Salon', timeZone: 'Asia/Tokyo', ...(input.salon || {}) };
  try { new Intl.DateTimeFormat('en', { timeZone: salon.timeZone }); }
  catch (_) { fail('invalid_config', 'salon.timeZone: unknown time zone'); }

  const b = input.booking || {};
  const dlIn = b.dailyLimits === undefined ? {} : b.dailyLimits;
  if (!isObj(dlIn)) fail('invalid_config', 'booking.dailyLimits は {"perPhone": 3, "perEmail": 3, "total": 30} の形で書いてください');
  for (const k of Object.keys(dlIn)) if (!['perPhone', 'perEmail', 'total'].includes(k)) fail('invalid_config', `booking.dailyLimits.${k} は使えません（perPhone / perEmail / total）`);
  const dailyLimits = {
    perPhone: dlIn.perPhone ?? DEFAULT_BOOKING.dailyLimits.perPhone,
    perEmail: dlIn.perEmail ?? DEFAULT_BOOKING.dailyLimits.perEmail,
    total: dlIn.total ?? DEFAULT_BOOKING.dailyLimits.total
  };
  for (const k of ['perPhone', 'perEmail', 'total']) {
    if (!isInt(dailyLimits[k], 0)) fail('invalid_config', `booking.dailyLimits.${k} は0以上の整数（0は上限なし）`);
  }
  const booking = {
    ...DEFAULT_BOOKING, ...b,
    sameDay: { ...DEFAULT_BOOKING.sameDay, ...(b.sameDay || {}) },
    approval: { ...DEFAULT_BOOKING.approval, ...(b.approval || {}) },
    dailyLimits: Object.freeze(dailyLimits)
  };
  const slot = booking.slotMinutes;
  if (!isInt(slot, 1) || 1440 % slot !== 0) fail('invalid_config', 'booking.slotMinutes must divide 1440');
  if (!isInt(booking.customerStartIntervalMinutes, 1) || booking.customerStartIntervalMinutes % slot !== 0) {
    fail('invalid_config', 'booking.customerStartIntervalMinutes must be a multiple of slotMinutes');
  }
  if (!isInt(booking.capacity, 1)) fail('invalid_config', 'booking.capacity must be >= 1');
  if (!isInt(booking.maxDaysAhead, 0)) fail('invalid_config', 'booking.maxDaysAhead must be >= 0');
  if (!isInt(booking.customerCancelMinutesBefore, 0)) fail('invalid_config', 'booking.customerCancelMinutesBefore must be >= 0');
  if (typeof booking.sameDay.enabled !== 'boolean' || !isInt(booking.sameDay.leadMinutes, 0)) fail('invalid_config', 'booking.sameDay');
  if (typeof booking.approval.enabled !== 'boolean' || !isInt(booking.approval.autoConfirmMinutesBefore, 0)) fail('invalid_config', 'booking.approval');

  const bh = input.businessHours || {};
  if (!isObj(bh.weekly)) fail('invalid_config', 'businessHours.weekly is required');
  const weekly = Object.fromEntries(T.WEEKDAYS.map(d => {
    if (!(d in bh.weekly)) fail('invalid_config', `businessHours.weekly.${d} がありません（定休日は null）`);
    return [d, hours(bh.weekly[d], 'businessHours.weekly.' + d)];
  }));
  const closedRules = (bh.closedRules || []).map((r, i) => {
    if (!isObj(r) || !T.WEEKDAYS.includes(r.weekday) || !Array.isArray(r.weeksOfMonth) || !r.weeksOfMonth.every(n => isInt(n, 1) && n <= 5)) {
      fail('invalid_config', `businessHours.closedRules[${i}]: {weekday:"sun", weeksOfMonth:[1,3]}`);
    }
    return { weekday: r.weekday, weeksOfMonth: [...r.weeksOfMonth] };
  });
  const specialDays = normalizeSpecialDays(bh.specialDays || {});

  if (!Array.isArray(input.menus) || !input.menus.length) fail('invalid_config', 'menus must be a non-empty array');
  const menus = new Map();
  for (const m of input.menus) {
    if (!isObj(m) || typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(m.id) || menus.has(m.id)) fail('invalid_config', 'menu id: ' + (m && m.id));
    if (typeof m.name !== 'string' || !m.name) fail('invalid_config', `menus.${m.id}.name`);
    const price = p => {
      if (!isInt(p.priceYen) || !isInt(p.durationMinutes, 1) || p.durationMinutes % slot !== 0) {
        fail('invalid_config', `menus.${m.id}: priceYen と durationMinutes（${slot}分単位）を確認してください`);
      }
      if (p.priceMaxYen !== undefined && p.priceMaxYen !== null && (!isInt(p.priceMaxYen) || p.priceMaxYen < p.priceYen)) fail('invalid_config', `menus.${m.id}.priceMaxYen`);
      return { priceYen: p.priceYen, priceMaxYen: p.priceMaxYen ?? p.priceYen, durationMinutes: p.durationMinutes };
    };
    let variants = null;
    if (m.variants !== undefined) {
      if (!isObj(m.variants) || !Object.keys(m.variants).length) fail('invalid_config', `menus.${m.id}.variants`);
      variants = Object.fromEntries(Object.entries(m.variants).map(([k, v]) => [k, { label: v.label || k, ...price(v) }]));
    }
    menus.set(m.id, {
      id: m.id, name: m.name, category: m.category || '', description: m.description || '',
      online: m.online !== false, sortOrder: isInt(m.sortOrder) ? m.sortOrder : menus.size + 1,
      ...(variants ? { variants } : price(m))
    });
  }
  const known = id => { if (!menus.has(id)) fail('invalid_config', 'unknown menu id in rules: ' + id); return id; };
  const list = (v, name) => { if (!Array.isArray(v)) fail('invalid_config', 'rules.' + name + ' must be an array'); return v; };
  const r = input.rules || {};
  const rules = {
    contains: list(r.contains || [], 'contains').map(x => ({ container: known(x.container), included: known(x.included) })),
    normalizations: list(r.normalizations || [], 'normalizations').map(x => {
      if (!Array.isArray(x.from) || x.from.length < 2) fail('invalid_config', 'rules.normalizations[].from needs 2+ menus');
      return { from: x.from.map(known), to: known(x.to) };
    }),
    exclusions: list(r.exclusions || [], 'exclusions').map(x => {
      if (!Array.isArray(x) || x.length < 2) fail('invalid_config', 'rules.exclusions[] needs 2+ menus');
      return x.map(known);
    }),
    combinationDurations: list(r.combinationDurations || [], 'combinationDurations').map(x => {
      if (!Array.isArray(x.menuIds) || x.menuIds.length < 2 || !isInt(x.durationMinutes, 1) || x.durationMinutes % slot !== 0) fail('invalid_config', 'rules.combinationDurations[]');
      return { menuIds: x.menuIds.map(known), durationMinutes: x.durationMinutes };
    }),
    pairDiscounts: list(r.pairDiscounts || [], 'pairDiscounts').map(x => {
      if (!Array.isArray(x.a) || !Array.isArray(x.b) || !isInt(x.discountYen, 1)) fail('invalid_config', 'rules.pairDiscounts[]');
      return { a: x.a.map(known), b: x.b.map(known), discountYen: x.discountYen, label: x.label || '' };
    })
  };
  // Optional coupons: set-price (priceYen) or fixed-discount (discountYen) offers selectable by customers or staff.
  const coupons = new Map();
  if (input.coupons !== undefined && input.coupons !== null) {
    if (!Array.isArray(input.coupons)) fail('invalid_config', 'coupons は配列で書いてください');
    const menuHasRange = m => m.variants
      ? Object.values(m.variants).some(v => v.priceMaxYen > v.priceYen)
      : m.priceMaxYen > m.priceYen;
    const COUPON_KEYS = ['id', 'name', 'description', 'menuIds', 'priceYen', 'discountYen', 'durationMinutes', 'validFrom', 'validUntil', 'weekdays', 'online', 'sortOrder'];
    for (let i = 0; i < input.coupons.length; i++) {
      const c = input.coupons[i];
      if (!isObj(c)) fail('invalid_config', `coupons[${i}] はオブジェクトで書いてください`);
      for (const k of Object.keys(c)) {
        if (!COUPON_KEYS.includes(k)) fail('invalid_config', `coupons[${i}].${k} は使えません`);
      }
      if (typeof c.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(c.id) || coupons.has(c.id)) {
        fail('invalid_config', `coupons[${i}].id は英数字・ハイフン・アンダースコア（1〜40文字、重複不可）で書いてください`);
      }
      if (typeof c.name !== 'string' || !c.name.trim()) {
        fail('invalid_config', `coupons.${c.id}.name（クーポン名）を書いてください`);
      }
      if (c.description !== undefined && c.description !== null && typeof c.description !== 'string') {
        fail('invalid_config', `coupons.${c.id}.description は文字列で書いてください`);
      }
      if (!Array.isArray(c.menuIds) || !c.menuIds.length || new Set(c.menuIds).size !== c.menuIds.length) {
        fail('invalid_config', `coupons.${c.id}.menuIds は重複のない1つ以上のメニューIDの配列で書いてください`);
      }
      for (const mid of c.menuIds) {
        if (typeof mid !== 'string' || !menus.has(mid)) {
          fail('invalid_config', `coupons.${c.id}.menuIds に存在しないメニューID（${mid}）が含まれています`);
        }
      }
      const hasPrice = c.priceYen !== undefined && c.priceYen !== null;
      const hasDiscount = c.discountYen !== undefined && c.discountYen !== null;
      if (hasPrice && hasDiscount) {
        fail('invalid_config', `coupons.${c.id} は priceYen と discountYen のどちらか一方だけを指定してください`);
      }
      if (!hasPrice && !hasDiscount) {
        fail('invalid_config', `coupons.${c.id} は priceYen か discountYen のどちらか一方を指定してください`);
      }
      if (hasPrice && !isInt(c.priceYen, 1)) {
        fail('invalid_config', `coupons.${c.id}.priceYen は1以上の整数にしてください`);
      }
      if (hasDiscount && !isInt(c.discountYen, 1)) {
        fail('invalid_config', `coupons.${c.id}.discountYen は1以上の整数にしてください`);
      }
      if (hasPrice && c.menuIds.some(mid => menuHasRange(menus.get(mid)))) {
        fail('invalid_config', `coupons.${c.id} は料金に幅のあるメニュー（priceMaxYen）を含むため priceYen は使えません。discountYen を使ってください`);
      }
      if (c.durationMinutes !== undefined && c.durationMinutes !== null && (!isInt(c.durationMinutes, 1) || c.durationMinutes % slot !== 0)) {
        fail('invalid_config', `coupons.${c.id}.durationMinutes は ${slot}分単位の正の整数にしてください`);
      }
      if (c.validFrom !== undefined && c.validFrom !== null && !T.isDate(c.validFrom)) {
        fail('invalid_config', `coupons.${c.id}.validFrom は "YYYY-MM-DD" 形式で書いてください`);
      }
      if (c.validUntil !== undefined && c.validUntil !== null && !T.isDate(c.validUntil)) {
        fail('invalid_config', `coupons.${c.id}.validUntil は "YYYY-MM-DD" 形式で書いてください`);
      }
      if (c.validFrom && c.validUntil && c.validFrom > c.validUntil) {
        fail('invalid_config', `coupons.${c.id}.validUntil は validFrom 以降の日付にしてください`);
      }
      if (c.weekdays !== undefined && c.weekdays !== null) {
        if (!Array.isArray(c.weekdays) || !c.weekdays.length || !c.weekdays.every(w => T.WEEKDAYS.includes(w))) {
          fail('invalid_config', `coupons.${c.id}.weekdays は sun〜sat の配列で書いてください`);
        }
      }
      if (c.online !== undefined && typeof c.online !== 'boolean') {
        fail('invalid_config', `coupons.${c.id}.online は true か false`);
      }
      coupons.set(c.id, Object.freeze({
        id: c.id,
        name: c.name.trim(),
        description: c.description || '',
        menuIds: Object.freeze([...c.menuIds]),
        priceYen: hasPrice ? c.priceYen : null,
        discountYen: hasDiscount ? c.discountYen : null,
        durationMinutes: c.durationMinutes ?? null,
        validFrom: c.validFrom || null,
        validUntil: c.validUntil || null,
        weekdays: c.weekdays ? Object.freeze([...new Set(c.weekdays)]) : null,
        online: c.online !== false,
        sortOrder: isInt(c.sortOrder) ? c.sortOrder : coupons.size + 1
      }));
    }
  }
  // Optional features. All are off unless the config turns them on.
  const FEATURES = ['homepage', 'aiReception', 'karte'];
  const f = input.features === undefined ? {} : input.features;
  if (!isObj(f)) fail('invalid_config', 'features は {"homepage": true/false, "aiReception": true/false, "karte": true/false} の形で書いてください');
  for (const k of Object.keys(f)) if (!FEATURES.includes(k)) fail('invalid_config', `features.${k} は使えません（${FEATURES.join(' / ')}）`);
  for (const k of FEATURES) if (f[k] !== undefined && typeof f[k] !== 'boolean') fail('invalid_config', `features.${k} は true か false`);
  const features = Object.freeze(Object.fromEntries(FEATURES.map(k => [k, f[k] === true])));
  const site = normalizeSite(input.site, features.homepage);
  // AI受付: which AI answers, and daily limits. Ignored unless features.aiReception.
  // ANTHROPIC_MODEL / GEMINI_MODEL in .env override the model.
  const aiIn = input.ai === undefined ? {} : input.ai;
  if (!isObj(aiIn)) fail('invalid_config', 'ai は {"provider": "anthropic", "model": "claude-sonnet-5-5"} の形で書いてください');
  const provider = aiIn.provider ?? 'anthropic';
  if (!['anthropic', 'gemini', 'openai'].includes(provider)) fail('invalid_config', 'ai.provider は anthropic / gemini / openai のどれか');
  const AI_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
  const MODEL_CHECK = {
    anthropic: [m => AI_MODELS.includes(m), `ai.model は ${AI_MODELS.join(' / ')} のどれか`],
    gemini: [m => /^gemini-[a-z0-9.-]{1,60}$/.test(m), 'ai.model は "gemini-3.1-flash-lite" のような Gemini のモデル名'],
    openai: [m => /^gpt-[a-z0-9.-]{1,60}$/.test(m), 'ai.model は "gpt-5.6-luna" のような OpenAI のモデル名']
  };
  if (aiIn.model !== undefined && !MODEL_CHECK[provider][0](String(aiIn.model))) fail('invalid_config', MODEL_CHECK[provider][1]);
  for (const k of ['dailyLimitPerUser', 'dailyLimitTotal']) if (aiIn[k] !== undefined && !isInt(aiIn[k], 0)) fail('invalid_config', `ai.${k} は0以上の整数（0は上限なし）`);
  const ai = Object.freeze({ provider, model: aiIn.model || { anthropic: 'claude-sonnet-5-5', gemini: 'gemini-3.1-flash-lite', openai: 'gpt-5.6-luna' }[provider],
    dailyLimitPerUser: aiIn.dailyLimitPerUser || 0, dailyLimitTotal: aiIn.dailyLimitTotal || 0 });
  // Notifications: owner notices ("email" | "line" | "none"), customer notices (LINE / email), and reminders.
  // "email" (default): to the owner's own Gmail (OWNER_EMAIL + GMAIL_APP_PASSWORD). Uses no LINE messages.
  // "line": LINE push to OWNER_LINE_USER_ID (counts toward the LINE plan's monthly message limit). "none": no notice.
  const notifyIn = input.notify === undefined ? {} : input.notify;
  if (!isObj(notifyIn)) fail('invalid_config', 'notify は {"owner": "email", "customer": {"line": true, "email": true}, "reminder": {"enabled": true, "daysBefore": 1, "time": "19:00"}} の形で書いてください');
  for (const k of Object.keys(notifyIn)) if (!['owner', 'customer', 'reminder'].includes(k)) fail('invalid_config', `notify.${k} は使えません（owner / customer / reminder）`);
  const ownerNotify = notifyIn.owner ?? 'email';
  if (!['email', 'line', 'none'].includes(ownerNotify)) fail('invalid_config', 'notify.owner は email / line / none のどれか');

  const custIn = notifyIn.customer === undefined ? {} : notifyIn.customer;
  if (!isObj(custIn)) fail('invalid_config', 'notify.customer は {"line": true/false, "email": true/false} の形で書いてください');
  for (const k of Object.keys(custIn)) if (!['line', 'email'].includes(k)) fail('invalid_config', `notify.customer.${k} は使えません（line / email）`);
  if (custIn.line !== undefined && typeof custIn.line !== 'boolean') fail('invalid_config', 'notify.customer.line は true か false');
  if (custIn.email !== undefined && typeof custIn.email !== 'boolean') fail('invalid_config', 'notify.customer.email は true か false');
  const customerNotify = Object.freeze({ line: custIn.line !== false, email: custIn.email !== false });

  const remIn = notifyIn.reminder === undefined ? {} : notifyIn.reminder;
  if (!isObj(remIn)) fail('invalid_config', 'notify.reminder は {"enabled": true/false, "daysBefore": 1, "time": "19:00"} の形で書いてください');
  for (const k of Object.keys(remIn)) if (!['enabled', 'daysBefore', 'time'].includes(k)) fail('invalid_config', `notify.reminder.${k} は使えません（enabled / daysBefore / time）`);
  if (remIn.enabled !== undefined && typeof remIn.enabled !== 'boolean') fail('invalid_config', 'notify.reminder.enabled は true か false');
  const daysBefore = remIn.daysBefore ?? 1;
  if (!isInt(daysBefore, 0) || daysBefore > 7) fail('invalid_config', 'notify.reminder.daysBefore は 0〜7 の整数');
  const remTime = remIn.time ?? '19:00';
  if (!T.isTime(remTime)) fail('invalid_config', 'notify.reminder.time は "00:00"〜"23:59" の "HH:MM" 形式で書いてください');
  const reminderNotify = Object.freeze({ enabled: remIn.enabled !== false, daysBefore, time: remTime });

  const notify = Object.freeze({ owner: ownerNotify, customer: customerNotify, reminder: reminderNotify });
  // Admin calendar display range (optional). Defaults to 06:00-24:00.
  const adminIn = input.admin === undefined ? {} : input.admin;
  if (!isObj(adminIn)) fail('invalid_config', 'admin は {"calendarStart": "06:00", "calendarEnd": "24:00"} の形で書いてください');
  for (const k of Object.keys(adminIn)) if (!['calendarStart', 'calendarEnd'].includes(k)) fail('invalid_config', `admin.${k} は使えません（calendarStart / calendarEnd）`);
  const calStart = adminIn.calendarStart ?? '06:00';
  const calEnd = adminIn.calendarEnd ?? '24:00';
  if (!T.isTime(calStart)) fail('invalid_config', 'admin.calendarStart は "00:00"〜"23:59" の "HH:MM" 形式で書いてください');
  if (calEnd !== '24:00' && !T.isTime(calEnd)) fail('invalid_config', 'admin.calendarEnd は "00:01"〜"24:00" の "HH:MM" 形式で書いてください');
  const calEndMin = calEnd === '24:00' ? 1440 : T.toMinutes(calEnd);
  if (calEndMin <= T.toMinutes(calStart)) fail('invalid_config', 'admin.calendarEnd は admin.calendarStart より後の時刻にしてください');
  const admin = Object.freeze({ calendarStart: calStart, calendarEnd: calEnd });
  return Object.freeze({ salon, booking, businessHours: { weekly, closedRules, specialDays }, menus, coupons, rules, features, site, ai, notify, admin });
}

// Homepage text (features.homepage). Plain text only: the page escapes everything, so no HTML here.
function normalizeSite(input, required) {
  if (input === undefined || input === null) {
    if (required) fail('invalid_config', 'features.homepage が true のときは site（住所・電話予約を受けるかなど）を書いてください');
    return null;
  }
  if (!isObj(input)) fail('invalid_config', 'site はオブジェクトで書いてください');
  const KEYS = { catchcopy: 60, concept: 1500, address: 120, access: 300, phone: 20, notes: 600 };
  const out = {};
  for (const [k, max] of Object.entries(KEYS)) {
    const v = input[k];
    if (v === undefined || v === null || v === '') { out[k] = ''; continue; }
    if (typeof v !== 'string' || [...v].length > max) fail('invalid_config', `site.${k} は${max}文字以内の文字列`);
    out[k] = v;
  }
  for (const k of ['instagramUrl', 'mapUrl']) {
    const v = input[k];
    if (v === undefined || v === null || v === '') { out[k] = ''; continue; }
    if (typeof v !== 'string' || !/^https:\/\/[^\s"'<>]+$/.test(v) || v.length > 300) fail('invalid_config', `site.${k} は https:// で始まるURL`);
    out[k] = v;
  }
  // Phone bookings: false (default) shows "お電話でのご予約は承っておりません"; true shows the number as a way to book.
  if (input.phoneBooking !== undefined && typeof input.phoneBooking !== 'boolean') fail('invalid_config', 'site.phoneBooking は true か false');
  out.phoneBooking = input.phoneBooking === true;
  out.lineUrl = '';
  if (input.lineUrl !== undefined && input.lineUrl !== null && input.lineUrl !== '') {
    if (typeof input.lineUrl !== 'string' || !/^https:\/\/[^\s"'<>]+$/.test(input.lineUrl) || input.lineUrl.length > 300) fail('invalid_config', 'site.lineUrl は https:// で始まるURL（LINEの友だち追加URL）');
    out.lineUrl = input.lineUrl;
  }
  const color = input.themeColor ?? '#06c755';
  if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) fail('invalid_config', 'site.themeColor は "#06c755" のような6桁の色コード');
  out.themeColor = color;
  const sections = input.sections ?? [];
  if (!Array.isArray(sections) || sections.length > 8) fail('invalid_config', 'site.sections は8個までの配列');
  out.sections = sections.map((x, i) => {
    if (!isObj(x) || typeof x.title !== 'string' || !x.title || [...x.title].length > 40 || typeof x.body !== 'string' || [...x.body].length > 1500) {
      fail('invalid_config', `site.sections[${i}] は {"title": 40文字以内, "body": 1500文字以内}`);
    }
    return { title: x.title, body: x.body };
  });
  return Object.freeze(out);
}

// specialDays: { "2026-12-31": {closed:true} | {open:"10:00", close:"15:00"} }
function normalizeSpecialDays(input) {
  if (!isObj(input)) fail('invalid_special_days');
  const out = {};
  for (const [date, v] of Object.entries(input)) {
    if (!T.isDate(date) || !isObj(v)) fail('invalid_special_days', date);
    out[date] = v.closed === true ? { closed: true } : { closed: false, ...hours(v, 'specialDays.' + date) };
  }
  return out;
}

// Opening hours of one day: {closed, open, close, reason}.
function dayHours(config, date, extraSpecialDays = {}) {
  const special = extraSpecialDays[date] || config.businessHours.specialDays[date];
  if (special) return special.closed ? { closed: true, open: null, close: null, reason: 'special_closed' } : { closed: false, open: special.open, close: special.close, lastStart: special.lastStart || null, reason: 'special_open' };
  const wd = T.weekday(date);
  const base = config.businessHours.weekly[wd];
  if (!base) return { closed: true, open: null, close: null, reason: 'regular_holiday' };
  if (config.businessHours.closedRules.some(r => r.weekday === wd && r.weeksOfMonth.includes(T.weekOfMonth(date)))) {
    return { closed: true, open: null, close: null, reason: 'regular_holiday' };
  }
  return { closed: false, open: base.open, close: base.close, lastStart: base.lastStart || null, reason: null };
}

module.exports = { normalizeConfig, normalizeSpecialDays, dayHours, DEFAULT_BOOKING };
