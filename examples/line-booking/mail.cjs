'use strict';
// Owner notices by e-mail: the owner's own Gmail sends to itself (smtp.gmail.com, Google app password).
// Uses no LINE messages, so it does not eat into the LINE plan's monthly message limit.
//
//   OWNER_EMAIL=you@gmail.com            (sender and recipient)
//   GMAIL_APP_PASSWORD=abcd efgh ijkl mnop  (Google account > Security > App passwords; spaces are ignored)
//   OWNER_EMAIL_TO=other@example.com     (optional: send to another address instead)
//
// nodemailer is installed by `npm install` (optionalDependencies). Tests pass a fake `transport`.
//
// Without SMTP (Cloudflare Workers): send through Resend's HTTP API instead.
//   RESEND_API_KEY=re_...                  (resend.com > API Keys)
//   MAIL_FROM=reservation@mail.example.com (an address on a domain verified in Resend; the sender)
//   OWNER_EMAIL=you@gmail.com              (owner notices go here; customer replies go here too)

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function formatFrom(from, fromName) {
  const safe = String(fromName || '').replace(/[\r\n"<>]+/g, ' ').trim();
  return safe ? `"${safe}" <${from}>` : from;
}

// Resend (https://resend.com/docs/api-reference/emails/send-email) as a nodemailer-like transport.
function createResendTransport({ apiKey, fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
  return {
    async sendMail({ from, to, replyTo, subject, text }) {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      try {
        const res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from, to: [to], ...(replyTo ? { reply_to: replyTo } : {}), subject, text }),
          ...(ctrl ? { signal: ctrl.signal } : {})
        });
        if (!res.ok) throw new Error(`resend ${res.status}: ${String(await res.text().catch(() => '')).slice(0, 200)}`);
        return true;
      } finally { if (timer) clearTimeout(timer); }
    }
  };
}

// Shared mailer backed by Gmail SMTP or Resend (or a fake transport in tests).
// Returns { mailer: { sendTo(to, subject, text, opts), from } } or { mailer: null, missing } / { mailer: null, missing: [], noLibrary: true }.
function createMailer({ env, transport = null, fromName = '', fetchImpl = globalThis.fetch }) {
  const resendKey = (env.RESEND_API_KEY || '').trim();
  const owner = (env.OWNER_EMAIL || '').trim();
  const from = resendKey ? (env.MAIL_FROM || '').trim() : owner;
  const password = (env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  const missing = [];
  if (resendKey) {
    if (!EMAIL.test(from)) missing.push('MAIL_FROM');
  } else {
    if (!EMAIL.test(from)) missing.push('OWNER_EMAIL');
    if (!password && !transport) missing.push('GMAIL_APP_PASSWORD');
  }
  if (missing.length) return { mailer: null, missing };
  const replyDefault = EMAIL.test(owner) ? owner : from;
  let t = transport || (resendKey ? createResendTransport({ apiKey: resendKey, fetchImpl }) : null);
  if (!t) {
    let nodemailer;
    try { nodemailer = require('nodemailer'); } // npm install
    catch (_) { return { mailer: null, missing: [], noLibrary: true }; }
    t = nodemailer.createTransport({ host: env.SMTP_HOST || 'smtp.gmail.com', port: Number(env.SMTP_PORT || 465), secure: Number(env.SMTP_PORT || 465) === 465,
      auth: { user: from, pass: password }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000 });
  }
  async function sendTo(to, subject, text, { fromName: name = fromName, replyTo = replyDefault } = {}) {
    const dest = String(to || '').trim();
    if (!EMAIL.test(dest)) throw new Error('invalid recipient email');
    await t.sendMail({
      from: formatFrom(from, name),
      to: dest,
      replyTo: replyTo || replyDefault,
      subject: subject.replace(/[\r\n]+/g, ' ').slice(0, 150),
      text
    });
    return true;
  }
  return { mailer: { sendTo, from, _transport: t }, missing: [] };
}

// Returns { mailer: { send(subject, text), sendTo(to, subject, text, opts), to } } or { mailer: null, missing: [env names] } / { mailer: null, noLibrary: true }.
function createOwnerMailer({ env, transport = null, fetchImpl = globalThis.fetch }) {
  const owner = (env.OWNER_EMAIL || '').trim();
  const to = (env.OWNER_EMAIL_TO || owner).trim();
  const base = createMailer({ env, transport, fetchImpl });
  const missing = [...base.missing];
  if (env.RESEND_API_KEY && !EMAIL.test(owner) && !env.OWNER_EMAIL_TO) missing.push('OWNER_EMAIL');
  if (to !== owner && !EMAIL.test(to)) missing.push('OWNER_EMAIL_TO');
  if (missing.length) return { mailer: null, missing };
  if (!base.mailer) return base;
  const from = base.mailer.from;
  const t = base.mailer._transport;
  async function send(subject, text) {
    await t.sendMail({ from, to, subject: subject.replace(/[\r\n]+/g, ' ').slice(0, 150), text });
    return true;
  }
  return { mailer: { send, sendTo: base.mailer.sendTo, to }, missing: [] };
}

module.exports = { createOwnerMailer, createMailer, createResendTransport };
