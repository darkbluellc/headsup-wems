'use strict';

// Dates are 'YYYY-MM-DD' and times 'HH:MM', both in the server's local time zone (set TZ).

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

// The board's "day" starts at the rollover time, so overnight crews stay on yesterday's
// board until then.
function boardDate(now = new Date(), rollover = '06:00') {
    const d = new Date(now);
    if (d.getHours() * 60 + d.getMinutes() < minutes(rollover)) d.setDate(d.getDate() - 1);
    return formatDate(d);
}

function daysBetween(a, b) {
    return Math.round((parseDate(b) - parseDate(a)) / 86400000);
}

module.exports = { formatDate, parseDate, isDate, isTime, addDays, weekday, minutes, boardDate, daysBetween };
