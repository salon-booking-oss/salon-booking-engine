'use strict';
// What the booking page (public/app.js) receives. Shared by server.cjs and the static demo
// (scripts/build-demo.cjs), so the demo always shows exactly what the real server would.

// How customers are told to get in touch when the page can't do it for them: the official LINE when there is
// one, the phone only when the salon takes phone bookings, otherwise just the salon.
function contactPhrase(config) {
  const s = config.site || {};
  if (s.lineUrl) return '公式LINEでお問い合わせください';
  if (s.phoneBooking && s.phone) return `お店（${s.phone}）にお電話ください`;
  return 'お店にお問い合わせください';
}

// window.SALON for the booking page. Values the browser may know: never put tokens or secrets here.
function browserConfigScript(config, { liffId = null, askEmail = false } = {}) {
  const value = {
    name: config.salon.name, timeZone: config.salon.timeZone, liffId: liffId || null, themeColor: config.site?.themeColor || null,
    homepage: config.features.homepage, cancelMinutesBefore: config.booking.customerCancelMinutesBefore,
    phone: config.site?.phone || '', phoneBooking: !!config.site?.phoneBooking, lineUrl: config.site?.lineUrl || '', askEmail: !!askEmail,
    contact: contactPhrase(config),
    ...(askEmail && config.notify?.customer?.emailInLine ? { emailInLine: true } : {})
  };
  return `window.SALON=${JSON.stringify(value).replace(/</g, '\\u003c')};`;
}

// GET /api/availability: customers see only what they need for choosing a time.
function customerAvailability(days) {
  return Object.fromEntries(Object.entries(days).map(([d, e]) => [d, {
    state: e.state, reasons: e.reasons, missingInformation: e.missingInformation, effectiveMenuIds: e.effectiveMenuIds,
    pricing: e.pricing, durationMinutes: e.durationMinutes, closed: e.scheduling?.closed ?? null, closedReason: e.scheduling?.closedReason ?? null,
    open: e.scheduling?.open ?? null, close: e.scheduling?.close ?? null, startIntervalMinutes: e.scheduling?.startIntervalMinutes ?? null,
    availableStartTimes: e.scheduling?.availableStartTimes ?? []
  }]));
}

module.exports = { browserConfigScript, customerAvailability, contactPhrase };
