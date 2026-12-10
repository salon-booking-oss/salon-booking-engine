/* Static demo runtime (GitHub Pages). Runs the real booking engine (src/) in the browser with an in-memory
   store and made-up bookings, answers the booking page's /api/* requests, and never books anything:
   「予約を確定する」 shows a demo notice instead. Built into demo-engine.js by scripts/build-demo.cjs. */
(function () {
  'use strict';
  const require = window.__demoRequire;
  const { createBookingService, createMemoryStore, time: T } = require('src/index.cjs');
  const { customerAvailability } = require('examples/line-booking/public-api.cjs');
  const config = window.__DEMO_CONFIG;
  const store = createMemoryStore();
  const svc = createBookingService({ config, store });
  const STORE = { kind: 'store', staffId: 'demo' };
  const CUSTOMER = { kind: 'customer' };

  // Made-up bookings so the week table looks like a real, half-full salon. Same dates give the same bookings.
  const seedOf = s => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };
  const STARTS = ['10:30', '11:00', '12:00', '13:00', '13:30', '14:30', '15:00', '16:00', '17:00'];
  const MENUS = ['cut', 'cut_shave', 'kids_cut', 'cut'];
  const ready = (async () => {
    const today = T.clockIn(config.salon.timeZone, new Date()).date;
    for (let i = 0; i < 70; i++) {
      const date = T.addDays(today, i - 7);
      let h = seedOf(date);
      const count = 1 + (h % 4);
      for (let k = 0; k < count; k++) {
        h = Math.imul(h ^ (h >>> 13), 2654435761) >>> 0;
        const time = STARTS[h % STARTS.length], menu = MENUS[(h >>> 8) % MENUS.length];
        try {
          await svc.create({ requestId: `seed-${date}-${k}`, menuIds: [menu], date, time,
            customer: { name: '架空 太郎', phone: '00000000001' } }, STORE);
        } catch (_) { /* closed day, past time or overlap: skip */ }
      }
    }
  })();

  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, opts = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    const p = url.pathname.replace(/^.*(\/api\/)/, '$1');
    if (!p.startsWith('/api/')) return realFetch(input, opts);
    await ready;
    try {
      if (p === '/api/menus') return json(200, { salon: config.salon.name, menus: svc.listMenus(), coupons: svc.listCoupons() });
      if (p === '/api/availability') {
        const q = url.searchParams;
        const menuIds = (q.get('menuIds') || '').split(',').filter(Boolean);
        const variants = Object.fromEntries((q.get('variants') || '').split(',').filter(Boolean).map(kv => kv.split(':')));
        const couponId = q.get('couponId') || null;
        const days = await svc.availability({ menuIds, variants, couponId, startDate: q.get('startDate'), days: Number(q.get('days') || 7) }, CUSTOMER);
        return json(200, customerAvailability(days));
      }
      return json(404, { code: 'not_found' }); // 予約の保存はデモでは行わない
    } catch (err) { return json(400, { ok: false, code: err.code || 'error' }); }
  };

  // 「予約を確定する」: stop before saving and say so.
  document.addEventListener('click', ev => {
    if (!ev.target.closest || !ev.target.closest('#submitBtn')) return;
    ev.preventDefault(); ev.stopImmediatePropagation();
    const $ = id => document.getElementById(id);
    $('bookingForm').hidden = true;
    const panel = $('demoDone');
    $('demoDetails').innerHTML = $('reviewDetails').innerHTML;
    panel.hidden = false;
    window.scrollTo(0, 0); $('demoDoneHeading').focus({ preventScroll: true });
  }, true);
})();
