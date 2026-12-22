'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const aprilFoolsService = require('../src/services/aprilfools');
const { start } = require('./helpers');

const { KEYS, SLOT_MINUTES, schedule } = aprilFoolsService;
const at = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const service = (on, fontCss = []) => aprilFoolsService({ get: (k) => (k === 'april_fools' ? (on ? '1' : '0') : undefined) }, { fontCss });

test('April 1 is a different gag every half hour, one at a time, midnight to midnight', () => {
    for (const [year, screenId] of [[2027, 1], [2027, 2], [2028, 1], [2031, 77]]) {
        const day = schedule(year, screenId);
        assert.equal(day.length, (24 * 60) / SLOT_MINUTES);
        assert.equal(day[0].from, at(year, 4, 1));
        assert.equal(day.at(-1).to, at(year, 4, 2));
        day.forEach((slot, i) => {
            assert.ok(KEYS.includes(slot.gag));
            assert.equal(slot.to - slot.from, SLOT_MINUTES * 60000);
            if (i) {
                assert.equal(slot.from, day[i - 1].to, 'no gaps and no overlaps, so only ever one at a time');
                assert.notEqual(slot.gag, day[i - 1].gag, 'each change is to a different gag');
            }
        });
        // All three turn up, and none takes over the day.
        for (const key of KEYS) {
            const share = day.filter((s) => s.gag === key).length / day.length;
            assert.ok(share > 0.15 && share < 0.55, `${key} is ${Math.round(share * 100)}% of ${year} on screen ${screenId}`);
        }
    }
    assert.deepEqual(schedule(2027, 5), schedule(2027, 5), 'a screen gets the same day every time it asks');
    assert.notDeepEqual(schedule(2027, 5).map((s) => s.gag), schedule(2027, 6).map((s) => s.gag), 'and two screens get different days');
    assert.notDeepEqual(schedule(2027, 5).map((s) => s.gag), schedule(2028, 5).map((s) => s.gag));
});

test('screens are told only when it is turned on, and only around April 1', () => {
    const noon = at(2027, 4, 1, 12);
    assert.deepEqual(service(false).forScreen(noon, 1), { slots: [], fontCss: [] }, 'off: nothing, even on the day');

    const on = service(true, ['/vendor/comic-neue/400.css']);
    assert.deepEqual(on.forScreen(at(2027, 3, 20), 1).slots, [], 'weeks ahead: nothing yet');
    assert.deepEqual(on.forScreen(at(2026, 12, 22), 1).slots, []);
    // From two days ahead a screen has the whole day, so it starts at midnight by itself.
    const ahead = on.forScreen(at(2027, 3, 31, 6), 1);
    assert.equal(ahead.slots.length, 48);
    assert.ok(ahead.slots.every((s) => s.from >= at(2027, 4, 1) && s.to <= at(2027, 4, 2)));
    assert.deepEqual(ahead.fontCss, ['/vendor/comic-neue/400.css']);
    // During the day: what is left of it, starting with the gag that is on now.
    const during = on.forScreen(at(2027, 4, 1, 12, 10), 1);
    assert.equal(during.slots.length, 24);
    assert.equal(during.slots[0].from, at(2027, 4, 1, 12));
    assert.deepEqual(during.slots, schedule(2027, 1).slice(24));
    // The moment it is over there is nothing more to show until next year.
    assert.deepEqual(on.forScreen(at(2027, 4, 2), 1).slots, []);
    assert.deepEqual(on.forScreen(at(2027, 4, 2, 9), 1).slots, []);

    // A preview is one gag, whatever the date or the setting; a made-up one is ignored.
    assert.deepEqual(service(false).forScreen(at(2026, 12, 22), 1, 'tilt'), { preview: 'tilt', slots: [], fontCss: [] });
    assert.equal(service(false).forScreen(at(2026, 12, 22), 1, 'explode').preview, undefined);

    assert.deepEqual(on.describe(at(2026, 12, 22)).next, { from: at(2027, 4, 1), to: at(2027, 4, 2) });
    assert.equal(on.describe(at(2027, 4, 1, 8)).onNow, true);
    assert.equal(on.describe(at(2027, 4, 2, 8)).onNow, false);
    assert.equal(on.describe(at(2027, 4, 2, 8)).next.from, at(2028, 4, 1));
});

test('an admin turns April Fools on in Settings and can preview each gag', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { screenToken } = await app.seed(admin);
    const fools = (query = '') => app.client().get(`/api/screen/${screenToken}/board${query}`).then((r) => r.data.screen.aprilFools);

    let info = (await admin.get('/api/admin/april-fools')).data;
    assert.equal(info.enabled, false, 'off until an admin turns it on');
    assert.deepEqual(info.gags.map((g) => [g.key, g.previewUrl]), KEYS.map((k) => [k, `/s/${screenToken}?fools=${k}`]));
    assert.equal(info.minutes, SLOT_MINUTES);
    assert.ok(info.next.from > Date.now() - 86400000);

    for (const key of KEYS) assert.equal((await fools(`?fools=${key}`)).preview, key);
    assert.equal((await fools('?fools=nonsense')).preview, undefined);
    assert.equal((await fools()).preview, undefined);

    assert.equal((await admin.patch('/api/admin/settings', { april_fools: true })).data.april_fools, '1');
    info = (await admin.get('/api/admin/april-fools')).data;
    assert.equal(info.enabled, true);
    // What a screen is told now matches the calendar (nothing, unless this is run near April 1).
    const expected = app.ctx.aprilFools.forScreen(Date.now(), 0).slots.length > 0;
    assert.equal((await fools()).slots.length > 0, expected);
    assert.equal((await app.client().get('/api/admin/april-fools')).status, 401);
});
