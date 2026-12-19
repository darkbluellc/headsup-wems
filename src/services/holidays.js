'use strict';

// Holiday colors for the screens: on the holidays an admin has ticked in Settings, every
// screen's header, a ribbon under it, the page tint and the panel titles take that
// holiday's colors. Unit names, OPEN, DOWN and the ALS/BLS lines keep their usual colors,
// so the board reads the same. Dates are worked out in the server's time zone (TZ).

const at = (y, m, d, h = 0) => new Date(y, m - 1, d, h).getTime();
const span = (y, m, d, days = 1) => ({ from: at(y, m, d), to: at(y, m, d + days) });

// The n-th given weekday of a month (n = -1 for the last). weekday: 0 = Sunday.
function nthWeekday(y, m, weekday, n) {
    if (n > 0) {
        const first = new Date(y, m - 1, 1).getDay();
        return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
    }
    const last = new Date(y, m, 0);
    return last.getDate() - ((last.getDay() - weekday + 7) % 7);
}

// Easter Sunday in the Gregorian calendar, as [month, day].
function easter(y) {
    const a = y % 19;
    const b = Math.floor(y / 100);
    const c = y % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31);
    return [month, ((h + l - 7 * m + 114) % 31) + 1];
}

// The first day from (y, m, d) on, within `days`, that another calendar calls `month` `day`
// (used for the Hebrew calendar, which is plain arithmetic and so exact). Null where this
// Node cannot do that calendar: the holiday then simply never shows.
const calendarCache = new Map();
function calendarDay(calendar, y, m, d, days, month, day) {
    const id = `${calendar}|${y}|${m}|${d}|${month}|${day}`;
    if (calendarCache.has(id)) return calendarCache.get(id);
    let found = null;
    try {
        const fmt = new Intl.DateTimeFormat(`en-u-ca-${calendar}`, { month: 'long', day: 'numeric', timeZone: 'UTC' });
        if (fmt.resolvedOptions().calendar === calendar) {
            for (let i = 0; i < days && !found; i++) {
                const probe = new Date(Date.UTC(y, m - 1, d + i, 12));
                const parts = Object.fromEntries(fmt.formatToParts(probe).map((p) => [p.type, p.value]));
                if (parts.month === month && Number(parts.day) === day) found = [probe.getUTCFullYear(), probe.getUTCMonth() + 1, probe.getUTCDate()];
            }
        }
    } catch {
        // calendar not available
    }
    calendarCache.set(id, found);
    return found;
}

// Lunar New Year as [month, day], from the published calendar. It is a table because the
// computed Chinese calendar is a day off in years when the new moon falls within minutes
// of midnight in Beijing (2027, 2030). After the last year here the holiday stops showing
// until the table is extended.
const LUNAR_NEW_YEAR = {
    2025: [1, 29], 2026: [2, 17], 2027: [2, 6], 2028: [1, 26], 2029: [2, 13], 2030: [2, 3], 2031: [1, 23], 2032: [2, 11],
    2033: [1, 31], 2034: [2, 19], 2035: [2, 8], 2036: [1, 28], 2037: [2, 15], 2038: [2, 4], 2039: [1, 24], 2040: [2, 12],
};

// Each holiday: when it falls in a year, and its colors.
//   header / headerFg  the header bar and its text
//   ribbon             the bands under the header
//   tint               page background, [light, dark]
//   accent             panel titles, [light, dark]
const HOLIDAYS = [
    {
        key: 'new-year', name: 'New Year\'s', when: 'December 31 and January 1',
        ranges: (y) => [{ from: at(y, 12, 31), to: at(y + 1, 1, 2) }],
        header: '#101014', headerFg: '#f3d98b', ribbon: ['#d4af37', '#e8e8e8', '#6b6b6b'],
        tint: ['#fbf8ee', '#12110d'], accent: ['#7a5c00', '#e6c35c'],
    },
    {
        key: 'lunar-new-year', name: 'Lunar New Year', when: 'First day of the lunar year (late January or February)',
        ranges: (y) => (LUNAR_NEW_YEAR[y] ? [span(y, ...LUNAR_NEW_YEAR[y])] : []),
        header: '#9b1414', headerFg: '#ffe08a', ribbon: ['#d62828', '#f4c430'],
        tint: ['#fff5ef', '#1a0e0c'], accent: ['#a31515', '#ffcf5c'],
    },
    {
        key: 'valentines', name: 'Valentine\'s Day', when: 'February 14',
        ranges: (y) => [span(y, 2, 14)],
        header: '#8a1741', ribbon: ['#e63973', '#ffb3c7', '#c2185b'],
        tint: ['#fff3f6', '#1b0f14'], accent: ['#b0174f', '#ff8fb0'],
    },
    {
        key: 'mardi-gras', name: 'Mardi Gras', when: 'The Tuesday 47 days before Easter',
        ranges: (y) => {
            const [m, d] = easter(y);
            return [span(y, m, d - 47)];
        },
        header: '#3d1a6e', ribbon: ['#6a2c91', '#1f9d55', '#f2c200'],
        tint: ['#f8f4fc', '#130e1b'], accent: ['#5b2590', '#c9a2f2'],
    },
    {
        key: 'st-patricks', name: 'St. Patrick\'s Day', when: 'March 17',
        ranges: (y) => [span(y, 3, 17)],
        header: '#0c5a2e', ribbon: ['#1f9d55', '#ffffff', '#f28c28'],
        tint: ['#f1faf3', '#0c1710'], accent: ['#0f6b35', '#5fd38a'],
    },
    {
        key: 'easter', name: 'Easter', when: 'Easter Sunday',
        ranges: (y) => [span(y, ...easter(y))],
        header: '#5a3f8f', ribbon: ['#f7b6d2', '#fff3a6', '#a8e6cf', '#b5d8f7', '#d7bdf5'],
        tint: ['#fbf6ff', '#15121c'], accent: ['#6a3fb0', '#d4b8ff'],
    },
    {
        key: 'patriots-day', name: 'Patriots\' Day', when: 'Third Monday of April',
        ranges: (y) => [span(y, 4, nthWeekday(y, 4, 1, 3))],
        header: '#0d2c6b', ribbon: ['#1d4fb8', '#ffd100'],
        tint: ['#f3f7ff', '#0c1220'], accent: ['#153e96', '#ffd75a'],
    },
    {
        key: 'ems-week', name: 'EMS Week', when: 'Third week of May, Sunday to Saturday',
        ranges: (y) => [span(y, 5, nthWeekday(y, 5, 0, 3), 7)],
        header: '#0a3d91', ribbon: ['#1565c0', '#ffffff', '#f57c00'],
        tint: ['#f2f7ff', '#0b121d'], accent: ['#0d47a1', '#7db4ff'],
    },
    {
        key: 'memorial-day', name: 'Memorial Day', when: 'Last Monday of May',
        ranges: (y) => [span(y, 5, nthWeekday(y, 5, 1, -1))],
        header: '#0b2545', ribbon: ['#b22234', '#ffffff', '#3c5aa6'],
        tint: ['#f6f8fc', '#0c1119'], accent: ['#23356f', '#9db4ff'],
    },
    {
        key: 'pride', name: 'Pride Month', when: 'All of June',
        ranges: (y) => [span(y, 6, 1, 30)],
        header: '#222222', ribbon: ['#e40303', '#ff8c00', '#ffed00', '#008026', '#004dff', '#750787'],
        tint: ['#fdfcff', '#121216'], accent: ['#6a1b9a', '#d9a6ff'],
    },
    {
        key: 'juneteenth', name: 'Juneteenth', when: 'June 19',
        ranges: (y) => [span(y, 6, 19)],
        header: '#151515', ribbon: ['#d21034', '#f2c200', '#007a3d'],
        tint: ['#fbf8f2', '#14110d'], accent: ['#0b6b3a', '#f2c94c'],
    },
    {
        key: 'independence-day', name: 'Independence Day', when: 'July 4',
        ranges: (y) => [span(y, 7, 4)],
        header: '#0a3161', ribbon: ['#b31942', '#ffffff', '#3b6fd4'],
        tint: ['#f4f7fd', '#0b111b'], accent: ['#0a3161', '#8fb3ff'],
    },
    {
        key: 'halloween', name: 'Halloween', when: 'October 31',
        ranges: (y) => [span(y, 10, 31)],
        header: '#1c1026', headerFg: '#ff9a3c', ribbon: ['#ff7518', '#7b2cbf', '#8bc34a'],
        tint: ['#fff6ec', '#140d1a'], accent: ['#9a3c00', '#ff9a3c'],
    },
    {
        key: 'veterans-day', name: 'Veterans Day', when: 'November 11',
        ranges: (y) => [span(y, 11, 11)],
        header: '#14213d', ribbon: ['#b22234', '#ffffff', '#3c5aa6', '#d4af37'],
        tint: ['#f6f8fc', '#0c1119'], accent: ['#1f3a7a', '#e6c35c'],
    },
    {
        key: 'thanksgiving', name: 'Thanksgiving', when: 'Fourth Thursday of November',
        ranges: (y) => [span(y, 11, nthWeekday(y, 11, 4, 4))],
        header: '#5a2d0c', ribbon: ['#c1440e', '#e09f3e', '#7a4b1d', '#9a2a2a'],
        tint: ['#fdf7ee', '#17110b'], accent: ['#8a3b0a', '#f0b35a'],
    },
    {
        key: 'hanukkah', name: 'Hanukkah', when: 'Eight days from the evening before 25 Kislev (late November or December)',
        ranges: (y) => {
            const d = calendarDay('hebrew', y, 11, 20, 50, 'Kislev', 25);
            // Starts at 16:00 the evening before the first day and runs through the eighth.
            return d ? [{ from: at(d[0], d[1], d[2] - 1, 16), to: at(d[0], d[1], d[2] + 8) }] : [];
        },
        header: '#0b3b8c', ribbon: ['#1e63d6', '#ffffff', '#c0c7d4'],
        tint: ['#f3f7ff', '#0b111c'], accent: ['#0f47a8', '#8db8ff'],
    },
    {
        key: 'christmas', name: 'Christmas', when: 'December 24 and 25',
        ranges: (y) => [span(y, 12, 24, 2)],
        header: '#0f4a2a', ribbon: ['#c1121f', '#ffffff', '#1b7f3b'],
        tint: ['#f4faf5', '#0c1510'], accent: ['#0f6b35', '#6fd694'],
    },
    {
        key: 'kwanzaa', name: 'Kwanzaa', when: 'December 26 to January 1',
        ranges: (y) => [{ from: at(y, 12, 26), to: at(y + 1, 1, 2) }],
        header: '#151515', ribbon: ['#d21034', '#555555', '#007a3d'],
        tint: ['#faf8f6', '#131110'], accent: ['#0b6b3a', '#ef5a6f'],
    },
];

const BY_KEY = new Map(HOLIDAYS.map((h) => [h.key, h]));
const KEYS = HOLIDAYS.map((h) => h.key);

// A stored or submitted choice of holidays, tidied to known keys in list order.
function cleanKeys(value) {
    const list = Array.isArray(value) ? value : String(value ?? '').split(',');
    const picked = new Set(list.map((k) => String(k).trim()));
    return KEYS.filter((k) => picked.has(k));
}

const fade = (hex, alpha) => {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
};

// The CSS variables a screen sets for a holiday, for its light and its dark colors.
function variables(h) {
    const headerFg = h.headerFg || '#ffffff';
    // One run of the bands is 3rem per color, repeated across the screen.
    const stops = h.ribbon.map((c, i) => `${c} ${i * 3}rem ${(i + 1) * 3}rem`).join(', ');
    const shared = {
        '--header-bg': h.header,
        '--header-fg': headerFg,
        '--header-dim': fade(headerFg, 0.75),
        '--ribbon': `repeating-linear-gradient(90deg, ${stops})`,
    };
    return {
        light: { ...shared, '--bg': h.tint[0], '--accent': h.accent[0] },
        dark: { ...shared, '--bg': h.tint[1], '--accent': h.accent[1] },
    };
}

// This year's ranges and the neighbours', since some holidays cross the new year.
function rangesNear(h, now) {
    const y = new Date(now).getFullYear();
    return [y - 1, y, y + 1, y + 2].flatMap((year) => h.ranges(year)).sort((a, b) => a.from - b.from);
}

// The holiday showing at `now` among `keys`, and when that is next due to change (one
// starts or ends). When two overlap the shorter one wins: Juneteenth inside Pride Month,
// Christmas inside Hanukkah.
function showing(keys, now) {
    let active = null;
    let changeAt = Infinity;
    for (const key of keys) {
        const h = BY_KEY.get(key);
        for (const r of rangesNear(h, now)) {
            if (r.from > now) changeAt = Math.min(changeAt, r.from);
            else if (r.to > now) {
                changeAt = Math.min(changeAt, r.to);
                if (!active || r.to - r.from < active.length) active = { holiday: h, length: r.to - r.from };
            }
        }
    }
    return { holiday: active ? active.holiday : null, changeAt: Number.isFinite(changeAt) ? changeAt : null };
}

module.exports = function holidayService(settings) {
    const enabled = () => cleanKeys(settings.get('holiday_themes'));

    return {
        // What a screen needs: the holiday on now (with its colors) and when to ask again.
        // `preview` shows one holiday regardless of the date or of what is ticked.
        forScreen(now = Date.now(), preview = null) {
            if (preview && BY_KEY.has(preview)) {
                const h = BY_KEY.get(preview);
                return { active: { key: h.key, name: h.name, vars: variables(h) }, changeAt: null, preview: true };
            }
            const { holiday: h, changeAt } = showing(enabled(), now);
            return { active: h ? { key: h.key, name: h.name, vars: variables(h) } : null, changeAt };
        },
        // Every holiday for the Settings page: its colors, whether it is ticked, and when it
        // next falls.
        list(now = Date.now()) {
            const on = new Set(enabled());
            const current = showing([...on], now).holiday;
            return HOLIDAYS.map((h) => {
                const next = rangesNear(h, now).find((r) => r.to > now) || null;
                return {
                    key: h.key, name: h.name, when: h.when, enabled: on.has(h.key),
                    showingNow: Boolean(current && current.key === h.key),
                    header: h.header, headerFg: h.headerFg || '#ffffff', ribbon: h.ribbon,
                    next: next && { from: next.from, to: next.to },
                };
            });
        },
    };
};

Object.assign(module.exports, { HOLIDAYS, KEYS, cleanKeys, variables, showing, easter, nthWeekday });
