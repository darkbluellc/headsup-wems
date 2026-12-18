'use strict';

// Fills an empty database with the units, vehicles and standard shifts from the original
// wireframe, plus one location and one screen, so there is something to look at:
//   npm run seed:demo
try {
    process.loadEnvFile();
} catch {
    // no .env
}
const path = require('path');
const config = require('../src/config');
const dbLib = require('../src/db');
const screenService = require('../src/services/screens');

const db = dbLib.open(path.join(config.dataDir, 'headsup.db'));
if (db.prepare('SELECT COUNT(*) AS n FROM units').get().n > 0) {
    console.log('The database already has units; nothing to do.');
    process.exit(0);
}

const ALL = 127;
const shifts = {
    day3x8at6: [['06:00', '14:00'], ['14:00', '22:00'], ['22:00', '06:00']],
    day3x8at7: [['07:00', '15:00'], ['15:00', '23:00'], ['23:00', '07:00']],
    two12: [['06:00', '18:00'], ['18:00', '06:00']],
};
const sections = [
    ['Command & special', [
        ['Captain', 'command', 'ALS 1', 1, [['06:00', '16:00'], ['14:00', '00:00'], ['22:00', '08:00']]],
        ['Lieutenant', 'command', 'ALS 4', 1, shifts.two12],
        ['Sierra', 'command', 'ALS 2', 1, shifts.two12],
        ['Medical Director', 'command', null, 1, [['06:00', '06:00']]],
        ['MIH', 'other', null, 1, [['07:00', '15:00'], ['08:00', '13:00'], ['17:00', '01:00'], ['23:00', '07:00']]],
        ['Pavilion', 'other', null, 2, shifts.day3x8at7],
    ]],
    ['Ambulances', [
        ['A11', 'bls', '2668', 2, shifts.day3x8at6],
        ['A12', 'bls', '26610', 2, shifts.day3x8at6],
        ['P1', 'als', '26613', 2, shifts.day3x8at6],
        ['P2', 'als', '2669', 2, shifts.day3x8at7],
        ['P3', 'als', '26612', 2, shifts.day3x8at6.slice(0, 2)],
        ['P4', 'als', '2660', 2, shifts.day3x8at7.slice(0, 2)],
        ['P5', 'als', '2664', 2, shifts.day3x8at7],
        ['P6', 'als', '2661', 2, shifts.day3x8at7],
        ['P7', 'als', '26611', 2, shifts.day3x8at7],
    ]],
];

db.transaction(() => {
    const vehicle = db.prepare('INSERT INTO vehicles (number) VALUES (?)');
    const unit = db.prepare('INSERT INTO units (name, kind, section_id, sort, default_vehicle_id) VALUES (?, ?, ?, ?, ?)');
    const tpl = db.prepare('INSERT INTO shift_templates (unit_id, days, start_time, end_time, seats, sort) VALUES (?, ?, ?, ?, ?, ?)');
    let sort = 0;
    sections.forEach(([name, units], si) => {
        const sectionId = db.prepare('INSERT INTO sections (name, sort) VALUES (?, ?)').run(name, si).lastInsertRowid;
        for (const [uname, kind, veh, seats, times] of units) {
            const vehicleId = veh ? vehicle.run(veh).lastInsertRowid : null;
            const unitId = unit.run(uname, kind, sectionId, sort++, vehicleId).lastInsertRowid;
            times.forEach(([s, e], i) => tpl.run(unitId, ALL, s, e, seats, i));
        }
    });
    db.prepare("INSERT INTO locations (name) VALUES ('Main Street Station')").run();
})();

const loc = db.prepare('SELECT id FROM locations LIMIT 1').get();
const screen = screenService(db).create({ name: 'Main Street day room', locationId: loc.id });
const base = config.publicUrl || `http://localhost:${config.port}`;
console.log('Demo data created.');
console.log(`Screen URL: ${base}/s/${screen.token}`);
