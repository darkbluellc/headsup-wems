'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { freshDb } = require('./helpers');
const settingsService = require('../src/services/settings');
const boardService = require('../src/services/board');
const feedService = require('../src/services/feeds');
const sunService = require('../src/services/sun');
const time = require('../src/time');

async function setup(t) {
    const db = await freshDb();
    t.after(() => db.close());
    const settings = await settingsService(db);
    const board = boardService(db, settings);
    const unit = async (name, dayStart = null) => (await db.run('INSERT INTO units (name, kind, day_start) VALUES (?, ?, ?) RETURNING id',
        name, 'als', dayStart)).rows[0].id;
    const tpl = (unitId, days, start, end, seats, seatTimes = null, sort = 0) => db.run(
        'INSERT INTO shift_templates (unit_id, days, start_time, end_time, seats, seat_times, sort) VALUES (?, ?, ?, ?, ?, ?, ?)',
        unitId, days, start, end, seats, seatTimes ? JSON.stringify(seatTimes) : null, sort);
    return { db, settings, board, unit, tpl, unitId: await unit('P1') };
}

const MON = '2026-12-14'; // a Monday
const SAT = '2026-12-19';
const WEEKDAYS = 62; // Mon-Fri
const WEEKEND = 65; // Sun + Sat
const brief = (u) => u.slots.map((s) => `${s.start}-${s.end}:${s.person || 'OPEN'}`);
const day = async (board, date) => brief((await board.getBoard(date)).units[0]);
const at = (y, m, d, hh, mm = 0) => new Date(y, m - 1, d, hh, mm).getTime();

test('standard shifts depend on the day of the week', async (t) => {
    const { board, unitId, tpl } = await setup(t);
    await tpl(unitId, WEEKDAYS, '06:00', '14:00', 2);
    await tpl(unitId, WEEKEND, '08:00', '20:00', 1, null, 1);
    assert.deepEqual(await day(board, MON), ['06:00-14:00:OPEN', '06:00-14:00:OPEN']);
    assert.deepEqual(await day(board, SAT), ['08:00-20:00:OPEN']);
});

test('seats can have their own times; overnight shifts sort after day shifts, and of two that start together the one that ends first is first', async (t) => {
    const { board, unitId, tpl } = await setup(t);
    await tpl(unitId, 127, '22:00', '06:00', 1);
    await tpl(unitId, 127, '14:00', '22:00', 2, [null, { start: '14:00', end: '18:00' }], 1);
    await tpl(unitId, 127, '02:00', '06:00', 1, null, 2); // before the 06:00 day start: belongs at the end
    assert.deepEqual(await day(board, MON), ['14:00-18:00:OPEN', '14:00-22:00:OPEN', '22:00-06:00:OPEN', '02:00-06:00:OPEN']);
});

test('editing one day copies the standard shifts for that day only', async (t) => {
    const { db, board, unitId, tpl } = await setup(t);
    await tpl(unitId, 127, '06:00', '14:00', 2);
    const [first, second] = (await board.getBoard(MON)).units[0].slots;
    await board.updateSlot(MON, unitId, first.key, { person: '  Rivera,   Alex ' });
    assert.deepEqual(await day(board, MON), ['06:00-14:00:Rivera, Alex', '06:00-14:00:OPEN']);
    assert.deepEqual(await day(board, time.addDays(MON, 1)), ['06:00-14:00:OPEN', '06:00-14:00:OPEN'], 'other days are untouched');

    // A client still holding the pre-edit key for the second seat can still edit it.
    await board.updateSlot(MON, unitId, second.key, { person: 'Chen, Morgan', end: '12:00' });
    // Leaving earlier than a crewmate who started at the same time puts that seat first.
    assert.deepEqual(await day(board, MON), ['06:00-12:00:Chen, Morgan', '06:00-14:00:Rivera, Alex']);

    // Changing the standard later does not rewrite a day someone already edited...
    await db.run("UPDATE shift_templates SET start_time = '07:00', end_time = '15:00'");
    assert.deepEqual(await day(board, MON), ['06:00-12:00:Chen, Morgan', '06:00-14:00:Rivera, Alex']);
    // ...until that day is reset.
    await board.resetUnitDay(MON, unitId);
    assert.deepEqual(await day(board, MON), ['07:00-15:00:OPEN', '07:00-15:00:OPEN']);
});

test('two first edits of the same day at once do not double the shifts', async (t) => {
    const { board, unitId, tpl } = await setup(t);
    await tpl(unitId, 127, '06:00', '14:00', 2);
    const [a, b] = (await board.getBoard(MON)).units[0].slots;
    await Promise.all([
        board.updateSlot(MON, unitId, a.key, { person: 'Novak, Jordan' }),
        board.updateSlot(MON, unitId, b.key, { person: 'Silva, Casey' }),
    ]);
    assert.deepEqual(await day(board, MON), ['06:00-14:00:Novak, Jordan', '06:00-14:00:Silva, Casey']);
});

test('slots can be added and removed, and a unit can be marked down with a vehicle swap and note', async (t) => {
    const { db, board, unitId, tpl } = await setup(t);
    await tpl(unitId, 127, '06:00', '14:00', 1);
    await board.addSlot(MON, unitId, { start: '18:00', end: '22:00', person: 'Okafor, Sam' });
    let b = await board.getBoard(MON);
    assert.deepEqual(brief(b.units[0]), ['06:00-14:00:OPEN', '18:00-22:00:Okafor, Sam']);
    await board.removeSlot(MON, unitId, b.units[0].slots[0].key);
    assert.deepEqual(await day(board, MON), ['18:00-22:00:Okafor, Sam']);

    const vehicleId = (await db.run("INSERT INTO vehicles (number) VALUES ('2664') RETURNING id")).rows[0].id;
    await board.updateUnitDay(MON, unitId, { status: 'down', vehicleId, note: 'Training 09:00-17:00' });
    b = await board.getBoard(MON);
    assert.equal(b.units[0].status, 'down');
    assert.equal(b.units[0].vehicle.number, '2664');
    assert.equal(b.units[0].note, 'Training 09:00-17:00');
    assert.equal((await board.getBoard(SAT)).units[0].status, 'in_service');
    await assert.rejects(board.updateSlot(MON, unitId, '99999', { person: 'X' }), /changed/);
    await assert.rejects(board.addSlot(MON, unitId, { start: '25:00', end: '06:00' }), /HH:MM/);
});

test('names put on the board are saved to the roster, most used first', async (t) => {
    const { board, unitId, tpl } = await setup(t);
    await tpl(unitId, 127, '06:00', '14:00', 2);
    const [a, b] = (await board.getBoard(MON)).units[0].slots;
    await board.updateSlot(MON, unitId, a.key, { person: 'Patel, Riley' });
    await board.updateSlot(MON, unitId, b.key, { person: 'Kim, Taylor' });
    await board.updateSlot(MON, unitId, b.key, { end: '12:00' }); // not a new use of the name
    const sat = (await board.getBoard(SAT)).units[0].slots[0];
    await board.updateSlot(SAT, unitId, sat.key, { person: 'kim, taylor' }); // same person, different case
    assert.deepEqual(await board.roster(), ['Kim, Taylor', 'Patel, Riley']);
});

test('the board day rolls over at the day start, and shift times become real instants', () => {
    assert.equal(time.boardDate(new Date(2026, 11, 18, 5, 59), '06:00'), '2026-12-17');
    assert.equal(time.boardDate(new Date(2026, 11, 18, 6, 0), '06:00'), '2026-12-18');
    assert.equal(time.boardDate(new Date(2027, 0, 1, 2, 0), '06:00'), '2026-12-31');
    assert.equal(time.boardDate(new Date(2026, 11, 18, 6, 30), '07:00'), '2026-12-17', 'a 07:00 unit is still on yesterday at 06:30');

    const w = (start, end, dayStart = '06:00') => time.shiftWindow('2026-12-17', start, end, dayStart);
    assert.deepEqual(w('06:00', '14:00'), { startAt: at(2026, 12, 17, 6), endAt: at(2026, 12, 17, 14) });
    assert.deepEqual(w('22:00', '06:00'), { startAt: at(2026, 12, 17, 22), endAt: at(2026, 12, 18, 6) });
    assert.deepEqual(w('22:00', '08:00'), { startAt: at(2026, 12, 17, 22), endAt: at(2026, 12, 18, 8) }, 'runs past the next day start');
    assert.deepEqual(w('00:00', '06:00'), { startAt: at(2026, 12, 18, 0), endAt: at(2026, 12, 18, 6) }, 'after midnight is the next morning');
    assert.deepEqual(w('06:00', '06:00'), { startAt: at(2026, 12, 17, 6), endAt: at(2026, 12, 18, 6) }, 'a full 24 hours');
    assert.deepEqual(w('06:30', '07:00', '07:00'), { startAt: at(2026, 12, 18, 6, 30), endAt: at(2026, 12, 18, 7) },
        'on a 07:00 unit, 06:30 is the end of the day, not the start');
});

test('a unit whose day starts at 07:00 keeps its overnight crew until 07:00', async (t) => {
    const { board, unit, tpl, unitId: six } = await setup(t);
    const seven = await unit('P2', '07:00');
    for (const [id, times] of [[six, ['06:00', '14:00', '22:00']], [seven, ['07:00', '15:00', '23:00']]]) {
        for (const [i, s] of times.entries()) await tpl(id, 127, s, times[(i + 1) % 3], 1, null, i);
    }
    const nightOf = async (id, person) => {
        const slots = (await board.getBoard('2026-12-17')).units.find((u) => u.id === id).slots;
        await board.updateSlot('2026-12-17', id, slots[2].key, { person });
    };
    await nightOf(six, 'Night, Six');
    await nightOf(seven, 'Night, Seven');

    const live = async (hh, mm) => Object.fromEntries((await board.getLiveBoard({ now: at(2026, 12, 18, hh, mm) })).units
        .map((u) => [u.name, { date: u.date, people: u.slots.map((s) => s.person).filter(Boolean) }]));

    assert.deepEqual(await live(5, 30), {
        P1: { date: '2026-12-17', people: ['Night, Six'] }, P2: { date: '2026-12-17', people: ['Night, Seven'] },
    });
    assert.deepEqual(await live(6, 30), {
        P1: { date: '2026-12-18', people: [] }, P2: { date: '2026-12-17', people: ['Night, Seven'] },
    }, 'at 06:30 the 06:00 unit has moved on and the 07:00 unit has not');
    assert.deepEqual(await live(7, 0), {
        P1: { date: '2026-12-18', people: [] }, P2: { date: '2026-12-18', people: [] },
    });

    const b = await board.getLiveBoard({ now: at(2026, 12, 18, 6, 30) });
    assert.equal(b.refreshAt, at(2026, 12, 18, 7), 'screens are told when the next change is due');
    assert.notEqual(await board.liveSignature(at(2026, 12, 18, 6, 30)), await board.liveSignature(at(2026, 12, 18, 7, 0)));
    assert.equal(await board.earliestLiveDate(null, at(2026, 12, 18, 6, 30)), '2026-12-17');
});

test('a shift still running when the day rolls over stays on the board until it ends', async (t) => {
    const { board, unitId, tpl } = await setup(t);
    await tpl(unitId, 127, '06:00', '16:00', 1, null, 0);
    await tpl(unitId, 127, '22:00', '08:00', 1, null, 1);
    const night = (await board.getBoard('2026-12-17')).units[0].slots[1];
    await board.updateSlot('2026-12-17', unitId, night.key, { person: 'Hughes, Drew' });

    let u = (await board.getLiveBoard({ now: at(2026, 12, 18, 6, 30) })).units[0];
    assert.equal(u.date, '2026-12-18');
    assert.deepEqual(u.slots.map((s) => [s.start, s.end, s.person, Boolean(s.carry)]), [
        ['22:00', '08:00', 'Hughes, Drew', true], ['06:00', '16:00', null, false], ['22:00', '08:00', null, false],
    ]);
    assert.equal((await board.getLiveBoard({ now: at(2026, 12, 18, 6, 30) })).refreshAt, at(2026, 12, 18, 8));
    u = (await board.getLiveBoard({ now: at(2026, 12, 18, 8, 0) })).units[0];
    assert.deepEqual(u.slots.map((s) => s.person), [null, null], 'gone once the shift is over');

    // A unit that was down yesterday has nothing to carry over.
    await board.updateUnitDay('2026-12-17', unitId, { status: 'down' });
    assert.equal((await board.getLiveBoard({ now: at(2026, 12, 18, 6, 30) })).units[0].slots.length, 2);
});

test('one crew member on 12-hour shifts beside one on 8-hour shifts', async (t) => {
    const { board, unitId, tpl } = await setup(t);
    await tpl(unitId, WEEKDAYS, '07:00', '19:00', 2, [
        [{ start: '07:00', end: '19:00' }, { start: '19:00', end: '07:00' }],
        [{ start: '07:00', end: '15:00' }, { start: '15:00', end: '23:00' }, { start: '23:00', end: '07:00' }],
    ]);
    await tpl(unitId, WEEKEND, '07:00', '19:00', 2, [null, { start: '09:00', end: '19:00' }], 1);
    assert.deepEqual(await day(board, MON),
        ['07:00-15:00:OPEN', '07:00-19:00:OPEN', '15:00-23:00:OPEN', '19:00-07:00:OPEN', '23:00-07:00:OPEN']);
    assert.deepEqual(await day(board, SAT), ['07:00-19:00:OPEN', '09:00-19:00:OPEN'], 'one start and end per member still works');

    // Each of a member's shifts is a seat of its own, with its own key.
    const slots = (await board.getBoard(MON)).units[0].slots;
    assert.equal(new Set(slots.map((s) => s.key)).size, 5);
    await board.updateSlot(MON, unitId, slots[2].key, { person: 'Chen, Morgan' });
    await board.updateSlot(MON, unitId, slots[3].key, { person: 'Rivera, Alex' });
    assert.deepEqual(await day(board, MON),
        ['07:00-15:00:OPEN', '07:00-19:00:OPEN', '15:00-23:00:Chen, Morgan', '19:00-07:00:Rivera, Alex', '23:00-07:00:OPEN']);

    // 06:30 the next morning (the day began at 06:00): both overnight shifts are still on.
    const live = (await board.getLiveBoard({ now: at(2026, 12, 15, 6, 30) })).units[0].slots;
    assert.deepEqual(live.filter((s) => s.carry).map((s) => `${s.start}-${s.end}:${s.person || 'OPEN'}`),
        ['19:00-07:00:Rivera, Alex', '23:00-07:00:OPEN']);
});

test('a screen also gets the first shift of each unit\'s next day', async (t) => {
    const { db, board, unitId, tpl } = await setup(t);
    // Weekdays: two members start at 06:00 (one works a longer day), then two more shifts.
    await tpl(unitId, WEEKDAYS, '06:00', '14:00', 2, [null, { start: '06:00', end: '18:00' }], 0);
    await tpl(unitId, WEEKDAYS, '14:00', '22:00', 1, null, 1);
    await tpl(unitId, WEEKDAYS, '22:00', '06:00', 1, null, 2);
    await tpl(unitId, WEEKEND, '08:00', '20:00', 1, null, 3);
    const next = async (...when) => (await board.getLiveBoard({ now: at(...when) })).units[0].nextSlots
        .map((s) => `${s.start}-${s.end}:${s.person || 'OPEN'}`);

    // Thursday noon: Friday's 06:00 starters, and only them.
    assert.deepEqual(await next(2026, 12, 17, 12), ['06:00-14:00:OPEN', '06:00-18:00:OPEN']);
    const friday = (await board.getBoard('2026-12-18')).units[0].slots;
    await board.updateSlot('2026-12-18', unitId, friday[0].key, { person: 'Chen, Morgan' });
    assert.deepEqual(await next(2026, 12, 17, 12), ['06:00-14:00:Chen, Morgan', '06:00-18:00:OPEN'], 'a name put in for tomorrow shows');

    // Today's own shifts are unchanged, and the next one is marked and timed on its real day.
    const u = (await board.getLiveBoard({ now: at(2026, 12, 18, 23) })).units[0];
    assert.equal(u.slots.length, 4);
    assert.deepEqual(u.nextSlots.map((s) => [s.start, s.next, s.startAt]), [['08:00', true, at(2026, 12, 19, 8)]]);
    // Before 06:00 on Saturday the unit is still on Friday's board, so Saturday is still "next".
    assert.deepEqual(await next(2026, 12, 19, 5, 30), ['08:00-20:00:OPEN']);
    assert.deepEqual(await next(2026, 12, 19, 6, 30), ['08:00-20:00:OPEN'], 'then Sunday is');

    // Nothing to show for a day the unit is down.
    await board.updateUnitDay('2026-12-19', unitId, { status: 'down' });
    assert.deepEqual(await next(2026, 12, 18, 23), []);

    // A unit put up for single days has a next shift only if it is put up for that day too.
    const spare = (await db.run('INSERT INTO units (name, kind, active) VALUES (?, ?, FALSE) RETURNING id', 'P9', 'als')).rows[0].id;
    await db.run('INSERT INTO shift_templates (unit_id, days, start_time, end_time, seats) VALUES (?, 127, ?, ?, 1)', spare, '07:00', '19:00');
    const spareNext = async () => (await board.getLiveBoard({ now: at(2026, 12, 14, 12) })).units.find((x) => x.id === spare).nextSlots.length;
    await board.showUnit(MON, spare);
    assert.equal(await spareNext(), 0);
    await board.showUnit('2026-12-15', spare);
    assert.equal(await spareNext(), 1);
});

test('a unit put up for one day shows that day, and stays while its overnight shift runs', async (t) => {
    const { db, board, unitId, tpl } = await setup(t);
    await tpl(unitId, 127, '06:00', '18:00', 1);
    const spare = (await db.run('INSERT INTO units (name, kind, active) VALUES (?, ?, FALSE) RETURNING id', 'P9', 'als')).rows[0].id;
    await db.run('INSERT INTO shift_templates (unit_id, days, start_time, end_time, seats) VALUES (?, 127, ?, ?, 1)', spare, '20:00', '08:00');
    const live = async (...when) => (await board.getLiveBoard({ now: at(...when) })).units
        .map((u) => `${u.name}@${u.date}: ${u.slots.map((s) => `${s.start}-${s.end}${s.carry ? ' carried' : ''}`).join(', ')}`);

    assert.deepEqual(await live(2026, 12, 14, 12), ['P1@2026-12-14: 06:00-18:00']);
    await board.showUnit(MON, spare);
    assert.deepEqual(await live(2026, 12, 14, 12), ['P1@2026-12-14: 06:00-18:00', 'P9@2026-12-14: 20:00-08:00'],
        'yesterday\'s standard overnight shift is not carried in: the unit was not up yesterday');
    // After the day rolls over at 06:00 it is not up for Tuesday, but its crew is on until 08:00.
    assert.deepEqual(await live(2026, 12, 15, 7), ['P1@2026-12-15: 06:00-18:00', 'P9@2026-12-14: 20:00-08:00 carried']);
    assert.deepEqual(await live(2026, 12, 15, 9), ['P1@2026-12-15: 06:00-18:00']);

    const detail = await board.addOneOffUnit('2026-12-16', { name: 'Detail 1' });
    await board.addSlot('2026-12-16', detail.id, { start: '10:00', end: '14:00', person: 'Rivera, Alex' });
    assert.deepEqual(await live(2026, 12, 15, 12), ['P1@2026-12-15: 06:00-18:00']);
    assert.deepEqual(await live(2026, 12, 16, 12), ['P1@2026-12-16: 06:00-18:00', 'Detail 1@2026-12-16: 10:00-14:00']);
    assert.deepEqual(await live(2026, 12, 17, 12), ['P1@2026-12-17: 06:00-18:00']);
    await assert.rejects(board.addSlot('2026-12-17', detail.id, { start: '10:00', end: '14:00' }), /Unit not found/);
});

test('saved names are matched to what is typed, even from a long list', async () => {
    const { matchNames } = await import('../public/js/common.mjs');
    const people = ['Rivera, Alex', 'Chen, Morgan', 'Okafor, Sam', 'Alexander, Kim', 'Morgan, Riley', 'Samuels, Ali',
        ...Array.from({ length: 200 }, (_, i) => `Filler${i}, Person`)];
    assert.deepEqual(matchNames(people, 'al'), ['Rivera, Alex', 'Alexander, Kim', 'Samuels, Ali'], 'last or first name starting with it');
    assert.deepEqual(matchNames(people, 'MORG'), ['Chen, Morgan', 'Morgan, Riley']);
    assert.deepEqual(matchNames(people, 'ive'), ['Rivera, Alex'], 'then names that contain it');
    assert.deepEqual(matchNames(people, 'okafor, sam'), [], 'a name typed in full is not offered again');
    assert.deepEqual(matchNames(people, 'zzz'), []);
    assert.equal(matchNames(people, '').length, 50, 'nothing typed: the most used, capped');
    assert.equal(matchNames(people, '')[0], 'Rivera, Alex');
    assert.equal(matchNames(people, 'filler').length, 50);
    assert.deepEqual(matchNames(people, 'filler19'), ['Filler19, Person', 'Filler190, Person', 'Filler191, Person', 'Filler192, Person',
        'Filler193, Person', 'Filler194, Person', 'Filler195, Person', 'Filler196, Person', 'Filler197, Person', 'Filler198, Person', 'Filler199, Person']);
});

test('screens show agency-wide notes plus the notes for their own station', async (t) => {
    const { db, board } = await setup(t);
    const loc = async (name) => (await db.run('INSERT INTO locations (name) VALUES (?) RETURNING id', name)).rows[0].id;
    const [main, wells] = [await loc('Main St'), await loc('Wells St')];
    const note = (body, locationId, start = null, end = null) => db.run(
        'INSERT INTO announcements (body, location_id, start_date, end_date) VALUES (?, ?, ?, ?)', body, locationId, start, end);
    await note('Main St bay door is stuck', main);
    await note('Staff meeting Tuesday', null);
    await note('Wells St water is off', wells);
    await note('Old news', null, null, '2026-12-01');
    const now = at(2026, 12, 18, 10);
    const notes = async (locationId) => (await board.getLiveBoard({ locationId, now })).announcements.map((a) => `${a.scope}:${a.body}`);
    assert.deepEqual(await notes(main), ['agency:Staff meeting Tuesday', 'station:Main St bay door is stuck']);
    assert.deepEqual(await notes(wells), ['agency:Staff meeting Tuesday', 'station:Wells St water is off']);
    assert.deepEqual(await notes(null), ['agency:Staff meeting Tuesday'], 'a screen with no station gets agency notes only');
});

test('a schedule feed answer becomes read-only slots, without phone numbers', () => {
    const body = {
        groups: [
            { groupName: 'Backup', priority: 2, startTime: '2026-12-18T12:00:00.000Z', endTime: '2026-12-19T12:00:59.000Z',
                recipients: [{ firstName: 'Riley', lastName: 'Patel', number: '+15085550100' }] },
            { groupName: 'Medical Director', priority: 1, startTime: '2026-12-18T12:00:00.000Z', endTime: '2026-12-19T12:00:59.000Z',
                recipients: [{ firstName: 'Noor', lastName: 'Ibrahim', number: '+15085550101' }, { firstName: 'Cher', lastName: '', number: '' }] },
        ],
        hash: 'abc',
    };
    const all = feedService.parse(body, null);
    assert.deepEqual(all.map((s) => `${s.label}:${s.person}`), ['Medical Director:Ibrahim, Noor', 'Medical Director:Cher', 'Backup:Patel, Riley']);
    assert.equal(all[0].endAt, Date.parse('2026-12-19T12:00:00.000Z'), 'the end is rounded down to the minute');
    assert.ok(!JSON.stringify(all).includes('5085550'), 'phone numbers are dropped');
    const one = feedService.parse(body, ' medical director ');
    assert.deepEqual(one.map((s) => `${s.label}:${s.person}`), ['null:Ibrahim, Noor', 'null:Cher'], 'one group needs no label');
    assert.throws(() => feedService.parse({ nope: true }, null), /unexpected response/);
});

test('automatic dark mode follows sunset and sunrise at the configured location', async (t) => {
    const { settings } = await setup(t); // Worcester, MA by default
    const sun = sunService(settings, { beforeSunsetMinutes: 15, afterSunriseMinutes: 15 });
    const utc = (h, m = 0) => Date.UTC(2026, 11, 18, h, m);
    // On 18 Dec 2026 in Worcester the sun rises about 12:11 UTC and sets about 21:16 UTC.
    assert.equal(sun.schedule(utc(17)).dark, false, 'midday is light');
    assert.equal(sun.schedule(utc(20, 45)).dark, false, 'half an hour before sunset is still light');
    assert.equal(sun.schedule(utc(21, 10)).dark, true, 'dark from 15 minutes before sunset');
    assert.equal(sun.schedule(utc(12, 15)).dark, true, 'still dark just after sunrise');
    assert.equal(sun.schedule(utc(12, 35)).dark, false, 'light 15 minutes after sunrise');
    const s = sun.schedule(utc(17));
    assert.equal(s.changes[0].dark, true);
    assert.ok(Math.abs(s.changes[0].at - utc(21, 1)) < 10 * 60000, 'next switch is about 15 minutes before sunset');
    assert.equal(s.changes[1].dark, false);

    await settings.update({ weather_lat: '', weather_lon: '' });
    const noon = new Date(2026, 11, 18, 12).getTime();
    assert.equal(sun.schedule(noon).dark, false);
    assert.equal(sun.schedule(new Date(2026, 11, 18, 20).getTime()).dark, true, 'with no location: dark 19:00 to 07:00');
});

test('shifts that start together are listed by when they end, soonest first', async (t) => {
    const { board, unitId, tpl } = await setup(t);
    // Entered longest first, and one that runs past midnight: the order shown does not
    // depend on the order they were set up in.
    await tpl(unitId, 127, '18:00', '06:00', 1);
    await tpl(unitId, 127, '18:00', '02:00', 1, null, 1);
    await tpl(unitId, 127, '18:00', '22:00', 1, null, 2);
    await tpl(unitId, 127, '06:00', '18:00', 2, [null, { start: '06:00', end: '10:00' }], 3);
    assert.deepEqual(await day(board, MON),
        ['06:00-10:00:OPEN', '06:00-18:00:OPEN', '18:00-22:00:OPEN', '18:00-02:00:OPEN', '18:00-06:00:OPEN']);

    // The same holds once people are on them and for a seat added for one day.
    const slots = (await board.getBoard(MON)).units[0].slots;
    await board.updateSlot(MON, unitId, slots[1].key, { person: 'Rivera, Alex' });
    await board.updateSlot(MON, unitId, slots[0].key, { person: 'Chen, Morgan' });
    await board.addSlot(MON, unitId, { start: '06:00', end: '08:00', person: 'Okafor, Sam' });
    assert.deepEqual((await day(board, MON)).slice(0, 3), ['06:00-08:00:Okafor, Sam', '06:00-10:00:Chen, Morgan', '06:00-18:00:Rivera, Alex']);
    // What a screen is sent is in that order too.
    const live = (await board.getLiveBoard({ now: at(2026, 12, 14, 7) })).units[0].slots;
    assert.deepEqual(live.slice(0, 3).map((s) => `${s.start}-${s.end}`), ['06:00-08:00', '06:00-10:00', '06:00-18:00']);
});
