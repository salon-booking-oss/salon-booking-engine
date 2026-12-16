'use strict';
// Mail through Resend's HTTP API (hosts without SMTP, e.g. Cloudflare Workers).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMailer, createOwnerMailer } = require('../examples/line-booking/mail.cjs');

const fakeFetch = calls => async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, status: 200, text: async () => '' }; };

test('resend: customer mail from MAIL_FROM, replies to the owner', async () => {
  const calls = [];
  const { mailer, missing } = createMailer({ env: { RESEND_API_KEY: 're_test', MAIL_FROM: 'booking@mail.example.com', OWNER_EMAIL: 'owner@example.com' }, fromName: 'サロン', fetchImpl: fakeFetch(calls) });
  assert.deepEqual(missing, []);
  await mailer.sendTo('guest@example.com', '件名', '本文');
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer re_test');
  assert.deepEqual(calls[0].body, { from: '"サロン" <booking@mail.example.com>', to: ['guest@example.com'], reply_to: 'owner@example.com', subject: '件名', text: '本文' });
});

test('resend: owner mail goes to OWNER_EMAIL; MAIL_FROM is required; errors are thrown', async () => {
  const calls = [];
  const { mailer } = createOwnerMailer({ env: { RESEND_API_KEY: 're_test', MAIL_FROM: 'booking@mail.example.com', OWNER_EMAIL: 'owner@example.com' }, fetchImpl: fakeFetch(calls) });
  await mailer.send('新しい予約', '本文');
  assert.equal(calls[0].body.from, 'booking@mail.example.com');
  assert.deepEqual(calls[0].body.to, ['owner@example.com']);
  assert.deepEqual(createMailer({ env: { RESEND_API_KEY: 're_test', OWNER_EMAIL: 'owner@example.com' } }).missing, ['MAIL_FROM']);
  const bad = createMailer({ env: { RESEND_API_KEY: 're_test', MAIL_FROM: 'booking@mail.example.com' }, fetchImpl: async () => ({ ok: false, status: 422, text: async () => 'domain not verified' }) }).mailer;
  await assert.rejects(bad.sendTo('guest@example.com', 's', 't'), /resend 422: domain not verified/);
});
