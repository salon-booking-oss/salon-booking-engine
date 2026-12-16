'use strict';
// Calendar helpers that never depend on the host time zone.
// Dates are 'YYYY-MM-DD' strings, times are 'HH:MM' strings, and minutes count from midnight
// of the salon's local day. The salon's time zone is used only to read "now".

const DAY_MS = 86400000;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}

function isTime(value) {
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) return false;
  const [h, m] = value.split(':').map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

function toMinutes(time) {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

function toTime(minutes) {
  const m = ((minutes % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

const dayNumber = date => Date.parse(date + 'T00:00:00Z') / DAY_MS;
const addDays = (date, days) => new Date((dayNumber(date) + days) * DAY_MS).toISOString().slice(0, 10);
const weekday = date => WEEKDAYS[new Date(dayNumber(date) * DAY_MS).getUTCDay()];
// 1 for days 1-7 of the month, 2 for days 8-14, ... ("第n○曜日").
const weekOfMonth = date => Math.ceil(Number(date.slice(8, 10)) / 7);
// Absolute minutes since the epoch day, in salon-local wall time. Only used for comparisons.
const absolute = (date, time) => dayNumber(date) * 1440 + toMinutes(time);

// "Now" as the salon's wall clock: {date, time}.
function clockIn(timeZone, instant = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(instant).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

// Customer cancel deadline (booking.customerCancelMinutesBefore): minutes before the start, or 'previous_day'
// (until the end of the day before; not on the day itself, in the salon's time zone).
function cancelTooLate(limit, start, now) {
  if (limit === 'previous_day') return now.date >= start.date;
  return absolute(start.date, start.time) - absolute(now.date, now.time) < (Number(limit) || 0);
}

module.exports = { cancelTooLate, WEEKDAYS, isDate, isTime, toMinutes, toTime, dayNumber, addDays, weekday, weekOfMonth, absolute, clockIn };
