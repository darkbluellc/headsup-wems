'use strict';

// Dates are 'YYYY-MM-DD' and times 'HH:MM' (24-hour), both in the server's local time zone
// (set TZ).

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const pad = (n) => String(n).padStart(2, '0');

function formatDate(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseDate(s) {
    if (!DATE_RE.test(s)) return null;
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(y, m - 1, d, 12); // noon avoids DST edge cases
    return formatDate(dt) === s ? dt : null;
}

function isDate(s) {
    return typeof s === 'string' && parseDate(s) !== null;
}

function isTime(s) {
    return typeof s === 'string' && TIME_RE.test(s);
}

function addDays(dateStr, n) {
    const d = parseDate(dateStr);
    d.setDate(d.getDate() + n);
    return formatDate(d);
}

function weekday(dateStr) {
    return parseDate(dateStr).getDay(); // 0 = Sunday
}

function minutes(t) {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
}

// A board "day" starts at dayStart, so before that time it is still yesterday's board and
// overnight crews stay on it.
function boardDate(now = new Date(), dayStart = '06:00') {
    const d = new Date(now);
    if (d.getHours() * 60 + d.getMinutes() < minutes(dayStart)) d.setDate(d.getDate() - 1);
    return formatDate(d);
}

// The instant (ms) a board day begins.
function dayStartAt(dateStr, dayStart) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d, 0, minutes(dayStart)).getTime();
}

// When a shift on a given board day really starts and ends. Times earlier than the day
// start belong to the next morning, and a shift that ends at or before it starts runs past
// midnight (06:00-06:00 is a full 24 hours).
function shiftWindow(dateStr, start, end, dayStart) {
    const base = minutes(dayStart);
    const rs = (minutes(start) - base + 1440) % 1440;
    let re = (minutes(end) - base + 1440) % 1440;
    if (re <= rs) re += 1440;
    const [y, m, d] = dateStr.split('-').map(Number);
    return {
        startAt: new Date(y, m - 1, d, 0, base + rs).getTime(),
        endAt: new Date(y, m - 1, d, 0, base + re).getTime(),
    };
}

function daysBetween(a, b) {
    return Math.round((parseDate(b) - parseDate(a)) / 86400000);
}

module.exports = {
    formatDate, parseDate, isDate, isTime, addDays, weekday, minutes, boardDate, dayStartAt, shiftWindow, daysBetween,
};
