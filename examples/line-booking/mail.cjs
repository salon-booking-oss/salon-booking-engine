'use strict';
// Owner notices by e-mail: the owner's own Gmail sends to itself (smtp.gmail.com, Google app password).
// Uses no LINE messages, so it does not eat into the LINE plan's monthly message limit.
//
//   OWNER_EMAIL=you@gmail.com            (sender and recipient)
//   GMAIL_APP_PASSWORD=abcd efgh ijkl mnop  (Google account > Security > App passwords; spaces are ignored)
//   OWNER_EMAIL_TO=other@example.com     (optional: send to another address instead)
//
// nodemailer is installed by `npm install` (optionalDependencies). Tests pass a fake `transport`.

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function formatFrom(from, fromName) {
  const safe = String(fromName || '').replace(/[\r\n"<>]+/g, ' ').trim();
  return safe ? `"${safe}" <${from}>` : from;
}

// Shared mailer backed by Gmail SMTP (or a fake transport in tests).
// Returns { mailer: { sendTo(to, subject, text, opts), from } } or { mailer: null, missing } / { mailer: null, missing: [], noLibrary: true }.
function createMailer({ env, transport = null, fromName = '' }) {
  const from = (env.OWNER_EMAIL || '').trim();
  const password = (env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  const missing = [];
  if (!EMAIL.test(from)) missing.push('OWNER_EMAIL');
  if (!password && !transport) missing.push('GMAIL_APP_PASSWORD');
  if (missing.length) return { mailer: null, missing };
  let t = transport;
  if (!t) {
    let nodemailer;
    try { nodemailer = require('nodemailer'); } // npm install
    catch (_) { return { mailer: null, missing: [], noLibrary: true }; }
    t = nodemailer.createTransport({ host: env.SMTP_HOST || 'smtp.gmail.com', port: Number(env.SMTP_PORT || 465), secure: Number(env.SMTP_PORT || 465) === 465,
      auth: { user: from, pass: password }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000 });
  }
  async function sendTo(to, subject, text, { fromName: name = fromName, replyTo = from } = {}) {
    const dest = String(to || '').trim();
    if (!EMAIL.test(dest)) throw new Error('invalid recipient email');
    await t.sendMail({
      from: formatFrom(from, name),
      to: dest,
      replyTo: replyTo || from,
      subject: subject.replace(/[\r\n]+/g, ' ').slice(0, 150),
      text
    });
    return true;
  }
  return { mailer: { sendTo, from, _transport: t }, missing: [] };
}

// Returns { mailer: { send(subject, text), sendTo(to, subject, text, opts), to } } or { mailer: null, missing: [env names] } / { mailer: null, noLibrary: true }.
function createOwnerMailer({ env, transport = null }) {
  const from = (env.OWNER_EMAIL || '').trim();
  const to = (env.OWNER_EMAIL_TO || from).trim();
  const base = createMailer({ env, transport });
  const missing = [...base.missing];
  if (to !== from && !EMAIL.test(to)) missing.push('OWNER_EMAIL_TO');
  if (missing.length) return { mailer: null, missing };
  if (!base.mailer) return base;
  const t = base.mailer._transport;
  async function send(subject, text) {
    await t.sendMail({ from, to, subject: subject.replace(/[\r\n]+/g, ' ').slice(0, 150), text });
    return true;
  }
  return { mailer: { send, sendTo: base.mailer.sendTo, to }, missing: [] };
}

module.exports = { createOwnerMailer, createMailer };
