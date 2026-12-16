'use strict';
// createApp without a file system (Cloudflare Workers): config / store / readPublicFile passed in.
// Also: the booking page's question answers reach the booking (POST /api/reservations answers).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../examples/line-booking/server.cjs');
const { createMemoryStore } = require('../src/index.cjs');
const sample = require('../examples/sample-salon/config.json');

const extension = {
  questions: [{ id: 'visit', label: 'ご来店は？', options: [{ value: 'first', label: 'はじめて' }, { value: 'returning', label: '2回目以降' }] }],
  adjust: ({ authority, answers }) => (answers.visit || authority === 'store' ? {} : { missing: ['visit'] })
};

test('createApp with config, store and readPublicFile; answers are saved with the booking', async t => {
  const store = createMemoryStore();
  const files = { 'index.html': '<!doctype html><title>予約</title>', 'app.js': 'console.log(1)' };
  const app = createApp({
    env: { CANCEL_SECRET: 'w'.repeat(40) }, log: { warn() {}, error() {} },
    config: { ...sample, booking: { ...sample.booking, approval: { enabled: false } } }, extension, store,
    now: () => new Date('2026-11-30T03:00:00.000Z'),
    readPublicFile: async rel => (rel in files ? files[rel] : null)
  });
  await new Promise(r => app.server.listen(0, r));
  t.after(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(await page.text(), files['index.html']);
  assert.equal((await fetch(base + '/booking.html/app.js')).status, 200);
  assert.equal((await fetch(base + '/nothing.js')).status, 404);

  const post = body => fetch(base + '/api/reservations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const base_ = { menuIds: ['cut'], date: '2026-12-02', time: '11:00', customer: { name: '質問 花子', phone: '09012340000', email: 'hanako@example.com' } };
  const without = await post({ ...base_, requestId: 'req-inj-1' });
  assert.equal(without.body.ok, false);
  assert.equal(without.body.code, 'needs_information');
  const withAnswer = await post({ ...base_, requestId: 'req-inj-2', answers: { visit: 'first' } });
  assert.equal(withAnswer.body.ok, true, JSON.stringify(withAnswer.body));
  const saved = (await store.get('reservations/' + withAnswer.body.reservation.id)).data;
  assert.deepEqual(saved.answers, { visit: 'first' });
});
