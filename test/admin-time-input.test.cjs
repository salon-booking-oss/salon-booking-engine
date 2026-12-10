'use strict';
// Tests for admin time wheel helpers (shared admin-time.js), durationOverrideMinutes logic,
// admin.html static guarantees, and store API durationOverrideMinutes end-time behavior.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const AdminTime = require('../examples/line-booking/public/admin-time.js');
const { createApp } = require('../examples/line-booking/server.cjs');
const sample = require('../examples/sample-salon/config.json');

const ADMIN_TOKEN = 'admin-token-0123456789';
const ADMIN_HDR = { Authorization: 'Bearer ' + ADMIN_TOKEN };

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salon-time-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

test('AdminTime: HH:MM <-> hour/minute conversion, minuteOptions, hourOptions, and maxSelectableMinutes', () => {
  assert.deepEqual(AdminTime.splitTime('09:30'), { hour: 9, minute: 30 });
  assert.deepEqual(AdminTime.splitTime('00:00'), { hour: 0, minute: 0 });
  assert.deepEqual(AdminTime.splitTime('23:50'), { hour: 23, minute: 50 });
  assert.equal(AdminTime.splitTime('25:00'), null);
  assert.equal(AdminTime.splitTime('10:60'), null);
  assert.equal(AdminTime.splitTime('bad'), null);

  assert.equal(AdminTime.joinTime(9, 5), '09:05');
  assert.equal(AdminTime.joinTime(23, 50), '23:50');
  assert.equal(AdminTime.joinTime(24, 0), null);

  // Minute options respect slotMinutes and preserve off-grid extraMinute
  assert.deepEqual(AdminTime.minuteOptions(10), [0, 10, 20, 30, 40, 50]);
  assert.deepEqual(AdminTime.minuteOptions(15), [0, 15, 30, 45]);
  assert.deepEqual(AdminTime.minuteOptions(30), [0, 30]);
  assert.deepEqual(AdminTime.minuteOptions(10, 25), [0, 10, 20, 25, 30, 40, 50]);

  // Hour options follow admin.calendarStart ~ calendarEnd and never include 24
  assert.deepEqual(
    AdminTime.hourOptions({ calendarStart: '06:00', calendarEnd: '24:00', slotMinutes: 10 }),
    [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
  );
  assert.deepEqual(
    AdminTime.hourOptions({ calendarStart: '09:00', calendarEnd: '20:30', slotMinutes: 10 }),
    [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]
  );
  assert.deepEqual(
    AdminTime.hourOptions({ calendarStart: '09:00', calendarEnd: '18:00', slotMinutes: 10, extraHour: 7 }),
    [7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]
  );

  // Max selectable time never reaches 24:00 (stays <= 23:59 on slotMinutes grid)
  assert.equal(AdminTime.toTime(AdminTime.maxSelectableMinutes(10)), '23:50');
  assert.equal(AdminTime.toTime(AdminTime.maxSelectableMinutes(15)), '23:45');
  assert.equal(AdminTime.toTime(AdminTime.maxSelectableMinutes(30)), '23:30');
});

test('AdminTime: menu duration estimation, start/end auto-sync, shifting, and durationOverrideMinutes', () => {
  const menus = [
    { id: 'cut', name: 'カット', durationMinutes: 60 },
    { id: 'spa', name: 'ヘッドスパ', durationMinutes: 30 },
    {
      id: 'color',
      name: 'カラー',
      variants: {
        short: { label: 'ショート', durationMinutes: 90 },
        long: { label: 'ロング', durationMinutes: 120 }
      }
    }
  ];

  assert.equal(AdminTime.estimateMenuDuration(menus, ['cut']), 60);
  assert.equal(AdminTime.estimateMenuDuration(menus, ['cut', 'spa']), 90);
  assert.equal(AdminTime.estimateMenuDuration(menus, ['cut', 'color'], { color: 'long' }), 180);
  assert.equal(AdminTime.estimateMenuDuration(menus, ['color'], {}), null);
  assert.equal(AdminTime.estimateMenuDuration(menus, []), null);

  // Auto end time calculation and clamping at 23:50
  assert.equal(AdminTime.computeEndTime('10:30', 60, 10), '11:30');
  assert.equal(AdminTime.computeEndTime('23:20', 60, 10), '23:50');

  // Moving start time shifts end time by same span (both auto and manualEnd)
  assert.equal(
    AdminTime.shiftEndTime({ prevStart: '10:00', prevEnd: '11:00', nextStart: '13:30', menuDuration: 60, manualEnd: false, slotMinutes: 10 }),
    '14:30'
  );
  assert.equal(
    AdminTime.shiftEndTime({ prevStart: '10:00', prevEnd: '11:30', nextStart: '14:00', menuDuration: 60, manualEnd: true, slotMinutes: 10 }),
    '15:30'
  );

  // durationOverrideMinutes is omitted ONLY when end - start matches menu calculation
  const same = AdminTime.computeDurationOverride({ startTime: '10:00', endTime: '11:00', menuDurationMinutes: 60 });
  assert.equal(same.ok, true);
  assert.equal(same.durationMinutes, 60);
  assert.equal(same.durationOverrideMinutes, undefined);

  const longer = AdminTime.computeDurationOverride({ startTime: '10:00', endTime: '11:30', menuDurationMinutes: 60 });
  assert.equal(longer.ok, true);
  assert.equal(longer.durationMinutes, 90);
  assert.equal(longer.durationOverrideMinutes, 90);

  const shorter = AdminTime.computeDurationOverride({ startTime: '10:00', endTime: '10:40', menuDurationMinutes: 60 });
  assert.equal(shorter.ok, true);
  assert.equal(shorter.durationMinutes, 40);
  assert.equal(shorter.durationOverrideMinutes, 40);

  // End <= start is rejected with the required Japanese message
  const equal = AdminTime.computeDurationOverride({ startTime: '10:00', endTime: '10:00', menuDurationMinutes: 60 });
  assert.equal(equal.ok, false);
  assert.match(equal.error, /終了時刻は開始時刻より後にしてください/);

  const reversed = AdminTime.computeDurationOverride({ startTime: '11:00', endTime: '10:30', menuDurationMinutes: 60 });
  assert.equal(reversed.ok, false);
  assert.match(reversed.error, /終了時刻は開始時刻より後にしてください/);
});

test('admin.html removes manual duration number input, adds no new type="time", uses shared admin-time.js and Safari alignment CSS', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'examples', 'line-booking', 'public', 'admin.html'), 'utf8');
  const timeJs = fs.readFileSync(path.join(__dirname, '..', 'examples', 'line-booking', 'public', 'admin-time.js'), 'utf8');

  assert.doesNotMatch(html, /所要時間を手で変える/, 'manual duration input label must be removed');
  assert.doesNotMatch(html, /type\s*=\s*["']?number["']?/i, 'duration number input must be removed');
  assert.doesNotMatch(html, /\bbuildTimeSelect\b/, 'old single 144-item select must be replaced');

  // No new type="time" inputs (only the 2 pre-existing #sd-open / #sd-close in special days section)
  const timeInputs = html.match(/type\s*=\s*["']?time["']?/gi) || [];
  assert.equal(timeInputs.length, 2, 'must not introduce any new type="time" inputs');
  assert.match(html, /id="sd-open" type="time"/);
  assert.match(html, /id="sd-close" type="time"/);

  // Shared script + wheel + Safari alignment + reset button
  assert.match(html, /<script src="admin-time\.js"><\/script>/);
  assert.match(html, /-webkit-appearance:\s*none/);
  assert.match(html, /メニューの時間に戻す/);
  assert.match(html, /終了時刻は開始時刻より後にしてください/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /\binnerHTML\b/);
  assert.doesNotMatch(html, /\b(window\.)?(confirm|alert)\s*\(/);

  // Both scripts parse cleanly
  assert.doesNotThrow(() => new vm.Script(timeJs));
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new vm.Script(m[1]));
});

test('store booking API applies durationOverrideMinutes to reservation end time and serves /admin-time.js', async t => {
  const app = createApp({
    env: {
      CANCEL_SECRET: 'c'.repeat(40),
      ADMIN_TOKEN,
      PUBLIC_URL: 'https://booking.example',
      SALON_CONFIG: tmpConfig(sample)
    },
    now: () => new Date('2026-12-08T00:00:00.000Z'),
    log: { error() {}, warn() {} }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => app.server.close(r)));
  const base = 'http://127.0.0.1:' + app.server.address().port;

  // /admin-time.js is served as JavaScript
  const jsRes = await fetch(base + '/admin-time.js');
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') || '', /javascript/);

  // Create reservation with durationOverrideMinutes (90 min instead of cut's 60 min)
  const createRes = await fetch(base + '/api/admin/reservations', {
    method: 'POST',
    headers: { ...ADMIN_HDR, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'time-ovr-00001',
      date: '2026-12-09',
      time: '10:30',
      menuIds: ['cut'],
      customer: { name: '時間調整', phone: '09012345678' },
      durationOverrideMinutes: 90
    })
  });
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  assert.equal(created.ok, true);
  assert.equal(created.reservation.start.time, '10:30');
  assert.equal(created.reservation.end.time, '12:00');
  assert.equal(created.reservation.durationMinutes, 90);

  // Reschedule with durationOverrideMinutes: 40 -> end = 14:00 + 40m = 14:40
  const editRes = await fetch(`${base}/api/admin/reservations/${created.reservation.id}/reschedule`, {
    method: 'POST',
    headers: { ...ADMIN_HDR, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'time-ovr-00002',
      expectedRevision: created.reservation.revision,
      date: '2026-12-09',
      time: '14:00',
      menuIds: ['cut'],
      durationOverrideMinutes: 40
    })
  });
  assert.equal(editRes.status, 200);
  const edited = await editRes.json();
  assert.equal(edited.ok, true);
  assert.equal(edited.reservation.start.time, '14:00');
  assert.equal(edited.reservation.end.time, '14:40');
  assert.equal(edited.reservation.durationMinutes, 40);

  // Without durationOverrideMinutes -> menu default (60 min) -> end = 16:00
  const defRes = await fetch(base + '/api/admin/reservations', {
    method: 'POST',
    headers: { ...ADMIN_HDR, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'time-ovr-00003',
      date: '2026-12-09',
      time: '15:00',
      menuIds: ['cut'],
      customer: { name: '標準時間', phone: '09012345679' }
    })
  });
  assert.equal(defRes.status, 200);
  const def = await defRes.json();
  assert.equal(def.reservation.start.time, '15:00');
  assert.equal(def.reservation.end.time, '16:00');
  assert.equal(def.reservation.durationMinutes, 60);
});
