'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const holidayService = require('../src/services/holidays');
const { start } = require('./helpers');

const { HOLIDAYS, KEYS, cleanKeys, showing, variables } = holidayService;
const at = (y, m, d, hh = 0, mm = 0) => new Date(y, m - 1, d, hh, mm).getTime();
const ymd = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const holiday = (key) => HOLIDAYS.find((h) => h.key === key);
// First and last day a holiday shows in a year.
const days = (key, year) => holiday(key).ranges(year).map((r) => `${ymd(r.from)}..${ymd(r.to - 1)}`).join(' ');
const on = (keys, ...when) => {
    const h = showing(keys, at(...when)).holiday;
    return h ? h.key : null;
};

test('holidays fall on the right dates', () => {
    assert.equal(days('new-year', 2026), '2026-12-31..2027-01-01');
    assert.equal(days('valentines', 2027), '2027-02-14..2027-02-14');
    assert.equal(days('easter', 2025), '2025-04-20..2025-04-20');
    assert.equal(days('easter', 2026), '2026-04-05..2026-04-05');
    assert.equal(days('easter', 2027), '2027-03-28..2027-03-28');
    assert.equal(days('mardi-gras', 2026), '2026-02-17..2026-02-17');
    assert.equal(days('patriots-day', 2026), '2026-04-20..2026-04-20');
    assert.equal(days('ems-week', 2025), '2025-05-18..2025-05-24');
    assert.equal(days('ems-week', 2026), '2026-05-17..2026-05-23');
    assert.equal(days('memorial-day', 2026), '2026-05-25..2026-05-25');
    assert.equal(days('memorial-day', 2027), '2027-05-31..2027-05-31');
    assert.equal(days('pride', 2026), '2026-06-01..2026-06-30');
    assert.equal(days('thanksgiving', 2026), '2026-11-26..2026-11-26');
    assert.equal(days('thanksgiving', 2028), '2028-11-23..2028-11-23');
    assert.equal(days('christmas', 2026), '2026-12-24..2026-12-25');
    assert.equal(days('kwanzaa', 2026), '2026-12-26..2027-01-01');
});

test('Lunar New Year and Hanukkah fall on the right dates', () => {
    assert.equal(days('lunar-new-year', 2025), '2025-01-29..2025-01-29');
    assert.equal(days('lunar-new-year', 2026), '2026-02-17..2026-02-17');
    assert.equal(days('lunar-new-year', 2027), '2027-02-06..2027-02-06');
    assert.equal(days('lunar-new-year', 2030), '2030-02-03..2030-02-03');
    assert.equal(days('lunar-new-year', 2099), '', 'past the table it does not show');
    assert.equal(days('hanukkah', 2024), '2024-12-25..2025-01-02');
    assert.equal(days('hanukkah', 2027), '2027-12-24..2028-01-01');
    // From the first evening through the eighth day.
    assert.equal(days('hanukkah', 2025), '2025-12-14..2025-12-22');
    assert.equal(days('hanukkah', 2026), '2026-12-04..2026-12-12');
    const [first] = holiday('hanukkah').ranges(2026);
    assert.equal(new Date(first.from).getHours(), 16, 'starts in the evening');
});

test('only ticked holidays show, the shorter one wins an overlap, and the next change is known', () => {
    assert.equal(on(KEYS, 2026, 10, 31, 12), 'halloween');
    assert.equal(on(['christmas'], 2026, 10, 31, 12), null, 'not ticked');
    assert.equal(on(KEYS, 2026, 11, 1, 0), null, 'over at midnight');
    assert.equal(on(KEYS, 2026, 6, 10), 'pride');
    assert.equal(on(KEYS, 2026, 6, 19, 9), 'juneteenth', 'a one-day holiday inside a month-long one');
    assert.equal(on(KEYS, 2026, 12, 4, 15), null);
    assert.equal(on(KEYS, 2026, 12, 4, 17), 'hanukkah');
    assert.equal(on(KEYS, 2026, 12, 31, 23), 'new-year', 'inside Kwanzaa');
    assert.equal(on(KEYS, 2027, 1, 1, 8), 'new-year');
    assert.equal(on(KEYS, 2027, 1, 2, 0), null);

    assert.equal(showing(['halloween'], at(2026, 10, 31, 12)).changeAt, at(2026, 11, 1));
    assert.equal(showing(['halloween', 'christmas'], at(2026, 11, 5)).changeAt, at(2026, 12, 24));
    assert.equal(showing(['pride', 'juneteenth'], at(2026, 6, 10)).changeAt, at(2026, 6, 19), 'Juneteenth takes over');
    assert.deepEqual(showing([], at(2026, 10, 31)), { holiday: null, changeAt: null });
});

// WCAG contrast ratio of two #rrggbb colors.
function contrast(a, b) {
    const lum = (hex) => {
        const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
            .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    };
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
}

test('every holiday keeps the board readable in light and dark', () => {
    // The board's own colors (screen.css) that sit on the tinted background.
    const LIGHT = { text: '#212529', open: '#a01818', note: '#1849ba', now: '#1d7a3e' };
    const DARK = { text: '#e9ecef', open: '#ff6b6b', note: '#7fb0ff', now: '#4cc97a' };
    for (const h of HOLIDAYS) {
        const check = (what, a, b, min = 4.5) => assert.ok(contrast(a, b) >= min, `${h.name}: ${what} ${a} on ${b} is ${contrast(a, b).toFixed(2)}`);
        check('header text', h.headerFg || '#ffffff', h.header);
        check('light titles', h.accent[0], h.tint[0]);
        check('dark titles', h.accent[1], h.tint[1]);
        for (const [name, color] of Object.entries(LIGHT)) check(`light ${name}`, color, h.tint[0]);
        for (const [name, color] of Object.entries(DARK)) check(`dark ${name}`, color, h.tint[1]);
        assert.ok(contrast(h.tint[0], '#ffffff') < 1.12, `${h.name}: the light tint stays pale`);
        assert.ok(h.ribbon.length >= 2);
        const vars = variables(h);
        assert.equal(vars.light['--bg'], h.tint[0]);
        assert.equal(vars.dark['--accent'], h.accent[1]);
        assert.match(vars.light['--ribbon'], /^repeating-linear-gradient\(90deg, #/);
    }
    assert.equal(new Set(KEYS).size, KEYS.length);
});

test('the choice of holidays is tidied to known ones', () => {
    assert.deepEqual(cleanKeys('christmas, bogus,halloween,,christmas'), ['halloween', 'christmas']);
    assert.deepEqual(cleanKeys(''), []);
    assert.deepEqual(cleanKeys(undefined), []);
});

test('screens get the holiday that is on; admins choose which ones', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { screenToken } = await app.seed(admin);
    const board = (query = '') => admin.get(`/api/screen/${screenToken}/board${query}`).then((r) => r.data.screen.holiday);

    assert.equal((await board()).active, null, 'nothing is on until an admin ticks it');
    let list = (await admin.get('/api/admin/holidays')).data;
    assert.equal(list.length, KEYS.length);
    assert.ok(list.every((h) => !h.enabled && h.next && h.next.to > Date.now() && h.ribbon.length));
    assert.equal(list[0].previewUrl, `/s/${screenToken}?holiday=${list[0].key}`);

    // A preview shows a holiday whatever the date and whatever is ticked.
    const preview = await board('?holiday=halloween');
    assert.equal(preview.active.key, 'halloween');
    assert.equal(preview.active.vars.dark['--header-bg'], '#1c1026');
    assert.equal((await board('?holiday=nonsense')).active, null);

    const saved = await admin.patch('/api/admin/settings', { holiday_themes: 'pride,nonsense,halloween' });
    assert.equal(saved.data.holiday_themes, 'pride,halloween');
    list = (await admin.get('/api/admin/holidays')).data;
    assert.deepEqual(list.filter((h) => h.enabled).map((h) => h.key), ['pride', 'halloween']);

    // With every holiday ticked, what a screen is told matches the calendar.
    await admin.patch('/api/admin/settings', { holiday_themes: KEYS.join(',') });
    const live = await board();
    const expected = showing(KEYS, Date.now());
    assert.equal(live.active ? live.active.key : null, expected.holiday ? expected.holiday.key : null);
    assert.ok(live.changeAt > Date.now());
});

test('the holiday service follows the saved choice', () => {
    let saved = 'halloween';
    const service = holidayService({ get: (k) => (k === 'holiday_themes' ? saved : undefined) });
    assert.equal(service.forScreen(at(2026, 10, 31, 20)).active.name, 'Halloween');
    assert.equal(service.forScreen(at(2026, 10, 31, 20)).changeAt, at(2026, 11, 1));
    assert.equal(service.forScreen(at(2026, 12, 25, 9)).active, null);
    assert.equal(service.list(at(2026, 10, 31, 20)).find((h) => h.key === 'halloween').showingNow, true);
    saved = '';
    assert.equal(service.forScreen(at(2026, 10, 31, 20)).active, null);
    assert.equal(service.forScreen(at(2026, 10, 31, 20)).changeAt, null);
});
