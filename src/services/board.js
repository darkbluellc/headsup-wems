'use strict';

const { weekday, minutes, isTime } = require('../time');

class BoardError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function cleanPerson(p) {
    if (p === null || p === undefined) return null;
    const s = String(p).replace(/\s+/g, ' ').trim().slice(0, 80);
    return s || null;
}

function parseSeatTimes(json) {
    if (!json) return null;
    try {
        const arr = JSON.parse(json);
        return Array.isArray(arr) ? arr : null;
    } catch {
        return null;
    }
}

module.exports = function boardService(db, settings) {
    const q = {
        units: db.prepare(`SELECT u.*, v.number AS default_vehicle_number
                           FROM units u LEFT JOIN vehicles v ON v.id = u.default_vehicle_id
                           WHERE u.active = 1`),
        unit: db.prepare('SELECT * FROM units WHERE id = ?'),
        sections: db.prepare('SELECT * FROM sections ORDER BY sort, id'),
        templates: db.prepare('SELECT * FROM shift_templates ORDER BY sort, start_time, id'),
        templatesForUnit: db.prepare('SELECT * FROM shift_templates WHERE unit_id = ? ORDER BY sort, start_time, id'),
        dayUnits: db.prepare(`SELECT d.*, v.number AS vehicle_number FROM day_units d
                              LEFT JOIN vehicles v ON v.id = d.vehicle_id WHERE d.date = ?`),
        dayUnit: db.prepare('SELECT * FROM day_units WHERE date = ? AND unit_id = ?'),
        daySlots: db.prepare('SELECT * FROM day_slots WHERE date = ? ORDER BY sort, id'),
        daySlotsForUnit: db.prepare('SELECT * FROM day_slots WHERE date = ? AND unit_id = ? ORDER BY sort, id'),
        slot: db.prepare('SELECT * FROM day_slots WHERE id = ?'),
        announcements: db.prepare(`SELECT id, body FROM announcements
                                   WHERE (start_date IS NULL OR start_date <= ?) AND (end_date IS NULL OR end_date >= ?)
                                   ORDER BY sort, id`),
        upsertDayUnit: db.prepare(`INSERT INTO day_units (date, unit_id) VALUES (?, ?)
                                   ON CONFLICT (date, unit_id) DO NOTHING`),
        insertSlot: db.prepare(`INSERT INTO day_slots (date, unit_id, start_time, end_time, person, sort, origin_key)
                                VALUES (?, ?, ?, ?, ?, ?, ?)`),
        slotByOrigin: db.prepare('SELECT * FROM day_slots WHERE date = ? AND unit_id = ? AND origin_key = ?'),
        vehicle: db.prepare('SELECT * FROM vehicles WHERE id = ?'),
    };

    // Sort key that puts times just after the rollover first and overnight times last.
    function order(start) {
        return (minutes(start) - minutes(settings.get('board_rollover')) + 1440) % 1440;
    }

    function templateSlots(templates, dateStr) {
        const bit = 1 << weekday(dateStr);
        const out = [];
        for (const t of templates) {
            if (!(t.days & bit)) continue;
            const seatTimes = parseSeatTimes(t.seat_times);
            for (let i = 0; i < t.seats; i++) {
                const st = seatTimes && seatTimes[i];
                const custom = st && isTime(st.start) && isTime(st.end);
                out.push({
                    key: `t${t.id}s${i}`,
                    start: custom ? st.start : t.start_time,
                    end: custom ? st.end : t.end_time,
                    person: null,
                });
            }
        }
        return out;
    }

    function sortSlots(slots) {
        // Stable sort by start time; ties keep template/insertion order.
        return slots
            .map((s, i) => ({ s, i }))
            .sort((a, b) => order(a.s.start) - order(b.s.start) || a.i - b.i)
            .map((x) => x.s);
    }

    function getBoard(dateStr, { unitIds = null } = {}) {
        const allow = unitIds ? new Set(unitIds) : null;
        const units = q.units.all().filter((u) => !allow || allow.has(u.id));
        const templates = q.templates.all();
        const dayUnits = new Map(q.dayUnits.all(dateStr).map((d) => [d.unit_id, d]));
        const slotsByUnit = new Map();
        for (const s of q.daySlots.all(dateStr)) {
            if (!slotsByUnit.has(s.unit_id)) slotsByUnit.set(s.unit_id, []);
            slotsByUnit.get(s.unit_id).push({ key: String(s.id), start: s.start_time, end: s.end_time, person: s.person });
        }
        const sections = q.sections.all();
        const sectionOrder = new Map(sections.map((s, i) => [s.id, i]));

        const out = units.map((u) => {
            const d = dayUnits.get(u.id);
            const slots = d && d.materialized
                ? slotsByUnit.get(u.id) || []
                : templateSlots(templates.filter((t) => t.unit_id === u.id), dateStr);
            const vehicle = d && d.vehicle_id
                ? { id: d.vehicle_id, number: d.vehicle_number }
                : (u.default_vehicle_id ? { id: u.default_vehicle_id, number: u.default_vehicle_number } : null);
            return {
                id: u.id,
                name: u.name,
                kind: u.kind,
                sectionId: u.section_id,
                sort: u.sort,
                vehicle,
                vehicleOverridden: Boolean(d && d.vehicle_id),
                status: d ? d.status : 'in_service',
                note: d ? d.note : '',
                materialized: Boolean(d && d.materialized),
                slots: sortSlots(slots),
            };
        });
        out.sort((a, b) => {
            const sa = a.sectionId == null ? Infinity : sectionOrder.get(a.sectionId) ?? Infinity;
            const sb = b.sectionId == null ? Infinity : sectionOrder.get(b.sectionId) ?? Infinity;
            return sa - sb || a.sort - b.sort || a.name.localeCompare(b.name, undefined, { numeric: true });
        });

        return {
            date: dateStr,
            weekday: weekday(dateStr),
            rollover: settings.get('board_rollover'),
            sections: sections.map((s) => ({ id: s.id, name: s.name })),
            units: out,
            announcements: q.announcements.all(dateStr, dateStr),
        };
    }

    function requireUnit(unitId) {
        const u = q.unit.get(unitId);
        if (!u || !u.active) throw new BoardError(404, 'Unit not found');
        return u;
    }

    // Copies the template slots for (date, unit) into day_slots so they can be edited. Each
    // row remembers the template slot key it came from, so a client still holding that key
    // (it loaded the board just before someone else's edit) keeps working.
    function materialize(dateStr, unitId) {
        q.upsertDayUnit.run(dateStr, unitId);
        const d = q.dayUnit.get(dateStr, unitId);
        if (d.materialized) return;
        const slots = sortSlots(templateSlots(q.templatesForUnit.all(unitId), dateStr));
        slots.forEach((s, i) => q.insertSlot.run(dateStr, unitId, s.start, s.end, null, i, s.key));
        db.prepare('UPDATE day_units SET materialized = 1, updated_at = unixepoch() WHERE date = ? AND unit_id = ?')
            .run(dateStr, unitId);
    }

    function resolveSlot(dateStr, unitId, key) {
        materialize(dateStr, unitId);
        const slot = /^\d+$/.test(key) ? q.slot.get(Number(key)) : q.slotByOrigin.get(dateStr, unitId, String(key));
        if (!slot || slot.date !== dateStr || slot.unit_id !== unitId) {
            throw new BoardError(409, 'That shift changed. Refresh and try again.');
        }
        return slot;
    }

    // Adds a name to the saved roster (or bumps its use count) so it is suggested next time.
    const rememberStmt = db.prepare(`INSERT INTO people (name, use_count, last_used_at) VALUES (?, 1, unixepoch())
                                     ON CONFLICT (name) DO UPDATE SET use_count = use_count + 1, last_used_at = unixepoch()`);
    function remember(person, previous = null) {
        if (person && person !== previous) rememberStmt.run(person);
    }

    function checkTimes(start, end) {
        if (!isTime(start) || !isTime(end)) throw new BoardError(400, 'Times must be HH:MM');
    }

    const updateSlot = db.transaction((dateStr, unitId, key, patch) => {
        requireUnit(unitId);
        const slot = resolveSlot(dateStr, unitId, key);
        const next = {
            start: patch.start ?? slot.start_time,
            end: patch.end ?? slot.end_time,
            person: 'person' in patch ? cleanPerson(patch.person) : slot.person,
        };
        checkTimes(next.start, next.end);
        db.prepare('UPDATE day_slots SET start_time = ?, end_time = ?, person = ?, updated_at = unixepoch() WHERE id = ?')
            .run(next.start, next.end, next.person, slot.id);
        remember(next.person, slot.person);
        db.prepare('UPDATE day_units SET updated_at = unixepoch() WHERE date = ? AND unit_id = ?').run(dateStr, unitId);
        return { before: { start: slot.start_time, end: slot.end_time, person: slot.person }, after: next, id: slot.id };
    });

    const addSlot = db.transaction((dateStr, unitId, { start, end, person }) => {
        requireUnit(unitId);
        checkTimes(start, end);
        materialize(dateStr, unitId);
        const max = db.prepare('SELECT COALESCE(MAX(sort), -1) AS m FROM day_slots WHERE date = ? AND unit_id = ?')
            .get(dateStr, unitId).m;
        const r = q.insertSlot.run(dateStr, unitId, start, end, cleanPerson(person), max + 1, null);
        remember(cleanPerson(person));
        return { id: r.lastInsertRowid, start, end, person: cleanPerson(person) };
    });

    const removeSlot = db.transaction((dateStr, unitId, key) => {
        requireUnit(unitId);
        const slot = resolveSlot(dateStr, unitId, key);
        db.prepare('DELETE FROM day_slots WHERE id = ?').run(slot.id);
        return { start: slot.start_time, end: slot.end_time, person: slot.person };
    });

    const updateUnitDay = db.transaction((dateStr, unitId, patch) => {
        requireUnit(unitId);
        q.upsertDayUnit.run(dateStr, unitId);
        const before = q.dayUnit.get(dateStr, unitId);
        const next = { status: before.status, vehicle_id: before.vehicle_id, note: before.note };
        if (patch.status !== undefined) {
            if (!['in_service', 'down'].includes(patch.status)) throw new BoardError(400, 'Invalid status');
            next.status = patch.status;
        }
        if (patch.vehicleId !== undefined) {
            if (patch.vehicleId === null) next.vehicle_id = null;
            else {
                const v = q.vehicle.get(Number(patch.vehicleId));
                if (!v) throw new BoardError(400, 'Unknown vehicle');
                next.vehicle_id = v.id;
            }
        }
        if (patch.note !== undefined) next.note = String(patch.note ?? '').trim().slice(0, 300);
        db.prepare('UPDATE day_units SET status = ?, vehicle_id = ?, note = ?, updated_at = unixepoch() WHERE date = ? AND unit_id = ?')
            .run(next.status, next.vehicle_id, next.note, dateStr, unitId);
        return { before: { status: before.status, vehicle_id: before.vehicle_id, note: before.note }, after: next };
    });

    const resetUnitDay = db.transaction((dateStr, unitId) => {
        requireUnit(unitId);
        db.prepare('DELETE FROM day_slots WHERE date = ? AND unit_id = ?').run(dateStr, unitId);
        db.prepare('DELETE FROM day_units WHERE date = ? AND unit_id = ?').run(dateStr, unitId);
    });

    // The saved roster, most-used first, for quick-tap suggestions on the edit page.
    function roster() {
        return db.prepare('SELECT name FROM people ORDER BY use_count DESC, name LIMIT 2000').all().map((r) => r.name);
    }

    return { getBoard, updateSlot, addSlot, removeSlot, updateUnitDay, resetUnitDay, roster, cleanPerson, BoardError };
};

module.exports.BoardError = BoardError;
