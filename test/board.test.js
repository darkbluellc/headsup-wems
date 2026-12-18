'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dbLib = require('../src/db');
const settingsService = require('../src/services/settings');
const boardService = require('../src/services/board');
const time = require('../src/time');

function setup() {
    const db = dbLib.open(':memory:');
    const board = boardService(db, settingsService(db));
    const unitId = db.prepare("INSERT INTO units (name, kind) VALUES ('P1', 'als')").run().lastInsertRowid;
    const tpl = db.prepare('INSERT INTO shift_templates (unit_id, days, start_time, end_time, seats, seat_times, sort) VALUES (?, ?, ?, ?, ?, ?, ?)');
    return { db, board, unitId, tpl };
}

const MON = '2026-12-14'; // a Monday
const SAT = '2026-12-19';
const WEEKDAYS = 62; // Mon-Fri
const WEEKEND = 65; // Sun + Sat
const brief = (b) => b.units[0].slots.map((s) => `${s.start}-${s.end}:${s.person || 'OPEN'}`);

test('standard shifts depend on the day of the week', () => {
    const { board, unitId, tpl } = setup();
    tpl.run(unitId, WEEKDAYS, '06:00', '14:00', 2, null, 0);
    tpl.run(unitId, WEEKEND, '08:00', '20:00', 1, null, 1);
    assert.deepEqual(brief(board.getBoard(MON)), ['06:00-14:00:OPEN', '06:00-14:00:OPEN']);
    assert.deepEqual(brief(board.getBoard(SAT)), ['08:00-20:00:OPEN']);
});

test('seats can have their own times, and overnight shifts sort after day shifts', () => {
    const { board, unitId, tpl } = setup();
    tpl.run(unitId, 127, '22:00', '06:00', 1, null, 0);
    tpl.run(unitId, 127, '14:00', '22:00', 2, JSON.stringify([null, { start: '14:00', end: '18:00' }]), 1);
    tpl.run(unitId, 127, '02:00', '06:00', 1, null, 2); // before the 06:00 rollover: belongs at the end
    assert.deepEqual(brief(board.getBoard(MON)), ['14:00-22:00:OPEN', '14:00-18:00:OPEN', '22:00-06:00:OPEN', '02:00-06:00:OPEN']);
});

test('editing one day copies the standard shifts for that day only', () => {
    const { db, board, unitId, tpl } = setup();
    tpl.run(unitId, 127, '06:00', '14:00', 2, null, 0);
    const first = board.getBoard(MON).units[0].slots[0];
    board.updateSlot(MON, unitId, first.key, { person: '  Smith,   Jim ' });
    assert.deepEqual(brief(board.getBoard(MON)), ['06:00-14:00:Smith, Jim', '06:00-14:00:OPEN']);
    assert.deepEqual(brief(board.getBoard(time.addDays(MON, 1))), ['06:00-14:00:OPEN', '06:00-14:00:OPEN'], 'other days are untouched');

    // A client still holding the pre-edit key for the second seat can still edit it.
    board.updateSlot(MON, unitId, 't1s1', { person: 'Burke, Aaron', end: '12:00' });
    assert.deepEqual(brief(board.getBoard(MON)), ['06:00-14:00:Smith, Jim', '06:00-12:00:Burke, Aaron']);

    // Changing the standard later does not rewrite a day someone already edited...
    db.prepare("UPDATE shift_templates SET start_time = '07:00', end_time = '15:00'").run();
    assert.deepEqual(brief(board.getBoard(MON)), ['06:00-14:00:Smith, Jim', '06:00-12:00:Burke, Aaron']);
    // ...until that day is reset.
    board.resetUnitDay(MON, unitId);
    assert.deepEqual(brief(board.getBoard(MON)), ['07:00-15:00:OPEN', '07:00-15:00:OPEN']);
});

test('slots can be added and removed, and a unit can be marked down with a vehicle swap and note', () => {
    const { db, board, unitId, tpl } = setup();
    tpl.run(unitId, 127, '06:00', '14:00', 1, null, 0);
    board.addSlot(MON, unitId, { start: '18:00', end: '22:00', person: 'Howe, Alex' });
    let b = board.getBoard(MON);
    assert.deepEqual(brief(b), ['06:00-14:00:OPEN', '18:00-22:00:Howe, Alex']);
    board.removeSlot(MON, unitId, b.units[0].slots[0].key);
    assert.deepEqual(brief(board.getBoard(MON)), ['18:00-22:00:Howe, Alex']);

    const vehicleId = db.prepare("INSERT INTO vehicles (number) VALUES ('2664')").run().lastInsertRowid;
    board.updateUnitDay(MON, unitId, { status: 'down', vehicleId, note: 'Bacc 9a-5p' });
    b = board.getBoard(MON);
    assert.equal(b.units[0].status, 'down');
    assert.equal(b.units[0].vehicle.number, '2664');
    assert.equal(b.units[0].note, 'Bacc 9a-5p');
    assert.equal(board.getBoard(SAT).units[0].status, 'in_service');
    assert.throws(() => board.updateSlot(MON, unitId, '99999', { person: 'X' }), /changed/);
    assert.throws(() => board.addSlot(MON, unitId, { start: '25:00', end: '06:00' }), /HH:MM/);
});

test('names put on the board are saved to the roster, most used first', () => {
    const { board, unitId, tpl } = setup();
    tpl.run(unitId, 127, '06:00', '14:00', 2, null, 0);
    const [a, b] = board.getBoard(MON).units[0].slots;
    board.updateSlot(MON, unitId, a.key, { person: 'Ward, Rebecca' });
    board.updateSlot(MON, unitId, b.key, { person: 'Howe, Alex' });
    board.updateSlot(MON, unitId, b.key, { end: '12:00' }); // not a new use of the name
    board.updateSlot(SAT, unitId, board.getBoard(SAT).units[0].slots[0].key, { person: 'howe, alex' }); // same person, different case
    assert.deepEqual(board.roster(), ['Howe, Alex', 'Ward, Rebecca']);
});

test('the board day rolls over at the configured time', () => {
    assert.equal(time.boardDate(new Date(2026, 11, 18, 5, 59), '06:00'), '2026-12-17');
    assert.equal(time.boardDate(new Date(2026, 11, 18, 6, 0), '06:00'), '2026-12-18');
    assert.equal(time.boardDate(new Date(2027, 0, 1, 2, 0), '06:00'), '2026-12-31');
});
