/* Static demo runtime (GitHub Pages). Runs the real booking engine (src/) in the browser with an in-memory
   store and made-up bookings, answers /api/* and /api/admin/* in memory without making any external requests,
   and never persists changes across reloads. Built into demo-engine.js by scripts/build-demo.cjs. */
(function () {
  'use strict';
  const require = window.__demoRequire;
  const { createBookingService, createMemoryStore, BookingError, dayHours, time: T } = require('src/index.cjs');
  const { customerAvailability } = require('examples/line-booking/public-api.cjs');
  const config = window.__DEMO_CONFIG;
  const store = createMemoryStore();
  let clockOverride = null;
  const svc = createBookingService({ config, store, now: () => clockOverride || new Date() });
  const STORE = { kind: 'store', staffId: 'demo' };
  const STAFF = { kind: 'store', staffId: 'admin' };
  const CUSTOMER = { kind: 'customer' };
  let demoLineSentFor = null;
  const setDemoLineSentVisible = visible => {
    const note = typeof document !== 'undefined' && document && typeof document.getElementById === 'function'
      ? document.getElementById('demoLineSent')
      : null;
    if (note) note.hidden = !visible;
  };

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
  // A few customers carry clearly fictional lineUserId values so LINE messaging can be tried in the demo.
  const FAKE_CUSTOMERS = [
    {
      name: '架空 太郎', phone: '00000000001', email: 'kaku-taro@example.com', lineUserId: 'Udemo0001',
      cycle: 28, profileNote: 'トップは少し長め、サイドはすっきりめ。', firstVisitBefore: '2024-04',
      pastLineMessages: [
        { daysAgo: 48, text: '先日はご来店ありがとうございました。スタイリングの調子はいかがでしょうか？次回は1〜2か月後あたりがおすすめです。' },
        { daysAgo: 16, text: '先日はありがとうございました。次回は来月あたりがおすすめです。' }
      ]
    },
    {
      name: '架空 花子', phone: '00000000002', email: 'kaku-hanako@example.com', lineUserId: 'Udemo0002',
      cycle: 35, profileNote: 'シャンプーは熱めが好み。カラーは暗めのブラウン系。', firstVisitBefore: '2023-11'
    },
    {
      name: '試験 一郎', phone: '00000000003', lineUserId: 'Udemo0003',
      cycle: 25, profileNote: 'もみあげは自然に残す。会話は控えめが好み。'
    },
    {
      name: '試験 美咲', phone: '00000000004', email: 'shiken-misaki@example.com',
      cycle: 42, profileNote: '毛先が乾燥しやすいので保湿系トリートメントを案内。'
    },
    {
      name: '見本 さくら', phone: '00000000005', lineUserId: 'Udemo0004',
      cycle: 30, profileNote: '頭皮が敏感なのでカラー剤は保護クリームを使用。', sameDayReminder: true
    },
    {
      name: '見本 健太', phone: '00000000006', email: 'mihon-kenta@example.com',
      cycle: 26, profileNote: '前髪は上げやすい長さに調整。'
    },
    { name: '架空 ゆうき', phone: '00000000007', cycle: 24 },
    { name: '試験 あおい', phone: '00000000008', cycle: 29, email: 'shiken-aoi@example.com' },
    { name: '見本 陽菜', phone: '00000000009', cycle: 27, profileNote: 'ボブのラインは重ためが好み。' },
    { name: '架空 蓮', phone: '00000000010', cycle: 25 },
    { name: '試験 結衣', phone: '00000000011', cycle: 38, email: 'shiken-yui@example.com' },
    { name: '見本 湊', phone: '00000000012', cycle: 24 },
    { name: '架空 葵', phone: '00000000013', cycle: 33 },
    { name: '試験 大翔', phone: '00000000014', cycle: 26 },
    { name: '見本 芽依', phone: '00000000015', cycle: 45, email: 'mihon-mei@example.com' },
    { name: '架空 陽向', phone: '00000000016', cycle: 28 },
    { name: '試験 凜', phone: '00000000017', cycle: 36 },
    { name: '見本 悠真', phone: '00000000018', cycle: 25 },
    { name: '架空 紬', phone: '00000000019', cycle: 49, email: 'kaku-tsumugi@example.com' },
    { name: '試験 樹', phone: '00000000020', cycle: 27 },
    { name: '見本 詩', phone: '00000000021', cycle: 31 },
    { name: '架空 蒼', phone: '00000000022', cycle: 24 },
    { name: '試験 杏', phone: '00000000023', cycle: 40 },
    { name: '見本 朝陽', phone: '00000000024', cycle: 26 },
    { name: '架空 莉子', phone: '00000000025', cycle: 34, email: 'kaku-riko@example.com' },
    { name: '試験 律', phone: '00000000026', cycle: 28 },
    { name: '見本 琴音', phone: '00000000027', cycle: 52 },
    { name: '架空 碧', phone: '00000000028', cycle: 25 },
    { name: '試験 楓', phone: '00000000029', cycle: 37 },
    { name: '見本 暖', phone: '00000000030', cycle: 29 },
    { name: '架空 咲良', phone: '00000000031', cycle: 44 },
    { name: '試験 新', phone: '00000000032', cycle: 24 },
    { name: '見本 結菜', phone: '00000000033', cycle: 30, email: 'mihon-yuna@example.com' },
    { name: '架空 颯太', phone: '00000000034', cycle: 27 },
    { name: '試験 花音', phone: '00000000035', cycle: 47 },
    { name: '見本 陸', phone: '00000000036', cycle: 26 },
    { name: '架空 心春', phone: '00000000037', cycle: 39 },
    { name: '試験 悠斗', phone: '00000000038', cycle: 25 },
    { name: '見本 陽葵', phone: '00000000039', cycle: 32 },
    { name: '架空 翔太', phone: '00000000040', cycle: 28 },
    { name: '試験 彩葉', phone: '00000000041', cycle: 46 },
    { name: '見本 健司', phone: '00000000042', cycle: 27 },
    { name: '架空 七海', phone: '00000000043', cycle: 25 },
    { name: '試験 陽太', phone: '00000000044', cycle: 29 },
    { name: '見本 美月', phone: '00000000045', cycle: 26 },
    { name: '架空 大地', phone: '00000000046', cycle: 31 }
  ];
  const SAMPLE_VISITS = [
    { treatment: '前回より1cm短め。襟足すっきり希望', recipe: '', memo: '次回は2か月後くらいの目安' },
    { treatment: '全体カット＋量感調整。前髪は眉下くらい', recipe: 'アッシュブラウン 7トーン 1:1', memo: '乾かすときは後ろから前に' },
    { treatment: 'サイドをすっきり整えてトップに軽さを出す', recipe: '', memo: 'シェービングも一緒に実施' },
    { treatment: '毛先2cmカット、まとまりやすいボブに', recipe: 'ナチュラルブラウン 6トーン', memo: '次回はトリートメントも検討中' },
    { treatment: '耳周りと襟足を短めにカット', recipe: '', memo: 'すっきりした仕上がりをご希望' },
    { treatment: '根元リタッチと全体バランス調整', recipe: 'ベージュブラウン 8トーン 1:1', memo: '退色しにくいよう低温でドライ' },
    { treatment: 'トップに動きが出るよう軽くレイヤー追加', recipe: '', memo: 'ワックス少なめで整えやすく仕上げ' }
  ];

  // Deterministic epoch-anchored seeding shared by booking.html and admin.html:
  // same calendar dates always produce the exact same bookings, each customer visits every 3.5-7.5 weeks
  // (never twice on the same day or same week, at most 2 upcoming bookings), and weekly grids stay ~half full.
  const seedOf = s => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };
  const BOOKING_PRESETS = [
    { menuIds: ['cut'], duration: 60 },
    { menuIds: ['cut_shave'], duration: 90 },
    { menuIds: ['color'], variants: { color: 'medium' }, duration: 100 },
    { menuIds: ['cut', 'color'], variants: { color: 'short' }, duration: 130 },
    { menuIds: ['cut', 'head_spa'], duration: 90 },
    { menuIds: ['perm'], duration: 120 },
    { menuIds: ['kids_cut'], duration: 40 }
  ];
  const customerPayload = fc => ({
    name: fc.name,
    phone: fc.phone,
    ...(fc.email ? { email: fc.email } : {}),
    ...(fc.lineUserId ? { lineUserId: fc.lineUserId } : {})
  });
  const EPOCH_MS = Date.UTC(2025, 0, 1);
  const DAY_MS = 86400000;
  const toDayIdx = iso => {
    const [y, m, d] = iso.split('-').map(Number);
    return Math.floor((Date.UTC(y, m - 1, d) - EPOCH_MS) / DAY_MS);
  };
  const fromDayIdx = idx => new Date(EPOCH_MS + idx * DAY_MS).toISOString().slice(0, 10);

  const ready = (async () => {
    const nowClock = T.clockIn(config.salon.timeZone, new Date());
    const today = nowClock.date;
    const todayIdx = toDayIdx(today);
    const startIdx = svc.config.features.karte ? todayIdx - 180 : todayIdx;
    const endIdx = todayIdx + 41;

    const hoursCache = new Map();
    const hoursFor = idx => {
      if (!hoursCache.has(idx)) {
        const h = dayHours(svc.config, fromDayIdx(idx));
        hoursCache.set(idx, h && !h.closed && h.open && h.close ? h : null);
      }
      return hoursCache.get(idx);
    };
    const snapOpen = rawIdx => {
      for (let s = 0; s < 7; s++) {
        if (hoursFor(rawIdx + s)) return rawIdx + s;
      }
      return rawIdx;
    };

    // Map each open day index in [startIdx, endIdx] to the customers scheduled on that date.
    const byDay = new Map();
    const phases = FAKE_CUSTOMERS.map((fc, i) => Math.floor(((i * 0.61803398875) % 1) * fc.cycle));
    for (let i = 0; i < FAKE_CUSTOMERS.length; i++) {
      const cycle = FAKE_CUSTOMERS[i].cycle;
      const phase = phases[i];
      const kStart = Math.floor((startIdx - 6 - phase) / cycle);
      const kEnd = Math.ceil((endIdx - phase) / cycle);
      for (let k = kStart; k <= kEnd; k++) {
        const dIdx = snapOpen(k * cycle + phase);
        if (dIdx < startIdx || dIdx > endIdx) continue;
        let arr = byDay.get(dIdx);
        if (!arr) { arr = []; byDay.set(dIdx, arr); }
        if (!arr.includes(i)) arr.push(i);
      }
    }

    const upcomingByCustomer = new Map();
    const sortedDayIdxs = [...byDay.keys()].sort((a, b) => a - b);
    for (const dIdx of sortedDayIdxs) {
      const hours = hoursFor(dIdx);
      if (!hours) continue;
      const date = fromDayIdx(dIdx);
      const openMin = T.toMinutes(hours.open);
      const closeMin = T.toMinutes(hours.close);
      const slotStarts = [];
      for (let m = openMin; m <= closeMin - 40; m += 30) slotStarts.push(m);
      if (!slotStarts.length) continue;

      const custIdxs = byDay.get(dIdx).slice().sort((a, b) => seedOf(`${date}:o:${a}`) - seedOf(`${date}:o:${b}`));
      const occupied = [];
      for (const ci of custIdxs) {
        const fc = FAKE_CUSTOMERS[ci];
        const h = seedOf(`${date}:b:${ci}`);
        const preset = BOOKING_PRESETS[h % BOOKING_PRESETS.length];
        const startPos = (h >>> 8) % slotStarts.length;
        let chosen = null;
        for (let step = 0; step < slotStarts.length; step++) {
          const s = slotStarts[(startPos + step) % slotStarts.length];
          const e = s + preset.duration;
          if (e > closeMin) continue;
          if (occupied.some(([os, oe]) => s < oe && e > os)) continue;
          chosen = s;
          occupied.push([s, e]);
          break;
        }
        if (chosen === null) continue;
        const time = T.toTime(chosen);
        const isPastOrNow = dIdx < todayIdx || (dIdx === todayIdx && time <= nowClock.time);
        const payload = {
          requestId: `seed-${date}-${fc.phone}`,
          menuIds: preset.menuIds,
          ...(preset.variants ? { variants: preset.variants } : {}),
          date,
          time,
          ...(isPastOrNow ? { force: true } : {}),
          customer: customerPayload(fc)
        };
        try {
          const out = await svc.create(payload, STORE);
          if (out.ok && dIdx >= todayIdx) {
            let list = upcomingByCustomer.get(ci);
            if (!list) { list = []; upcomingByCustomer.set(ci, list); }
            list.push(dIdx);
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
        const pickPendingCust = (pIdx, minGap) => {
          for (let i = 1; i < FAKE_CUSTOMERS.length; i++) {
            const ups = upcomingByCustomer.get(i) || [];
            if (ups.length > 1) continue;
            const cyc = FAKE_CUSTOMERS[i].cycle;
            const ph = phases[i];
            const k0 = Math.round((pIdx - ph) / cyc);
            let okGap = true;
            for (let dk = -1; dk <= 1; dk++) {
              if (Math.abs(snapOpen((k0 + dk) * cyc + ph) - pIdx) < minGap) { okGap = false; break; }
            }
            if (okGap) return FAKE_CUSTOMERS[i];
          }
          return null;
        };
        for (const minGap of [21, 14, 7]) {
          for (const [d, info] of Object.entries(days)) {
            const times = info.scheduling?.availableStartTimes || [];
            if (!times.length) continue;
            const pendingCust = pickPendingCust(toDayIdx(d), minGap);
            if (!pendingCust) continue;
            const time = times[Math.min(1, times.length - 1)];
            const out = await svc.create({
              requestId: 'seed-pending-1',
              menuIds: ['cut'],
              date: d,
              time,
              customer: customerPayload(pendingCust),
              note: '前髪を少し短めにお願いしたいです'
            }, CUSTOMER);
            if (out.ok) { pendingDate = d; break; }
          }
          if (pendingDate) break;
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

    // Seed profile notes, past visit records (scattered over 6 months), and sample past LINE messages (admin demo).
    if (svc.config.features.karte) {
      const fakeIdxByPhone = new Map(FAKE_CUSTOMERS.map((fc, i) => [fc.phone, i]));
      const list = await svc.searchCustomers({ query: '', limit: 100 }, STORE);
      // Process indices >= 6 first (with slightly earlier timestamp) and 0..5 last so LINE-linked & non-LINE
      // featured customers always appear at the top of the first 20 items in 「一覧で見る」.
      const ordered = list.slice().sort((a, b) => {
        const ia = fakeIdxByPhone.has(a.phone) ? fakeIdxByPhone.get(a.phone) : 999;
        const ib = fakeIdxByPhone.has(b.phone) ? fakeIdxByPhone.get(b.phone) : 999;
        return ib - ia;
      });
      const baseNowMs = Date.now();
      let visitIdx = 0;
      try {
        for (const summary of ordered) {
          try {
            const detail = await svc.getCustomer(summary.id, STORE);
            if (!detail) continue;
            let rev = detail.revision;
            const fi = fakeIdxByPhone.get(detail.phone);
            const fc = fi !== undefined ? FAKE_CUSTOMERS[fi] : null;
            clockOverride = fi !== undefined && fi < 6
              ? new Date(baseNowMs - (fi + 1) * 50)
              : new Date(baseNowMs - 5000 - (fi || 0) * 10);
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
            const pastConfirmed = (detail.past || []).filter(r => r.status === 'confirmed');
            if (pastConfirmed.length) {
              const pickIdxs = [...new Set([0, Math.floor(pastConfirmed.length / 2), pastConfirmed.length - 1])];
              for (const pi of pickIdxs) {
                const r = pastConfirmed[pi];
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
            }
            if (fc && Array.isArray(fc.pastLineMessages)) {
              for (let mi = 0; mi < fc.pastLineMessages.length; mi++) {
                const pm = fc.pastLineMessages[mi];
                clockOverride = new Date(baseNowMs - pm.daysAgo * DAY_MS);
                await svc.recordCustomerLineMessage({
                  customerId: detail.id,
                  text: pm.text,
                  requestId: `seed-line-msg-${fc.phone}-${mi}`,
                  ok: true
                }, STORE);
              }
            }
          } catch (_) { /* ignore individual karte seed errors */ }
        }
      } finally {
        clockOverride = null;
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
      return json(200, { ...effConfig.features, karte: true, aiReceptionRunning: false, lineMessage: true });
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
      if (c) {
        const same = demoLineSentFor === m[1];
        if (!same) demoLineSentFor = null;
        setDemoLineSentVisible(same);
      }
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
    if (method === 'POST' && (m = p.match(/^\/api\/admin\/customers\/([\w-]+)\/line-message$/))) {
      const body = readBody();
      const prep = await svc.prepareCustomerLineMessage({ customerId: m[1], text: body.text, requestId: body.requestId }, STAFF);
      if (!prep.ok) return json(409, prep);
      if (prep.alreadySent) {
        demoLineSentFor = m[1];
        setDemoLineSentVisible(true);
        return json(200, { ok: true, sent: true, duplicate: true });
      }
      await svc.recordCustomerLineMessage({ customerId: m[1], text: prep.text, requestId: prep.requestId, ok: true }, STAFF);
      demoLineSentFor = m[1];
      setDemoLineSentVisible(true);
      return json(200, { ok: true, sent: true });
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
