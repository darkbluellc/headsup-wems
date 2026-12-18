'use strict';

// Fills an empty database with the units, vehicles and standard shifts from the original
// wireframe, plus one location and one screen, so there is something to look at:
//   npm run seed:demo
try {
    process.loadEnvFile();
} catch {
    // no .env
}
const config = require('../src/config');
const dbLib = require('../src/db');
const screenService = require('../src/services/screens');

const ALL = 127;
const shifts = {
    day3x8at6: [['06:00', '14:00'], ['14:00', '22:00'], ['22:00', '06:00']],
    day3x8at7: [['07:00', '15:00'], ['15:00', '23:00'], ['23:00', '07:00']],
    two12: [['06:00', '18:00'], ['18:00', '06:00']],
};
// [name, type, vehicle, crew size, shifts, day start (blank = agency default 06:00)]
const sections = [
    ['Command & special', [
        ['Captain', 'command', 'ALS 1', 1, [['06:00', '16:00'], ['14:00', '00:00'], ['22:00', '08:00']]],
        ['Lieutenant', 'command', 'ALS 4', 1, shifts.two12],
        ['Sierra', 'command', 'ALS 2', 1, shifts.two12],
        ['MIH', 'other', null, 1, [['07:00', '15:00'], ['08:00', '13:00'], ['17:00', '01:00'], ['23:00', '07:00']], '07:00'],
        ['Pavilion', 'other', null, 2, shifts.day3x8at7, '07:00'],
    ]],
    ['Ambulances', [
        ['A11', 'bls', '2668', 2, shifts.day3x8at6],
        ['A12', 'bls', '26610', 2, shifts.day3x8at7, '07:00'],
        ['P1', 'als', '26613', 2, shifts.day3x8at6],
        ['P2', 'als', '2669', 2, shifts.day3x8at7, '07:00'],
        ['P3', 'als', '26612', 2, shifts.day3x8at6.slice(0, 2)],
        ['P4', 'als', '2660', 2, shifts.day3x8at7.slice(0, 2), '07:00'],
        ['P5', 'als', '2664', 2, shifts.day3x8at7, '07:00'],
        ['P6', 'als', '2661', 2, shifts.day3x8at7, '07:00'],
        ['P7', 'als', '26611', 2, shifts.day3x8at7, '07:00'],
    ]],
];

async function main() {
    const db = await dbLib.open(config.databaseUrl);
    try {
        if ((await db.get('SELECT COUNT(*) AS n FROM units')).n > 0) {
            console.log('The database already has units; nothing to do.');
            return;
        }
        const id = async (sql, ...params) => (await db.run(`${sql} RETURNING id`, ...params)).rows[0].id;
        const locationId = await db.tx(async () => {
            let sort = 0;
            for (const [si, [name, units]] of sections.entries()) {
                const sectionId = await id('INSERT INTO sections (name, sort) VALUES (?, ?)', name, si);
                for (const [uname, kind, veh, seats, times, dayStart = null] of units) {
                    const vehicleId = veh ? await id('INSERT INTO vehicles (number) VALUES (?)', veh) : null;
                    const unitId = await id('INSERT INTO units (name, kind, section_id, sort, default_vehicle_id, day_start) VALUES (?, ?, ?, ?, ?, ?)',
                        uname, kind, sectionId, sort++, vehicleId, dayStart);
                    for (const [i, [s, e]] of times.entries()) {
                        await db.run('INSERT INTO shift_templates (unit_id, days, start_time, end_time, seats, sort) VALUES (?, ?, ?, ?, ?, ?)',
                            unitId, ALL, s, e, seats, i);
                    }
                }
            }
            return id("INSERT INTO locations (name) VALUES ('Main Street Station')");
        });
        const screen = await screenService(db).create({ name: 'Main Street day room', locationId });
        const base = config.publicUrl || `http://localhost:${config.port}`;
        console.log('Demo data created.');
        console.log(`Screen URL: ${base}/s/${screen.token}`);
    } finally {
        await db.close();
    }
}

main().catch((err) => {
    console.error(err.message);
    process.exit(1);
});
