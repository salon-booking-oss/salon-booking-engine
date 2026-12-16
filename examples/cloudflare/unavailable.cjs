'use strict';
// Stands in for packages that do not run on Workers (wrangler.toml [alias]): firebase-admin, nodemailer.
// Workers use D1 (not Firestore) and Resend (not SMTP), so these are never called there.
module.exports = new Proxy({}, { get(_, key) { if (key === '__esModule') return false; throw new Error('This package is not available on Cloudflare Workers'); } });
