'use strict';
// Auto-ID generators for settings items (cancel reasons & FAQ) shared by public/admin.html and Node tests.
// Pure functions only: no DOM, no dependencies.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AdminSettingsId = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

  function generatePrefixedId(prefix, existingIds = [], randomFn = null) {
    const used = new Set(existingIds || []);
    const nextRand = () => {
      if (typeof randomFn === 'function') return String(randomFn());
      if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const buf = new Uint8Array(8);
        crypto.getRandomValues(buf);
        let out = '';
        for (let i = 0; i < 8; i++) out += CHARS[buf[i] % CHARS.length];
        return out;
      }
      let out = '';
      for (let i = 0; i < 8; i++) out += CHARS[Math.floor(Math.random() * CHARS.length)];
      return out;
    };
    for (let attempt = 0; attempt < 100; attempt++) {
      const suffix = nextRand().replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8).padEnd(8, '0');
      const candidate = prefix + suffix;
      if (!used.has(candidate)) return candidate;
    }
    for (let n = 0; ; n++) {
      const candidate = prefix + n.toString(36).padStart(8, '0').slice(-8);
      if (!used.has(candidate)) return candidate;
    }
  }

  // Cancel reason ID: r_ + 8 lowercase alphanumeric chars (fits server rule /^[a-z0-9_]{1,30}$/).
  function generateCancelReasonId(existingIds = [], randomFn = null) {
    return generatePrefixedId('r_', existingIds, randomFn);
  }

  // FAQ ID: faq_ + 8 lowercase alphanumeric chars (fits server rule /^[A-Za-z0-9_-]{1,40}$/).
  function generateFaqId(existingIds = [], randomFn = null) {
    return generatePrefixedId('faq_', existingIds, randomFn);
  }

  return {
    generatePrefixedId,
    generateCancelReasonId,
    generateFaqId
  };
});
