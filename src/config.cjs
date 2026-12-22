'use strict';
// Salon configuration: menus, combination rules, business hours and booking policy.
// Everything shop-specific lives here, so a new salon only writes a JSON file.

const { fail } = require('./errors.cjs');
const T = require('./time.cjs');

const DEFAULT_CANCEL_REASONS = Object.freeze([
  Object.freeze({
    id: 'customer_request',
    label: 'お客様のご都合',
    customerMessage: 'ご予約のキャンセルを承りました。',
    notifyCustomer: true
  }),
  Object.freeze({
    id: 'store',
    label: '店舗都合',
    customerMessage: '店舗都合により、ご予約を取り消しました。ご迷惑をおかけし申し訳ありません。',
    notifyCustomer: true
  }),
  Object.freeze({
    id: 'no_show',
    label: '無断キャンセル',
    customerMessage: '',
    notifyCustomer: false
  })
]);

const REQUIRED_CANCEL_REASON_IDS = Object.freeze(['customer_request', 'store']);

const DEFAULT_BOOKING = Object.freeze({
  slotMinutes: 10,                    // every start and duration is a multiple of this
  customerStartIntervalMinutes: 30,   // customers pick starts on this grid (plus gap-fill starts)
  gapFill: true,                      // also offer the end time of an existing booking as a start
  capacity: 1,                        // bookings that may overlap (number of seats / stylists)
  maxDaysAhead: 90,                   // customers cannot book further ahead than this
  customerCancelMinutesBefore: 0,     // customers can cancel online until this many minutes before the start, or 'previous_day' (not on the day)
  sameDay: { enabled: true, leadMinutes: 60 },
  approval: { enabled: false, autoConfirmMinutesBefore: 60 },
  dailyLimits: Object.freeze({ perPhone: 3, perEmail: 3, total: 30 }),
  cancelReasons: DEFAULT_CANCEL_REASONS
});

function normalizeCancelReasons(input) {
  if (input === undefined || input === null) return DEFAULT_CANCEL_REASONS;
  if (!Array.isArray(input)) fail('invalid_config', 'booking.cancelReasons は配列で書いてください');
  if (input.length > 10) fail('invalid_config', 'booking.cancelReasons は最大10件までです');
  const seen = new Set();
  const ALLOWED_KEYS = ['id', 'label', 'customerMessage', 'notifyCustomer'];
  const out = input.map((item, i) => {
    const where = `booking.cancelReasons[${i}]`;
    if (!isObj(item)) fail('invalid_config', `${where} はオブジェクトで書いてください`);
    for (const k of Object.keys(item)) {
      if (!ALLOWED_KEYS.includes(k)) fail('invalid_config', `${where}.${k} は使えません（id / label / customerMessage / notifyCustomer）`);
    }
    if (typeof item.id !== 'string' || !/^[a-z0-9_]{1,30}$/.test(item.id)) {
      fail('invalid_config', `${where}.id は英小文字・数字・アンダースコア（1〜30文字）で書いてください`);
    }
    if (item.id === 'customer_withdrawn') {
      fail('invalid_config', 'booking.cancelReasons に "customer_withdrawn" は使えません（取り下げ専用の予約IDです）');
    }
    if (seen.has(item.id)) fail('invalid_config', `booking.cancelReasons の id（${item.id}）が重複しています`);
    seen.add(item.id);
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    if (!label || [...label].length > 40 || /[\u0000-\u001f\u007f]/.test(label)) {
      fail('invalid_config', `booking.cancelReasons.${item.id}.label（表示名）は1〜40文字で書いてください`);
    }
    if (typeof item.notifyCustomer !== 'boolean') {
      fail('invalid_config', `booking.cancelReasons.${item.id}.notifyCustomer は true か false で指定してください`);
    }
    const rawMsg = item.customerMessage === undefined || item.customerMessage === null ? '' : item.customerMessage;
    if (typeof rawMsg !== 'string') {
      fail('invalid_config', `booking.cancelReasons.${item.id}.customerMessage は文字列で書いてください`);
    }
    const msg = rawMsg.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(msg)) {
      fail('invalid_config', `booking.cancelReasons.${item.id}.customerMessage に使えない文字が含まれています`);
    }
    if ([...msg].length > 200) {
      fail('invalid_config', `booking.cancelReasons.${item.id}.customerMessage は200文字以内で書いてください`);
    }
    if (item.notifyCustomer && !msg) {
      fail('invalid_config', `booking.cancelReasons.${item.id}.customerMessage（お客様への文面）を書いてください`);
    }
    return Object.freeze({ id: item.id, label, customerMessage: msg, notifyCustomer: item.notifyCustomer });
  });
  for (const reqId of REQUIRED_CANCEL_REASON_IDS) {
    if (!seen.has(reqId)) {
      fail('invalid_config', `booking.cancelReasons には必須の理由（${REQUIRED_CANCEL_REASON_IDS.join(' と ')}）を残してください`);
    }
  }
  return Object.freeze(out);
}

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
  const cancelReasons = normalizeCancelReasons(b.cancelReasons);
  const booking = {
    ...DEFAULT_BOOKING, ...b,
    sameDay: { ...DEFAULT_BOOKING.sameDay, ...(b.sameDay || {}) },
    approval: { ...DEFAULT_BOOKING.approval, ...(b.approval || {}) },
    dailyLimits: Object.freeze(dailyLimits),
    cancelReasons
  };
  const slot = booking.slotMinutes;
  if (!isInt(slot, 1) || 1440 % slot !== 0) fail('invalid_config', 'booking.slotMinutes must divide 1440');
  if (!isInt(booking.customerStartIntervalMinutes, 1) || booking.customerStartIntervalMinutes % slot !== 0) {
    fail('invalid_config', 'booking.customerStartIntervalMinutes must be a multiple of slotMinutes');
  }
  if (!isInt(booking.capacity, 1)) fail('invalid_config', 'booking.capacity は1以上の整数にしてください');
  if (!isInt(booking.maxDaysAhead, 0)) fail('invalid_config', '予約できる先の上限（booking.maxDaysAhead）は0以上の整数にしてください');
  if (!isInt(booking.customerCancelMinutesBefore, 0) && booking.customerCancelMinutesBefore !== 'previous_day') fail('invalid_config', 'お客様のキャンセル期限（booking.customerCancelMinutesBefore）は0以上の整数か "previous_day"（前日まで）にしてください');
  if (typeof booking.sameDay.enabled !== 'boolean' || !isInt(booking.sameDay.leadMinutes, 0)) fail('invalid_config', '当日予約の設定（booking.sameDay）を確認してください（enabled は true/false、leadMinutes は0以上の整数）');
  if (typeof booking.approval.enabled !== 'boolean' || !isInt(booking.approval.autoConfirmMinutesBefore, 0)) fail('invalid_config', '予約の承認制（booking.approval）を確認してください');

  const bh = input.businessHours || {};
  if (!isObj(bh.weekly)) fail('invalid_config', 'businessHours.weekly is required');
  const weekly = normalizeWeekly(bh.weekly, 'businessHours.weekly');
  const closedRules = normalizeClosedRules(bh.closedRules || [], 'businessHours.closedRules');
  const schedule = normalizeBusinessHoursSchedule(bh.schedule || []);
  const specialDays = normalizeSpecialDays(bh.specialDays || {});

  const normalizedMenus = normalizeMenuList(input.menus, slot, { strict: false });
  const menus = new Map();
  for (const m of normalizedMenus) menus.set(m.id, m);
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
  const FEATURES = ['homepage', 'aiReception', 'karte', 'retail'];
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
  for (const k of Object.keys(notifyIn)) if (!['owner', 'customer', 'reminder', 'reviewRequest'].includes(k)) fail('invalid_config', `notify.${k} は使えません（owner / customer / reminder / reviewRequest）`);
  const ownerNotify = notifyIn.owner ?? 'email';
  if (!['email', 'line', 'none'].includes(ownerNotify)) fail('invalid_config', 'notify.owner は email / line / none のどれか');

  const custIn = notifyIn.customer === undefined ? {} : notifyIn.customer;
  if (!isObj(custIn)) fail('invalid_config', 'notify.customer は {"line": true/false, "email": true/false} の形で書いてください');
  for (const k of Object.keys(custIn)) if (!['line', 'email', 'emailInLine'].includes(k)) fail('invalid_config', `notify.customer.${k} は使えません（line / email / emailInLine）`);
  if (custIn.line !== undefined && typeof custIn.line !== 'boolean') fail('invalid_config', 'notify.customer.line は true か false');
  if (custIn.email !== undefined && typeof custIn.email !== 'boolean') fail('invalid_config', 'notify.customer.email は true か false');
  // emailInLine: in LINE, friends of the official account (who get LINE notices) see an optional email field too.
  // The email is kept with the booking and karte, and used when LINE cannot reach them (no longer a friend).
  if (custIn.emailInLine !== undefined && typeof custIn.emailInLine !== 'boolean') fail('invalid_config', 'notify.customer.emailInLine は true か false');
  const customerNotify = Object.freeze({ line: custIn.line !== false, email: custIn.email !== false, ...(custIn.emailInLine ? { emailInLine: true } : {}) });

  const remIn = notifyIn.reminder === undefined ? {} : notifyIn.reminder;
  if (!isObj(remIn)) fail('invalid_config', 'notify.reminder は {"enabled": true/false, "daysBefore": 1, "time": "19:00"} の形で書いてください');
  for (const k of Object.keys(remIn)) if (!['enabled', 'daysBefore', 'time', 'sameDayTime'].includes(k)) fail('invalid_config', `notify.reminder.${k} は使えません（enabled / daysBefore / time / sameDayTime）`);
  if (remIn.enabled !== undefined && typeof remIn.enabled !== 'boolean') fail('invalid_config', 'notify.reminder.enabled は true か false');
  const daysBefore = remIn.daysBefore ?? 1;
  if (!isInt(daysBefore, 0) || daysBefore > 7) fail('invalid_config', 'notify.reminder.daysBefore は 0〜7 の整数');
  const remTime = remIn.time ?? '19:00';
  if (!T.isTime(remTime)) fail('invalid_config', 'notify.reminder.time は "00:00"〜"23:59" の "HH:MM" 形式で書いてください');
  // sameDayTime: a second reminder on the day itself, only for customers whose カルテ asks for it (sameDayReminder).
  const sameDayTime = remIn.sameDayTime ?? null;
  if (sameDayTime !== null && !T.isTime(sameDayTime)) fail('invalid_config', 'notify.reminder.sameDayTime は "HH:MM" 形式か null で書いてください');
  const reminderNotify = Object.freeze({ enabled: remIn.enabled !== false, daysBefore, time: remTime, sameDayTime });

  const notify = Object.freeze({ owner: ownerNotify, customer: customerNotify, reminder: reminderNotify, reviewRequest: normalizeReviewRequest(notifyIn.reviewRequest) });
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
  const faq = normalizeFaq(input.faq);
  // カルテの保存期間: deleteAfterYears set → a customer whose last booking started that many years ago
  // (and who has nothing booked ahead) is deleted by the scheduled work, once a day. null = keep forever.
  const karteIn = input.karte === undefined ? {} : input.karte;
  // customerPastVisits: how many past visits (date + menu only) LINE customers see on their My Page. 0 = not shown.
  if (!isObj(karteIn)) fail('invalid_config', 'karte は {"deleteAfterYears": 2, "customerPastVisits": 3} の形で書いてください');
  for (const k of Object.keys(karteIn)) if (!['deleteAfterYears', 'customerPastVisits'].includes(k)) fail('invalid_config', `karte.${k} は使えません（deleteAfterYears / customerPastVisits）`);
  const deleteAfterYears = karteIn.deleteAfterYears ?? null;
  if (deleteAfterYears !== null && (!isInt(deleteAfterYears, 1) || deleteAfterYears > 20)) fail('invalid_config', 'karte.deleteAfterYears は 1〜20 の整数か null');
  const customerPastVisits = karteIn.customerPastVisits ?? 0;
  if (!isInt(customerPastVisits, 0) || customerPastVisits > 10) fail('invalid_config', 'karte.customerPastVisits は 0〜10 の整数（0 = マイページに出さない）');
  const karte = Object.freeze({ deleteAfterYears, customerPastVisits });
  const retail = normalizeRetail(input.retail);
  return Object.freeze({ salon, booking, businessHours: { weekly, closedRules, schedule, specialDays }, menus, coupons, faq, rules, features, site, ai, notify, admin, karte, retail });
}

// 物販 (features.retail): how long a ready order is kept, orders per LINE user a day, and the terms shown on the
// final confirmation screen (return policy, link to the salon's 特定商取引法に基づく表記 page).
const DEFAULT_RETURN_POLICY = '開封後の返品・交換はお受けできません。初期不良の場合は交換いたします。';
function normalizeRetail(input) {
  const r = input === undefined ? {} : input;
  if (!isObj(r)) fail('invalid_config', 'retail は {"holdDays": 30, "dailyLimitPerUser": 3, "returnPolicy": "…", "legalUrl": "https://…"} の形で書いてください');
  for (const k of Object.keys(r)) if (!['holdDays', 'dailyLimitPerUser', 'returnPolicy', 'legalUrl'].includes(k)) fail('invalid_config', `retail.${k} は使えません（holdDays / dailyLimitPerUser / returnPolicy / legalUrl）`);
  const holdDays = r.holdDays ?? 30;
  if (!isInt(holdDays, 1) || holdDays > 90) fail('invalid_config', 'retail.holdDays は 1〜90 の整数');
  const dailyLimitPerUser = r.dailyLimitPerUser ?? 3;
  if (!isInt(dailyLimitPerUser, 0) || dailyLimitPerUser > 20) fail('invalid_config', 'retail.dailyLimitPerUser は 0〜20 の整数（0は上限なし）');
  const returnPolicy = r.returnPolicy ?? DEFAULT_RETURN_POLICY;
  if (typeof returnPolicy !== 'string' || !returnPolicy.trim() || returnPolicy.length > 300) fail('invalid_config', 'retail.returnPolicy は300文字までの文章');
  const legalUrl = r.legalUrl ?? null;
  if (legalUrl !== null && (typeof legalUrl !== 'string' || !/^https:\/\/[^\s"<>]{3,300}$/.test(legalUrl))) fail('invalid_config', 'retail.legalUrl は https:// で始まるURLか null');
  return Object.freeze({ holdDays, dailyLimitPerUser, returnPolicy: returnPolicy.trim(), legalUrl });
}

// Menus normalization.
// - strict: false (config.json load via normalizeConfig): preserves backward compatibility by
//   silently dropping unknown keys (e.g. memo) and not enforcing UI-only upper limits.
// - strict: true (admin UI save via normalizeOverrides): rejects unknown keys and enforces
//   UI caps (max 100 items, name 1..40, category 0..20, description 0..200, price 0..1,000,000, duration 1..600).
function normalizeMenuList(input, slot = DEFAULT_BOOKING.slotMinutes, { strict = false } = {}) {
  if (!Array.isArray(input) || !input.length) fail('invalid_config', 'menus must be a non-empty array');
  if (strict && input.length > 100) fail('invalid_config', 'メニューは最大100件までです');
  const ALLOWED_KEYS = ['id', 'name', 'category', 'description', 'priceYen', 'priceMaxYen', 'priceFrom', 'durationMinutes', 'variants', 'online', 'hidden', 'sortOrder'];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < input.length; i++) {
    const m = input[i];
    if (!isObj(m) || typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(m.id) || seen.has(m.id)) {
      fail('invalid_config', 'menu id: ' + (m && m.id));
    }
    if (strict) {
      for (const k of Object.keys(m)) {
        if (!ALLOWED_KEYS.includes(k)) fail('invalid_config', `menus.${m.id}.${k} は使えません`);
      }
    }
    seen.add(m.id);
    let name;
    if (strict) {
      name = typeof m.name === 'string' ? m.name.trim() : '';
      if (!name || [...name].length > 40 || /[\u0000-\u001f\u007f]/.test(name)) {
        fail('invalid_config', `menus.${m.id}.name（メニュー名）は1〜40文字で書いてください`);
      }
    } else {
      if (typeof m.name !== 'string' || !m.name) fail('invalid_config', `menus.${m.id}.name`);
      name = m.name;
    }
    let category;
    if (strict) {
      const rawCat = m.category === undefined || m.category === null ? '' : m.category;
      if (typeof rawCat !== 'string') fail('invalid_config', `menus.${m.id}.category は文字列で書いてください`);
      category = rawCat.trim();
      if ([...category].length > 20 || /[\u0000-\u001f\u007f]/.test(category)) {
        fail('invalid_config', `menus.${m.id}.category は20文字以内で書いてください`);
      }
    } else {
      category = typeof m.category === 'string' ? m.category : '';
    }
    let description;
    if (strict) {
      const rawDesc = m.description === undefined || m.description === null ? '' : m.description;
      if (typeof rawDesc !== 'string') fail('invalid_config', `menus.${m.id}.description は文字列で書いてください`);
      description = rawDesc.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
      if ([...description].length > 200 || /[\u0000-\u0009\u000b-\u001f\u007f]/.test(description)) {
        fail('invalid_config', `menus.${m.id}.description は200文字以内で書いてください`);
      }
    } else {
      description = typeof m.description === 'string' ? m.description : '';
    }
    if (strict) {
      if (m.online !== undefined && typeof m.online !== 'boolean') {
        fail('invalid_config', `menus.${m.id}.online は true か false で指定してください`);
      }
      if (m.hidden !== undefined && typeof m.hidden !== 'boolean') {
        fail('invalid_config', `menus.${m.id}.hidden は true か false で指定してください`);
      }
      if (m.sortOrder !== undefined && m.sortOrder !== null && !isInt(m.sortOrder, 0)) {
        fail('invalid_config', `menus.${m.id}.sortOrder は0以上の整数で指定してください`);
      }
    }
    const checkPrice = (p, allowFrom) => {
      if (!isInt(p.priceYen, 0) || (strict && p.priceYen > 1000000)) {
        fail('invalid_config', `menus.${m.id}.priceYen は0〜1,000,000円の整数にしてください`);
      }
      if (!isInt(p.durationMinutes, 1) || (strict && p.durationMinutes > 600) || p.durationMinutes % slot !== 0) {
        fail('invalid_config', `menus.${m.id}: priceYen と durationMinutes（${slot}分単位${strict ? '・1〜600分' : ''}）を確認してください`);
      }
      if (p.priceMaxYen !== undefined && p.priceMaxYen !== null) {
        if (!isInt(p.priceMaxYen, p.priceYen) || (strict && p.priceMaxYen > 1000000)) {
          fail('invalid_config', `menus.${m.id}.priceMaxYen は料金以上${strict ? '・1,000,000円以下' : ''}の整数にしてください`);
        }
      }
      const priceMaxYen = p.priceMaxYen ?? p.priceYen;
      if (strict && allowFrom && p.priceFrom !== undefined && typeof p.priceFrom !== 'boolean') {
        fail('invalid_config', `menus.${m.id}.priceFrom は true か false で指定してください`);
      }
      const priceFrom = allowFrom ? (p.priceFrom === true && priceMaxYen === p.priceYen) : false;
      return allowFrom
        ? { priceYen: p.priceYen, priceMaxYen, priceFrom, durationMinutes: p.durationMinutes }
        : { priceYen: p.priceYen, priceMaxYen, durationMinutes: p.durationMinutes };
    };
    let variants = null;
    if (m.variants !== undefined && m.variants !== null) {
      if (!isObj(m.variants) || !Object.keys(m.variants).length) fail('invalid_config', `menus.${m.id}.variants`);
      variants = Object.fromEntries(Object.entries(m.variants).map(([k, v]) => {
        if (!isObj(v)) fail('invalid_config', `menus.${m.id}.variants.${k}`);
        return [k, { label: typeof v.label === 'string' && v.label.trim() ? v.label.trim() : k, ...checkPrice(v, false) }];
      }));
    }
    out.push({
      id: m.id,
      name,
      category,
      description,
      online: m.online !== false,
      hidden: m.hidden === true,
      sortOrder: isInt(m.sortOrder, 0) ? m.sortOrder : i + 1,
      ...(variants ? { variants } : checkPrice(m, true))
    });
  }
  if (!out.some(m => !m.hidden)) {
    fail('invalid_config', 'お客様が選べるメニューが1つ以上必要です');
  }
  return out;
}

// Appends menus added to config.json after an admin override was saved (with continuing sortOrder),
// so editing my-salon.json to add new menus / coupons never breaks an existing overrides doc.
function mergeMenusWithConfig(rawConfig, overrideMenus, slot = DEFAULT_BOOKING.slotMinutes) {
  const baseMenus = normalizeMenuList(rawConfig.menus, slot, { strict: false })
    .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1));
  const ovSorted = [...overrideMenus]
    .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1))
    .map(m => JSON.parse(JSON.stringify(m)));
  const ovIds = new Set(ovSorted.map(m => m.id));
  let nextOrder = ovSorted.reduce((max, m) => Math.max(max, isInt(m.sortOrder, 0) ? m.sortOrder : 0), 0);
  for (const m of baseMenus) {
    if (!ovIds.has(m.id)) {
      nextOrder += 1;
      ovSorted.push({ ...JSON.parse(JSON.stringify(m)), sortOrder: nextOrder });
    }
  }
  return ovSorted;
}

// Rejects an explicit admin save that removes a menu ID still referenced by coupons or rules.
function assertMenusKeepReferencedIds(rawConfig, menus) {
  const nextIds = new Set(menus.map(m => m.id));
  for (const c of (Array.isArray(rawConfig.coupons) ? rawConfig.coupons : [])) {
    if (c && Array.isArray(c.menuIds) && c.menuIds.some(mid => !nextIds.has(mid))) {
      fail('invalid_config', `このメニューはクーポン「${c.name || c.id}」で使われています。消さずに非表示にしてください`);
    }
  }
  const r = rawConfig.rules || {};
  const ruleRefs = [
    ...(Array.isArray(r.contains) ? r.contains.flatMap(x => [x?.container, x?.included]) : []),
    ...(Array.isArray(r.normalizations) ? r.normalizations.flatMap(x => [...(x?.from || []), x?.to]) : []),
    ...(Array.isArray(r.exclusions) ? r.exclusions.flat() : []),
    ...(Array.isArray(r.combinationDurations) ? r.combinationDurations.flatMap(x => x?.menuIds || []) : []),
    ...(Array.isArray(r.pairDiscounts) ? r.pairDiscounts.flatMap(x => [...(x?.a || []), ...(x?.b || [])]) : [])
  ];
  for (const mid of ruleRefs) {
    if (typeof mid === 'string' && !nextIds.has(mid)) {
      fail('invalid_config', 'このメニューは組み合わせルールで使われています。消さずに非表示にしてください');
    }
  }
}

// FAQ for AI受付: up to 30 items, question <= 100 chars, answer <= 1,000 chars, unique id, optional keywords.
function normalizeFaq(input) {
  if (input === undefined || input === null) return Object.freeze([]);
  if (!Array.isArray(input)) fail('invalid_config', 'faq は配列で書いてください');
  if (input.length > 30) fail('invalid_config', 'faq は最大30件までです');
  const seen = new Set();
  const FAQ_KEYS = ['id', 'question', 'answer', 'keywords'];
  const out = input.map((f, i) => {
    const where = `faq[${i}]`;
    if (!isObj(f)) fail('invalid_config', `${where} はオブジェクトで書いてください`);
    for (const k of Object.keys(f)) {
      if (!FAQ_KEYS.includes(k)) fail('invalid_config', `${where}.${k} は使えません（id / question / answer / keywords）`);
    }
    if (typeof f.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(f.id)) {
      fail('invalid_config', `${where}.id は英数字・ハイフン・アンダースコア（1〜40文字）で書いてください`);
    }
    if (seen.has(f.id)) fail('invalid_config', `faq の id（${f.id}）が重複しています`);
    seen.add(f.id);
    const question = typeof f.question === 'string' ? f.question.trim() : '';
    if (!question) fail('invalid_config', `faq.${f.id}.question（質問文）を書いてください`);
    if ([...question].length > 100) fail('invalid_config', `faq.${f.id}.question は100文字以内で書いてください`);
    const answer = typeof f.answer === 'string' ? f.answer.trim() : '';
    if (!answer) fail('invalid_config', `faq.${f.id}.answer（回答文）を書いてください`);
    if ([...answer].length > 1000) fail('invalid_config', `faq.${f.id}.answer は1,000文字以内で書いてください`);
    let keywords = [];
    if (f.keywords !== undefined && f.keywords !== null) {
      if (!Array.isArray(f.keywords)) fail('invalid_config', `faq.${f.id}.keywords は文字列の配列で書いてください`);
      if (f.keywords.length > 20) fail('invalid_config', `faq.${f.id}.keywords は20個までにしてください`);
      const kwSet = new Set();
      for (const raw of f.keywords) {
        if (typeof raw !== 'string') fail('invalid_config', `faq.${f.id}.keywords は文字列の配列で書いてください`);
        const kw = raw.trim();
        if (!kw) continue;
        if ([...kw].length > 40) fail('invalid_config', `faq.${f.id}.keywords の各キーワードは40文字以内にしてください`);
        kwSet.add(kw);
      }
      keywords = [...kwSet];
    }
    return Object.freeze({ id: f.id, question, answer, keywords: Object.freeze(keywords) });
  });
  return Object.freeze(out);
}

function normalizeWeekly(weeklyIn, where = 'businessHours.weekly') {
  if (!isObj(weeklyIn)) fail('invalid_config', where + ' はオブジェクトで指定してください');
  return Object.fromEntries(T.WEEKDAYS.map(d => {
    if (!(d in weeklyIn)) fail('invalid_config', `${where}.${d} がありません（定休日は null）`);
    return [d, hours(weeklyIn[d], where + '.' + d)];
  }));
}

function normalizeClosedRules(rulesIn, where = 'businessHours.closedRules') {
  if (!Array.isArray(rulesIn)) fail('invalid_config', where + ' は配列で指定してください');
  return rulesIn.map((r, i) => {
    if (!isObj(r) || !T.WEEKDAYS.includes(r.weekday) || !Array.isArray(r.weeksOfMonth) || !r.weeksOfMonth.every(n => isInt(n, 1) && n <= 5)) {
      fail('invalid_config', `${where}[${i}]: {weekday:"sun", weeksOfMonth:[1,3]}`);
    }
    return { weekday: r.weekday, weeksOfMonth: [...new Set(r.weeksOfMonth)].sort((a, b) => a - b) };
  });
}

// Scheduled changes to weekly hours / closedRules: [{ from: "YYYY-MM-DD", weekly, closedRules }] sorted ascending by from.
function normalizeBusinessHoursSchedule(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) fail('invalid_config', 'businessHoursSchedule は配列で指定してください');
  const seen = new Set();
  const out = input.map((entry, i) => {
    const where = `businessHoursSchedule[${i}]`;
    if (!isObj(entry)) fail('invalid_config', where + ' はオブジェクトで指定してください');
    for (const k of Object.keys(entry)) {
      if (!['from', 'weekly', 'closedRules'].includes(k)) fail('invalid_config', `${where}.${k} は使えません（from / weekly / closedRules）`);
    }
    if (!T.isDate(entry.from)) fail('invalid_config', `${where}.from は "YYYY-MM-DD" 形式で指定してください`);
    if (seen.has(entry.from)) fail('invalid_config', `適用開始日 ${entry.from} が重複しています`);
    seen.add(entry.from);
    return {
      from: entry.from,
      weekly: normalizeWeekly(entry.weekly, where + '.weekly'),
      closedRules: normalizeClosedRules(entry.closedRules || [], where + '.closedRules')
    };
  });
  out.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  return out;
}

// 口コミ案内 (notify.reviewRequest): after a visit, one message with links to the pages where the salon asks for reviews.
// No links = off. Only `links` can be changed from the admin screen; the rest are config.json values with defaults.
const DEFAULT_REVIEW_MESSAGE = '本日はご来店ありがとうございました。よろしければ、ご感想をお聞かせください。';
const REVIEW_KEYS = ['links', 'delayMinutes', 'quietHours', 'intervalDays', 'message', 'sendBy'];

function normalizeReviewLinks(input) {
  if (input === undefined || input === null) return Object.freeze([]);
  if (!Array.isArray(input)) fail('invalid_config', '口コミ案内のリンクは [{"label": "Googleマップ", "url": "https://..."}] の形で書いてください');
  if (input.length > 3) fail('invalid_config', '口コミ案内のリンクは3件までです');
  return Object.freeze(input.map((l, i) => {
    const no = `口コミ案内のリンク${i + 1}件目`;
    if (!isObj(l)) fail('invalid_config', `${no}は {"label": "...", "url": "https://..."} の形で書いてください`);
    for (const k of Object.keys(l)) if (!['label', 'url'].includes(k)) fail('invalid_config', `${no}の ${k} は使えません（label / url）`);
    const label = typeof l.label === 'string' ? l.label.normalize('NFKC').trim() : '';
    if (!label) fail('invalid_config', `${no}の名前（例：Googleマップ）を入れてください`);
    if ([...label].length > 20) fail('invalid_config', `${no}の名前は20文字までにしてください`);
    if (/[\u0000-\u001f\u007f<>]/.test(label)) fail('invalid_config', `${no}の名前に使えない文字が入っています`);
    const url = typeof l.url === 'string' ? l.url.trim() : '';
    if (!url) fail('invalid_config', `${no}のURLを入れてください`);
    if (url.length > 500) fail('invalid_config', `${no}のURLが長すぎます（500文字まで）`);
    if (!/^https:\/\//i.test(url)) fail('invalid_config', `${no}のURLは https:// から始まるものだけ登録できます`);
    // Plain ASCII URL only: no spaces, quotes, angle brackets or control characters (they could break the message).
    if (!/^[\x21-\x7e]+$/.test(url) || /["'<>\\`]/.test(url)) fail('invalid_config', `${no}のURLに使えない文字が入っています（スペースや全角文字は使えません）`);
    let parsed;
    try { parsed = new URL(url); } catch (_) { fail('invalid_config', `${no}のURLの形が正しくありません`); }
    if (parsed.protocol !== 'https:' || !parsed.hostname || !parsed.hostname.includes('.') || parsed.username || parsed.password) {
      fail('invalid_config', `${no}のURLの形が正しくありません`);
    }
    return Object.freeze({ label, url });
  }));
}

function normalizeReviewRequest(input) {
  const rrIn = input === undefined || input === null ? {} : input;
  if (!isObj(rrIn)) fail('invalid_config', 'notify.reviewRequest は {"links": [{"label": "Googleマップ", "url": "https://..."}]} の形で書いてください');
  for (const k of Object.keys(rrIn)) if (!REVIEW_KEYS.includes(k)) fail('invalid_config', `notify.reviewRequest.${k} は使えません（${REVIEW_KEYS.join(' / ')}）`);
  const links = normalizeReviewLinks(rrIn.links);
  // Minutes after the end of the visit (default 3 hours, at most 7 days).
  const delayMinutes = rrIn.delayMinutes ?? 180;
  if (!isInt(delayMinutes, 0) || delayMinutes > 10080) fail('invalid_config', 'notify.reviewRequest.delayMinutes は 0〜10080 の整数（分）');
  // Not sent at night: a send time inside quietHours moves to quietHours.end (default 21:00-09:00). null = any time.
  let quietHours = rrIn.quietHours === undefined ? { start: '21:00', end: '09:00' } : rrIn.quietHours;
  if (quietHours !== null) {
    if (!isObj(quietHours) || !T.isTime(quietHours.start) || !T.isTime(quietHours.end) || Object.keys(quietHours).some(k => !['start', 'end'].includes(k))) {
      fail('invalid_config', 'notify.reviewRequest.quietHours は {"start": "21:00", "end": "09:00"} の形か null で書いてください');
    }
    quietHours = Object.freeze({ start: quietHours.start, end: quietHours.end });
  }
  // The same customer gets the next one only after this many days (regulars are not asked every visit).
  const intervalDays = rrIn.intervalDays ?? 180;
  if (!isInt(intervalDays, 0) || intervalDays > 3650) fail('invalid_config', 'notify.reviewRequest.intervalDays は 0〜3650 の整数（日）');
  const message = rrIn.message === undefined || rrIn.message === null ? null : String(rrIn.message).trim();
  if (message !== null && (!message || [...message].length > 300)) fail('invalid_config', 'notify.reviewRequest.message は1〜300文字で書いてください');
  // "line_or_email" (default): the same route as other customer notices (LINE if linked, otherwise email).
  // "line": LINE only; customers without LINE (or who blocked the account) get nothing.
  const sendBy = rrIn.sendBy ?? 'line_or_email';
  if (!['line_or_email', 'line'].includes(sendBy)) fail('invalid_config', 'notify.reviewRequest.sendBy は "line_or_email" か "line"');
  return Object.freeze({ links, delayMinutes, quietHours, intervalDays, message, sendBy });
}

const COUPON_KEYS = ['id', 'name', 'description', 'menuIds', 'priceYen', 'discountYen', 'durationMinutes', 'validFrom', 'validUntil', 'weekdays', 'online', 'sortOrder'];
const ALLOWED_OVERRIDE_TOP = ['booking', 'notify', 'features', 'businessHoursSchedule', 'faq', 'menus', 'coupons'];
const ALLOWED_OVERRIDE_BOOKING = ['sameDay', 'customerCancelMinutesBefore', 'maxDaysAhead', 'approval', 'dailyLimits', 'cancelReasons'];
const ALLOWED_OVERRIDE_NOTIFY = ['owner', 'customer', 'reminder', 'reviewRequest'];
const ALLOWED_OVERRIDE_FEATURES = ['aiReception'];

// Validates and normalizes store overrides (settings/overrides.values) so only allowed editable keys are stored.
function normalizeOverrides(input, { slotMinutes = DEFAULT_BOOKING.slotMinutes } = {}) {
  if (input === undefined || input === null) return {};
  if (!isObj(input)) fail('invalid_config', '設定の上書き値はオブジェクトで指定してください');
  for (const k of Object.keys(input)) {
    if (!ALLOWED_OVERRIDE_TOP.includes(k)) fail('invalid_config', `この項目（${k}）は画面から変更できません`);
  }
  const out = {};
  if (input.booking !== undefined) {
    if (!isObj(input.booking)) fail('invalid_config', 'booking はオブジェクトで指定してください');
    for (const k of Object.keys(input.booking)) {
      if (!ALLOWED_OVERRIDE_BOOKING.includes(k)) fail('invalid_config', `この項目（booking.${k}）は画面から変更できません`);
    }
    const b = {};
    if (input.booking.sameDay !== undefined) {
      const sd = input.booking.sameDay;
      if (!isObj(sd)) fail('invalid_config', '当日予約の設定はオブジェクトで指定してください');
      for (const k of Object.keys(sd)) if (!['enabled', 'leadMinutes'].includes(k)) fail('invalid_config', `booking.sameDay.${k} は使えません`);
      const next = {};
      if (sd.enabled !== undefined) {
        if (typeof sd.enabled !== 'boolean') fail('invalid_config', '当日予約の受付（enabled）は true か false で指定してください');
        next.enabled = sd.enabled;
      }
      if (sd.leadMinutes !== undefined) {
        if (!isInt(sd.leadMinutes, 0)) fail('invalid_config', '当日予約の締切（leadMinutes）は0以上の整数（分）で指定してください');
        next.leadMinutes = sd.leadMinutes;
      }
      if (Object.keys(next).length) b.sameDay = next;
    }
    if (input.booking.customerCancelMinutesBefore !== undefined) {
      if (!isInt(input.booking.customerCancelMinutesBefore, 0) && input.booking.customerCancelMinutesBefore !== 'previous_day') fail('invalid_config', 'お客様のキャンセル期限は0以上の整数（分）か "previous_day"（前日まで）で指定してください');
      b.customerCancelMinutesBefore = input.booking.customerCancelMinutesBefore;
    }
    if (input.booking.maxDaysAhead !== undefined) {
      if (!isInt(input.booking.maxDaysAhead, 0) || input.booking.maxDaysAhead > 3650) fail('invalid_config', '予約できる先の上限は0〜3650日の整数で指定してください');
      b.maxDaysAhead = input.booking.maxDaysAhead;
    }
    if (input.booking.approval !== undefined) {
      const ap = input.booking.approval;
      if (!isObj(ap)) fail('invalid_config', '予約の承認制はオブジェクトで指定してください');
      for (const k of Object.keys(ap)) if (k !== 'enabled') fail('invalid_config', `booking.approval.${k} は画面から変更できません`);
      if (ap.enabled !== undefined) {
        if (typeof ap.enabled !== 'boolean') fail('invalid_config', '予約の承認制（enabled）は true か false で指定してください');
        b.approval = { enabled: ap.enabled };
      }
    }
    if (input.booking.dailyLimits !== undefined) {
      const dl = input.booking.dailyLimits;
      if (!isObj(dl)) fail('invalid_config', '1日の予約上限はオブジェクトで指定してください');
      for (const k of Object.keys(dl)) if (!['perPhone', 'perEmail', 'total'].includes(k)) fail('invalid_config', `booking.dailyLimits.${k} は使えません`);
      const next = {};
      for (const k of ['perPhone', 'perEmail', 'total']) {
        if (dl[k] !== undefined) {
          if (!isInt(dl[k], 0)) fail('invalid_config', `1日の予約上限（${k}）は0以上の整数にしてください（0は上限なし）`);
          next[k] = dl[k];
        }
      }
      if (Object.keys(next).length) b.dailyLimits = next;
    }
    if (input.booking.cancelReasons !== undefined) {
      b.cancelReasons = normalizeCancelReasons(input.booking.cancelReasons).map(r => ({
        id: r.id, label: r.label, customerMessage: r.customerMessage, notifyCustomer: r.notifyCustomer
      }));
    }
    if (Object.keys(b).length) out.booking = b;
  }
  if (input.notify !== undefined) {
    if (!isObj(input.notify)) fail('invalid_config', 'notify はオブジェクトで指定してください');
    for (const k of Object.keys(input.notify)) {
      if (!ALLOWED_OVERRIDE_NOTIFY.includes(k)) fail('invalid_config', `この項目（notify.${k}）は画面から変更できません`);
    }
    const n = {};
    if (input.notify.owner !== undefined) {
      if (!['email', 'line', 'none'].includes(input.notify.owner)) fail('invalid_config', '店主への通知（notify.owner）は email / line / none のどれかにしてください');
      n.owner = input.notify.owner;
    }
    if (input.notify.customer !== undefined) {
      const c = input.notify.customer;
      if (!isObj(c)) fail('invalid_config', 'お客様への通知はオブジェクトで指定してください');
      for (const k of Object.keys(c)) if (!['line', 'email'].includes(k)) fail('invalid_config', `notify.customer.${k} は使えません`);
      const next = {};
      if (c.line !== undefined) {
        if (typeof c.line !== 'boolean') fail('invalid_config', 'お客様へのLINE通知は true か false で指定してください');
        next.line = c.line;
      }
      if (c.email !== undefined) {
        if (typeof c.email !== 'boolean') fail('invalid_config', 'お客様へのメール通知は true か false で指定してください');
        next.email = c.email;
      }
      if (Object.keys(next).length) n.customer = next;
    }
    if (input.notify.reminder !== undefined) {
      const r = input.notify.reminder;
      if (!isObj(r)) fail('invalid_config', '前日リマインドの設定はオブジェクトで指定してください');
      for (const k of Object.keys(r)) if (!['enabled', 'time'].includes(k)) fail('invalid_config', `notify.reminder.${k} は画面から変更できません`);
      const next = {};
      if (r.enabled !== undefined) {
        if (typeof r.enabled !== 'boolean') fail('invalid_config', '前日リマインド（enabled）は true か false で指定してください');
        next.enabled = r.enabled;
      }
      if (r.time !== undefined) {
        if (!T.isTime(r.time)) fail('invalid_config', '前日リマインドの時刻は "00:00"〜"23:59" の "HH:MM" 形式で指定してください');
        next.time = r.time;
      }
      if (Object.keys(next).length) n.reminder = next;
    }
    if (input.notify.reviewRequest !== undefined) {
      const rr = input.notify.reviewRequest;
      if (!isObj(rr)) fail('invalid_config', '口コミ案内の設定はオブジェクトで指定してください');
      for (const k of Object.keys(rr)) if (k !== 'links') fail('invalid_config', `notify.reviewRequest.${k} は画面から変更できません`);
      if (rr.links !== undefined) n.reviewRequest = { links: normalizeReviewLinks(rr.links).map(l => ({ label: l.label, url: l.url })) };
    }
    if (Object.keys(n).length) out.notify = n;
  }
  if (input.features !== undefined) {
    if (!isObj(input.features)) fail('invalid_config', 'features はオブジェクトで指定してください');
    for (const k of Object.keys(input.features)) {
      if (!ALLOWED_OVERRIDE_FEATURES.includes(k)) fail('invalid_config', `この項目（features.${k}）は画面から変更できません`);
    }
    if (input.features.aiReception !== undefined) {
      if (typeof input.features.aiReception !== 'boolean') fail('invalid_config', 'AI受付（features.aiReception）は true か false で指定してください');
      out.features = { aiReception: input.features.aiReception };
    }
  }
  if (input.businessHoursSchedule !== undefined) {
    const sched = normalizeBusinessHoursSchedule(input.businessHoursSchedule);
    if (sched.length) out.businessHoursSchedule = sched;
  }
  if (input.faq !== undefined) {
    out.faq = normalizeFaq(input.faq).map(f => ({ id: f.id, question: f.question, answer: f.answer, keywords: [...f.keywords] }));
  }
  if (input.coupons !== undefined) {
    // Shape only here: menu references, prices and dates are checked by normalizeConfig on the merged config.
    if (!Array.isArray(input.coupons)) fail('invalid_config', 'coupons は配列で書いてください');
    if (input.coupons.length > 50) fail('invalid_config', 'クーポンは50件までです');
    out.coupons = input.coupons.map((c, i) => {
      if (!isObj(c)) fail('invalid_config', `coupons[${i}] はオブジェクトで書いてください`);
      for (const k of Object.keys(c)) if (!COUPON_KEYS.includes(k)) fail('invalid_config', `coupons[${i}].${k} は使えません`);
      const x = {};
      for (const k of COUPON_KEYS) {
        if (c[k] === undefined || c[k] === null) continue;
        x[k] = Array.isArray(c[k]) ? [...c[k]] : c[k];
      }
      return x;
    });
  }
  if (input.menus !== undefined) {
    out.menus = normalizeMenuList(input.menus, slotMinutes, { strict: true })
      .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1));
  }
  return out;
}

// Applies validated overrides onto raw config.json and runs the full normalizeConfig validation.
function applyConfigOverrides(rawConfig, overrideValues) {
  const slotMinutes = rawConfig?.booking?.slotMinutes ?? DEFAULT_BOOKING.slotMinutes;
  const ov = normalizeOverrides(overrideValues, { slotMinutes });
  if (!Object.keys(ov).length) return normalizeConfig(rawConfig);
  const effectiveMenus = ov.menus !== undefined
    ? mergeMenusWithConfig(rawConfig, ov.menus, slotMinutes)
    : undefined;
  const merged = {
    ...rawConfig,
    ...(ov.faq !== undefined ? { faq: ov.faq } : {}),
    ...(ov.coupons !== undefined ? { coupons: ov.coupons } : {}),
    ...(effectiveMenus !== undefined ? { menus: effectiveMenus } : {}),
    booking: {
      ...(rawConfig.booking || {}),
      ...(ov.booking ? {
        ...(ov.booking.customerCancelMinutesBefore !== undefined ? { customerCancelMinutesBefore: ov.booking.customerCancelMinutesBefore } : {}),
        ...(ov.booking.maxDaysAhead !== undefined ? { maxDaysAhead: ov.booking.maxDaysAhead } : {}),
        ...(ov.booking.sameDay ? { sameDay: { ...(rawConfig.booking?.sameDay || {}), ...ov.booking.sameDay } } : {}),
        ...(ov.booking.approval ? { approval: { ...(rawConfig.booking?.approval || {}), ...ov.booking.approval } } : {}),
        ...(ov.booking.dailyLimits ? { dailyLimits: { ...(rawConfig.booking?.dailyLimits || {}), ...ov.booking.dailyLimits } } : {}),
        ...(ov.booking.cancelReasons !== undefined ? { cancelReasons: ov.booking.cancelReasons } : {})
      } : {})
    },
    notify: {
      ...(rawConfig.notify || {}),
      ...(ov.notify ? {
        ...(ov.notify.owner !== undefined ? { owner: ov.notify.owner } : {}),
        ...(ov.notify.customer ? { customer: { ...(rawConfig.notify?.customer || {}), ...ov.notify.customer } } : {}),
        ...(ov.notify.reminder ? { reminder: { ...(rawConfig.notify?.reminder || {}), ...ov.notify.reminder } } : {}),
        ...(ov.notify.reviewRequest ? { reviewRequest: { ...(rawConfig.notify?.reviewRequest || {}), ...ov.notify.reviewRequest } } : {})
      } : {})
    },
    features: {
      ...(rawConfig.features || {}),
      ...(ov.features || {})
    },
    businessHours: {
      ...(rawConfig.businessHours || {}),
      ...(ov.businessHoursSchedule ? { schedule: ov.businessHoursSchedule } : {})
    }
  };
  return normalizeConfig(merged);
}

// Returns the effective { weekly, closedRules } for `date`, honoring businessHours.schedule (latest entry with from <= date).
function businessHoursForDate(config, date) {
  const schedule = config.businessHours.schedule || [];
  let active = null;
  for (const entry of schedule) {
    if (entry.from <= date) active = entry;
    else break;
  }
  return active || config.businessHours;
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
  const bh = businessHoursForDate(config, date);
  const wd = T.weekday(date);
  const base = bh.weekly[wd];
  if (!base) return { closed: true, open: null, close: null, reason: 'regular_holiday' };
  if (bh.closedRules.some(r => r.weekday === wd && r.weeksOfMonth.includes(T.weekOfMonth(date)))) {
    return { closed: true, open: null, close: null, reason: 'regular_holiday' };
  }
  return { closed: false, open: base.open, close: base.close, lastStart: base.lastStart || null, reason: null };
}

module.exports = { DEFAULT_REVIEW_MESSAGE,
  normalizeConfig, normalizeMenuList, mergeMenusWithConfig, assertMenusKeepReferencedIds, normalizeSpecialDays, normalizeBusinessHoursSchedule, normalizeFaq, normalizeCancelReasons, normalizeOverrides,
  applyConfigOverrides, businessHoursForDate, dayHours, DEFAULT_BOOKING, DEFAULT_CANCEL_REASONS, REQUIRED_CANCEL_REASON_IDS
};
