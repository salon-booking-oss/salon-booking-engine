/* Static demo runtime (GitHub Pages). Runs the real booking engine (src/) in the browser with an in-memory
   store and made-up bookings, answers /api/* and /api/admin/* in memory without making any external requests,
   and never persists changes across reloads. Built into demo-engine.js by scripts/build-demo.cjs. */
(function () {
  'use strict';
  const require = window.__demoRequire;
  const { createBookingService, createMemoryStore, BookingError, time: T } = require('src/index.cjs');
  const { customerAvailability } = require('examples/line-booking/public-api.cjs');
  const config = window.__DEMO_CONFIG;
  const store = createMemoryStore();
  const svc = createBookingService({ config, store });
  const STORE = { kind: 'store', staffId: 'demo' };
  const STAFF = { kind: 'store', staffId: 'admin' };
  const CUSTOMER = { kind: 'customer' };

  const STATUS = {
    forbidden: 403,
    karte_disabled: 404,
    customer_not_found: 404,
    reservation_not_found: 404,
    request_id_reused: 409,
    payload_too_large: 413,
    transaction_contention: 503
  };
  const DEMO_BACKUP_INFO = { lastDownloadedAt: null };
  const DEMO_AI_AVAILABILITY = {
    available: false,
    missing: ['ANTHROPIC_API_KEY', 'LINE_CHANNEL_SECRET', 'LINE_CHANNEL_ACCESS_TOKEN'],
    reason: 'デモではAI受付は利用できません（APIキー未設定のためONにできません）。'
  };
  const DEMO_CHANNEL_STATUS = {
    customerEmailReady: false,
    customerLineReady: false,
    ownerEmailReady: false,
    ownerLineReady: false
  };
  const DEMO_DISABLED = {
    ok: false,
    code: 'demo_disabled',
    message: 'デモなのでこの操作はできません。'
  };
  const demoSessionStartedAt = new Date().toISOString();
  const demoSessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  // Made-up customers (clearly fake surnames, 000-prefixed phone numbers, example.com or empty email).
  const FAKE_CUSTOMERS = [
    {
      name: '架空 太郎', phone: '00000000001', email: 'kaku-taro@example.com',
      profileNote: 'トップは少し長め、サイドはすっきりめ。', firstVisitBefore: '2024-04'
    },
    {
      name: '架空 花子', phone: '00000000002', email: 'kaku-hanako@example.com',
      profileNote: 'シャンプーは熱めが好み。カラーは暗めのブラウン系。', firstVisitBefore: '2023-11'
    },
    {
      name: '試験 一郎', phone: '00000000003',
      profileNote: 'もみあげは自然に残す。会話は控えめが好み。'
    },
    {
      name: '試験 美咲', phone: '00000000004', email: 'shiken-misaki@example.com'
    },
    {
      name: '見本 さくら', phone: '00000000005',
      profileNote: '頭皮が敏感なのでカラー剤は保護クリームを使用。', sameDayReminder: true
    },
    {
      name: '見本 健太', phone: '00000000006', email: 'mihon-kenta@example.com'
    },
    {
      name: '架空 ゆうき', phone: '00000000007'
    },
    {
      name: '試験 あおい', phone: '00000000008'
    }
  ];
  const SAMPLE_VISITS = [
    { treatment: '前回より1cm短め。襟足すっきり希望', recipe: '', memo: '次回は2か月後くらいの目安' },
    { treatment: '全体カット＋量感調整。前髪は眉下くらい', recipe: 'アッシュブラウン 7トーン 1:1', memo: '乾かすときは後ろから前に' },
    { treatment: 'サイドをすっきり整えてトップに軽さを出す', recipe: '', memo: 'シェービングも一緒に実施' },
    { treatment: '毛先2cmカット、まとまりやすいボブに', recipe: 'ナチュラルブラウン 6トーン', memo: '次回はトリートメントも検討中' },
    { treatment: '耳周りと襟足を短めにカット', recipe: '', memo: 'すっきりした仕上がりをご希望' }
  ];

  // Deterministic seeding shared by booking.html and admin.html: same dates give the exact same bookings.
  const seedOf = s => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };
  const STARTS = ['10:30', '11:00', '12:00', '13:00', '13:30', '14:30', '15:00', '16:00', '17:00'];
  const BOOKING_PRESETS = [
    { menuIds: ['cut'] },
    { menuIds: ['cut_shave'] },
    { menuIds: ['kids_cut'] },
    { menuIds: ['cut'] },
    { menuIds: ['color'], variants: { color: 'medium' } },
    { menuIds: ['cut', 'head_spa'] }
  ];
  const customerPayload = fc => ({ name: fc.name, phone: fc.phone, ...(fc.email ? { email: fc.email } : {}) });

  const ready = (async () => {
    const today = T.clockIn(config.salon.timeZone, new Date()).date;
    for (let offset = -14; offset < 63; offset++) {
      const date = T.addDays(today, offset);
      let h = seedOf(date);
      const count = 1 + (h % 4);
      for (let k = 0; k < count; k++) {
        h = Math.imul(h ^ (h >>> 13), 2654435761) >>> 0;
        const time = STARTS[h % STARTS.length];
        const preset = BOOKING_PRESETS[(h >>> 8) % BOOKING_PRESETS.length];
        const fc = FAKE_CUSTOMERS[(h >>> 16) % FAKE_CUSTOMERS.length];
        const payload = {
          requestId: `seed-${date}-${k}`,
          menuIds: preset.menuIds,
          ...(preset.variants ? { variants: preset.variants } : {}),
          date,
          time,
          customer: customerPayload(fc)
        };
        try {
          let out = await svc.create(payload, STORE);
          if (!out.ok && out.code === 'needs_store_confirmation' &&
              Array.isArray(out.evaluation?.warnings) && out.evaluation.warnings.length > 0 &&
              out.evaluation.warnings.every(w => w.code === 'past_start')) {
            await svc.create({ ...payload, force: true }, STORE);
          }
        } catch (_) { /* closed day or overlap: skip */ }
      }
    }

    // One pending customer reservation (created naturally via approval.enabled) so the pending bar is visible.
    let pendingDate = null;
    let approvalOnRev = null;
    try {
      const curSettings = await svc.getSettings(STORE);
      const on = await svc.updateSettings({
        patch: { booking: { approval: { enabled: true } } },
        expectedRevision: curSettings.revision
      }, STORE);
      if (on && on.ok) {
        approvalOnRev = on.revision;
        const days = await svc.availability({ menuIds: ['cut'], startDate: T.addDays(today, 1), days: 14 }, CUSTOMER);
        for (const [d, info] of Object.entries(days)) {
          const times = info.scheduling?.availableStartTimes || [];
          if (!times.length) continue;
          const time = times[Math.min(1, times.length - 1)];
          const out = await svc.create({
            requestId: 'seed-pending-1',
            menuIds: ['cut'],
            date: d,
            time,
            customer: customerPayload(FAKE_CUSTOMERS[1]),
            note: '前髪を少し短めにお願いしたいです'
          }, CUSTOMER);
          if (out.ok) { pendingDate = d; break; }
        }
      }
    } catch (_) { /* ignore */ } finally {
      if (approvalOnRev !== null) {
        await svc.updateSettings({
          resetKeys: ['booking.approval.enabled'],
          expectedRevision: approvalOnRev
        }, STORE).catch(() => {});
      }
    }

    // One personal block on an open upcoming day.
    try {
      const days = await svc.availability({ menuIds: ['cut'], startDate: T.addDays(today, 1), days: 14 }, CUSTOMER);
      const entries = Object.entries(days).filter(([, info]) => (info.scheduling?.availableStartTimes || []).length > 0);
      const picked = entries.find(([d]) => d !== pendingDate) || entries[0];
      if (picked) {
        const [d, info] = picked;
        const time = info.scheduling.availableStartTimes[0];
        const endTime = T.toTime(T.toMinutes(time) + 60);
        await svc.create({
          requestId: 'seed-block-1',
          kind: 'block',
          date: d,
          time,
          endTime,
          title: '材料の買い出し'
        }, STORE);
      }
    } catch (_) { /* ignore */ }

    // Seed profile notes and past visit records when karte is enabled (admin demo).
    if (svc.config.features.karte) {
      const fakeByPhone = new Map(FAKE_CUSTOMERS.map(fc => [fc.phone, fc]));
      const list = await svc.searchCustomers({ query: '', limit: 50 }, STORE);
      let visitIdx = 0;
      for (const summary of list) {
        try {
          const detail = await svc.getCustomer(summary.id, STORE);
          if (!detail) continue;
          let rev = detail.revision;
          const fc = fakeByPhone.get(detail.phone);
          if (fc && (fc.profileNote || fc.firstVisitBefore || fc.sameDayReminder)) {
            const out = await svc.setCustomerProfileNote({
              customerId: detail.id,
              ...(fc.profileNote ? { profileNote: fc.profileNote } : {}),
              ...(fc.firstVisitBefore ? { firstVisitBefore: fc.firstVisitBefore } : {}),
              ...(fc.sameDayReminder ? { sameDayReminder: fc.sameDayReminder } : {}),
              expectedRevision: rev
            }, STORE);
            if (out.ok) rev = out.revision;
          }
          const pastConfirmed = (detail.past || []).filter(r => r.status === 'confirmed').slice(0, 2);
          for (const r of pastConfirmed) {
            const sample = SAMPLE_VISITS[visitIdx++ % SAMPLE_VISITS.length];
            const out = await svc.setCustomerVisitRecord({
              customerId: detail.id,
              reservationId: r.id,
              treatment: sample.treatment,
              recipe: sample.recipe,
              memo: sample.memo,
              expectedRevision: rev
            }, STORE);
            if (out.ok) rev = out.revision;
          }
        } catch (_) { /* ignore individual karte seed errors */ }
      }
    }
  })();

  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  async function handleAdmin(method, p, q, readBody) {
    let m;
    if (method === 'GET' && p === '/api/admin/login-mode') {
      return json(200, { passwordEnabled: false });
    }
    if (method === 'POST' && p === '/api/admin/login') {
      return json(200, { ok: true });
    }
    if (method === 'POST' && p === '/api/admin/logout') {
      return json(403, DEMO_DISABLED);
    }
    if (method === 'GET' && p === '/api/admin/sessions') {
      return json(200, [{
        id: 'demo-session',
        label: 'この端末（デモ）',
        createdAt: demoSessionStartedAt,
        lastUsedAt: new Date().toISOString(),
        expiresAt: demoSessionExpiresAt,
        current: true
      }]);
    }
    if (method === 'POST' && /^\/api\/admin\/sessions\/([\w-]+)\/revoke$/.test(p)) {
      return json(200, { ok: true });
    }
    if (method === 'GET' && p === '/api/admin/features') {
      const effConfig = await svc.getEffectiveConfig();
      return json(200, { ...effConfig.features, karte: true, aiReceptionRunning: false });
    }
    if (method === 'GET' && p === '/api/admin/settings') {
      const data = await svc.getSettings(STAFF);
      return json(200, {
        ...data,
        backupInfo: DEMO_BACKUP_INFO,
        aiAvailability: DEMO_AI_AVAILABILITY,
        channelStatus: DEMO_CHANNEL_STATUS
      });
    }
    if (method === 'GET' && p === '/api/admin/backup') {
      return json(403, DEMO_DISABLED);
    }
    if (method === 'POST' && p === '/api/admin/settings/preview-business-hours') {
      return json(200, await svc.previewBusinessHoursChange(readBody(), STAFF));
    }
    if (method === 'POST' && p === '/api/admin/settings') {
      const out = await svc.updateSettings({ ...readBody(), aiAvailability: DEMO_AI_AVAILABILITY }, STAFF);
      return json(out.ok ? 200 : 409, out.ok ? {
        ...out,
        settings: {
          ...out.settings,
          backupInfo: DEMO_BACKUP_INFO,
          aiAvailability: DEMO_AI_AVAILABILITY,
          channelStatus: DEMO_CHANNEL_STATUS
        }
      } : out);
    }
    if (method === 'GET' && p === '/api/admin/customers/delete/search') {
      const limitParam = q.get('limit');
      return json(200, await svc.searchReservationsForDeletion({
        query: q.get('q') || '',
        ...(limitParam !== null ? { limit: Number(limitParam) } : {})
      }, STAFF));
    }
    if (method === 'POST' && p === '/api/admin/customers/delete/preview') {
      const out = await svc.previewCustomerDeletion(readBody(), STAFF);
      return json(out.ok ? 200 : 409, out);
    }
    if (method === 'POST' && p === '/api/admin/customers/delete') {
      const out = await svc.deleteCustomerData(readBody(), STAFF);
      return json(out.ok ? 200 : 409, out);
    }
    if (method === 'GET' && p === '/api/admin/customers') {
      const limitParam = q.get('limit');
      const offsetParam = q.get('offset');
      return json(200, await svc.searchCustomers({
        query: q.get('q') || '',
        ...(limitParam !== null ? { limit: Number(limitParam) } : {}),
        ...(offsetParam !== null ? { offset: Number(offsetParam) } : {})
      }, STAFF));
    }
    if (method === 'POST' && p === '/api/admin/customers') {
      const out = await svc.createCustomer(readBody(), STAFF);
      return json(out.ok ? 200 : 409, out);
    }
    if (method === 'GET' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)$/))) {
      const c = await svc.getCustomer(m[1], STAFF);
      return c ? json(200, c) : json(404, { code: 'customer_not_found' });
    }
    if (method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/notes$/))) {
      return json(200, await svc.addCustomerNote({ ...readBody(), customerId: m[1] }, STAFF));
    }
    if (method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/profile$/))) {
      const out = await svc.setCustomerProfileNote({ ...readBody(), customerId: m[1] }, STAFF);
      return json(out.ok ? 200 : 409, out);
    }
    if (method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/visits\/([\w-]+)$/))) {
      const out = await svc.setCustomerVisitRecord({ ...readBody(), customerId: m[1], reservationId: m[2] }, STAFF);
      return json(out.ok ? 200 : 409, out);
    }
    if (method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/dismiss-suggestion$/))) {
      const out = await svc.dismissMergeSuggestion({ ...readBody(), customerId: m[1] }, STAFF);
      return json(out.ok ? 200 : 409, out);
    }
    if (method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/merge$/))) {
      const out = await svc.mergeCustomers({ ...readBody(), targetId: m[1] }, STAFF);
      return json(out.ok ? 200 : 409, out);
    }
    if (method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/delete$/))) {
      const out = await svc.deleteCustomer({ ...readBody(), customerId: m[1] }, STAFF);
      return json(out.ok ? 200 : 409, out);
    }
    if (method === 'GET' && p === '/api/admin/business-days') {
      const [days, effConfig, effEval] = await Promise.all([
        svc.listBusinessDays({ from: q.get('from'), to: q.get('to') }, STAFF),
        svc.getEffectiveConfig(),
        svc.getEffectiveEvaluator()
      ]);
      return json(200, {
        days,
        admin: svc.config.admin,
        slotMinutes: svc.config.booking.slotMinutes,
        timeZone: svc.config.salon.timeZone,
        salonName: svc.config.salon.name,
        menus: effEval.listMenus({ includeOffline: true }),
        allMenus: effEval.listMenus({ includeOffline: true, includeHidden: true }),
        coupons: effEval.listCoupons({ includeOffline: true }),
        questions: effEval.listQuestions(),
        cancelReasons: effConfig.booking.cancelReasons || [],
        reviewRequestOn: effConfig.notify.reviewRequest.links.length > 0
      });
    }
    if (method === 'GET' && p === '/api/admin/reservations') {
      return json(200, await svc.listReservations({
        from: q.get('from'),
        to: q.get('to'),
        includeInactive: q.get('includeInactive') === '1'
      }, STAFF));
    }
    if (method === 'POST' && (m = p.match(/^\/api\/admin\/reservations\/([\w-]+)\/(approve|reject|cancel|reschedule)$/))) {
      const out = await svc[m[2]]({ ...readBody(), reservationId: m[1] }, STAFF);
      return json(out.ok ? 200 : 409, out);
    }
    if (method === 'POST' && p === '/api/admin/reservations') {
      const out = await svc.create(readBody(), STAFF);
      return json(out.ok ? 200 : 409, out);
    }
    if (method === 'POST' && p === '/api/admin/special-days') {
      return json(200, await svc.setSpecialDay(readBody(), STAFF));
    }
    if (method === 'GET' && p === '/api/admin/notifications') {
      return json(200, []);
    }
    if (method === 'POST' && /^\/api\/admin\/notifications\/([\w-]+)\/(resend|dismiss)$/.test(p)) {
      return json(200, { ok: true });
    }
    if (method === 'POST' && p === '/api/admin/auto-confirm') {
      return json(200, { ok: true, confirmed: [] });
    }
    if (method === 'POST' && p === '/api/admin/run-scheduled') {
      return json(200, {
        ok: true,
        confirmed: [], reminded: [], failed: [], reviewed: [], reviewFailed: [],
        karteDeleted: 0, notificationsRetried: 0, notificationsUnresolved: 0,
        errors: [], errorCount: 0,
        errorsByStep: { autoConfirm: 0, reminder: 0, reviewRequest: 0, retry: 0 }
      });
    }
    return json(404, { code: 'not_found' });
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, opts = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    const p = url.pathname.replace(/^.*(\/api\/)/, '$1');
    if (!p.startsWith('/api/')) return realFetch(input, opts);
    await ready;
    const method = String((opts && opts.method) || (typeof input === 'object' && input && input.method) || 'GET').toUpperCase();
    const readBody = () => {
      const raw = opts && opts.body;
      if (raw === undefined || raw === null || raw === '') return {};
      if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch (_) { throw new BookingError('invalid_json'); }
      }
      return raw;
    };
    try {
      if (p.startsWith('/api/admin/')) {
        return await handleAdmin(method, p, url.searchParams, readBody);
      }
      if (method === 'GET' && p === '/api/menus') {
        const effEval = await svc.getEffectiveEvaluator();
        return json(200, { salon: config.salon.name, menus: effEval.listMenus(), coupons: effEval.listCoupons(), questions: effEval.listQuestions() });
      }
      if (method === 'GET' && p === '/api/availability') {
        const q = url.searchParams;
        const menuIds = (q.get('menuIds') || '').split(',').filter(Boolean);
        const variants = Object.fromEntries((q.get('variants') || '').split(',').filter(Boolean).map(kv => kv.split(':')));
        const couponId = q.get('couponId') || null;
        const answers = Object.fromEntries((q.get('answers') || '').split(',').filter(Boolean).map(kv => kv.split(':')));
        const days = await svc.availability({ menuIds, variants, couponId, answers, startDate: q.get('startDate'), days: Number(q.get('days') || 7) }, CUSTOMER);
        return json(200, customerAvailability(days));
      }
      return json(404, { code: 'not_found' }); // お客様側からの予約保存はデモでは行わない
    } catch (err) {
      if (err instanceof BookingError || err.code === 'forbidden') {
        return json(STATUS[err.code] || 400, {
          ok: false,
          code: err.code,
          ...(typeof err.details === 'string' ? { message: err.details } : {})
        });
      }
      return json(400, { ok: false, code: err.code || 'error' });
    }
  };

  // Capture-phase intercepts for demo-only actions:
  // - Booking page 「予約を確定する」: stop before saving and show the demo notice.
  // - Admin page 「ログアウト」: never drop to the login screen; explain it's disabled in the demo.
  document.addEventListener('click', ev => {
    if (!ev.target || !ev.target.closest) return;
    if (ev.target.closest('#submitBtn')) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      const $ = id => document.getElementById(id);
      $('bookingForm').hidden = true;
      const panel = $('demoDone');
      $('demoDetails').innerHTML = $('reviewDetails').innerHTML;
      panel.hidden = false;
      window.scrollTo(0, 0); $('demoDoneHeading').focus({ preventScroll: true });
      return;
    }
    if (ev.target.closest('#logoutBtn')) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      const msg = document.getElementById('accountMsg');
      if (msg) msg.textContent = DEMO_DISABLED.message;
      return;
    }
  }, true);
})();
