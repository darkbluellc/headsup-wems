'use strict';

const { weekday, minutes, isTime, addDays, boardDate, dayStartAt, shiftWindow, formatDate } = require('../time');

class BoardError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const UNIT_KINDS = ['als', 'bls', 'command', 'other'];

function cleanPerson(p) {
    if (p === null || p === undefined) return null;
    const s = String(p).replace(/\s+/g, ' ').trim().slice(0, 80);
    return s || null;
}

// Units on the board every day (active), plus those put up for one of the given days: a
// hidden unit shown for a day, or a one-off unit made up for it (day_units.shown).
const UNITS_SQL = `SELECT u.*, v.number AS default_vehicle_number
                   FROM units u LEFT JOIN vehicles v ON v.id = u.default_vehicle_id
                   WHERE u.active OR EXISTS (SELECT 1 FROM day_units d
                                             WHERE d.unit_id = u.id AND d.shown AND d.date = ANY(?::text[]))`;

function cleanUnitName(name) {
    return String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
}

module.exports = function boardService(db, settings, feeds = null) {
    // When a unit's day begins: its own setting, or the agency default.
    const dayStartOf = (u) => (isTime(u.day_start) ? u.day_start : settings.get('board_rollover'));
    const isFeed = (u) => Boolean(u.feed_url);

    function templateSlots(templates, dateStr) {
        const bit = 1 << weekday(dateStr);
        const out = [];
        for (const t of templates) {
            if (!(t.days & bit)) continue;
            const seatTimes = Array.isArray(t.seat_times) ? t.seat_times : null;
            for (let i = 0; i < t.seats; i++) {
                // A seat has the shift's times, its own, or several shifts of its own.
                const st = seatTimes && seatTimes[i];
                const own = (Array.isArray(st) ? st : [st]).filter((r) => r && isTime(r.start) && isTime(r.end));
                const ranges = own.length ? own : [{ start: t.start_time, end: t.end_time }];
                ranges.forEach((r, j) => out.push({
                    key: j ? `t${t.id}s${i}r${j}` : `t${t.id}s${i}`,
                    start: r.start,
                    end: r.end,
                    person: null,
                }));
            }
        }
        return out;
    }

    // Stable sort by start time counted from the unit's day start, so overnight shifts
    // come last. Shifts that start together go shortest first, so the one that ends
    // sooner is above the one that ends later; other ties keep template/insertion order.
    function sortSlots(slots, dayStart) {
        const order = (start) => (minutes(start) - minutes(dayStart) + 1440) % 1440;
        const length = (s) => (minutes(s.end) - minutes(s.start) + 1440) % 1440 || 1440;
        return slots
            .map((s, i) => ({ s, i }))
            .sort((a, b) => order(a.s.start) - order(b.s.start) || length(a.s) - length(b.s) || a.i - b.i)
            .map((x) => x.s);
    }

    // `unitIds` limits the units to a screen's chosen ones; a one-off unit is on every screen.
    async function loadUnits(unitIds, dates = []) {
        const allow = unitIds ? new Set(unitIds) : null;
        return (await db.all(UNITS_SQL, dates)).filter((u) => !allow || allow.has(u.id) || u.one_off_date);
    }

    // Why a unit that is not on the board every day is on it: 'hidden' or 'one_off'.
    const dayOnly = (u) => (u.active ? null : (u.one_off_date ? 'one_off' : 'hidden'));

    // Everything stored for a set of dates, grouped for quick lookup.
    async function loadDays(dates) {
        const [dayUnits, slots] = await Promise.all([
            db.all(`SELECT d.*, v.number AS vehicle_number FROM day_units d
                    LEFT JOIN vehicles v ON v.id = d.vehicle_id WHERE d.date = ANY(?::text[])`, dates),
            db.all('SELECT * FROM day_slots WHERE date = ANY(?::text[]) ORDER BY sort, id', dates),
        ]);
        const key = (date, unitId) => `${date}|${unitId}`;
        const du = new Map(dayUnits.map((d) => [key(d.date, d.unit_id), d]));
        const sl = new Map();
        for (const s of slots) {
            const k = key(s.date, s.unit_id);
            if (!sl.has(k)) sl.set(k, []);
            sl.get(k).push({ key: String(s.id), start: s.start_time, end: s.end_time, person: s.person });
        }
        return { dayUnit: (date, id) => du.get(key(date, id)), slots: (date, id) => sl.get(key(date, id)) || [] };
    }

    // One unit on one board date: its state and its slots, each with the instants it
    // really starts and ends.
    function unitDay(u, dateStr, days, templates) {
        const d = days.dayUnit(dateStr, u.id);
        const dayStart = dayStartOf(u);
        const raw = d && d.materialized ? days.slots(dateStr, u.id) : templateSlots(templates.filter((t) => t.unit_id === u.id), dateStr);
        return {
            status: d ? d.status : 'in_service',
            note: d ? d.note : '',
            materialized: Boolean(d && d.materialized),
            vehicle: d && d.vehicle_id
                ? { id: d.vehicle_id, number: d.vehicle_number }
                : (u.default_vehicle_id ? { id: u.default_vehicle_id, number: u.default_vehicle_number } : null),
            vehicleOverridden: Boolean(d && d.vehicle_id),
            slots: sortSlots(raw, dayStart).map((s) => ({ ...s, ...shiftWindow(dateStr, s.start, s.end, dayStart) })),
        };
    }

    function present(u, day, extra = {}) {
        return {
            id: u.id,
            name: u.name,
            kind: u.kind,
            sectionId: u.section_id,
            sort: u.sort,
            dayStart: dayStartOf(u),
            feed: isFeed(u),
            dayOnly: dayOnly(u),
            ...day,
            ...extra,
        };
    }

    function arrange(units, sections) {
        const sectionOrder = new Map(sections.map((s, i) => [s.id, i]));
        const rank = (x) => (x.sectionId == null ? Infinity : sectionOrder.get(x.sectionId) ?? Infinity);
        return units.sort((a, b) => rank(a) - rank(b) || a.sort - b.sort || a.name.localeCompare(b.name, undefined, { numeric: true }));
    }

    // Who a feed says is on right now, as read-only slots.
    function feedSlots(u, now) {
        const state = feeds && feeds.current(u.id);
        if (!state) return { slots: [], feedStatus: null };
        return {
            slots: state.slots.filter((s) => s.endAt > now).map((s, i) => ({ ...s, key: `f${i}`, readOnly: true })),
            feedStatus: { fetchedAt: state.fetchedAt, ok: state.ok, error: state.error },
        };
    }

    // The board for one date, as the edit pages show it.
    async function getBoard(dateStr, { unitIds = null, now = Date.now() } = {}) {
        const [units, templates, sections, days, hidden] = await Promise.all([
            loadUnits(unitIds, [dateStr]),
            db.all('SELECT * FROM shift_templates ORDER BY sort, start_time, id'),
            db.all('SELECT * FROM sections ORDER BY sort, id'),
            loadDays([dateStr]),
            db.all(`SELECT id, name, kind FROM units
                    WHERE NOT active AND one_off_date IS NULL AND feed_url IS NULL ORDER BY sort, name`),
        ]);
        const onBoard = new Set(units.map((u) => u.id));
        const out = units.map((u) => {
            const day = unitDay(u, dateStr, days, templates);
            if (!isFeed(u)) return present(u, day);
            // A fed unit only knows who is on now, so it has crew on its current day only.
            const current = boardDate(new Date(now), dayStartOf(u)) === dateStr;
            return present(u, day, current ? feedSlots(u, now) : { slots: [], feedStatus: null });
        });
        return {
            date: dateStr,
            weekday: weekday(dateStr),
            rollover: settings.get('board_rollover'),
            sections: sections.map((s) => ({ id: s.id, name: s.name })),
            units: arrange(out, sections),
            // Hidden units that could be put on this day's board.
            hiddenUnits: hidden.filter((u) => !onBoard.has(u.id) && (!unitIds || unitIds.includes(u.id))),
        };
    }

    // What a screen shows right now. Each unit is on its own board day (units can start
    // their day at different times), and a shift from the previous day that has not ended
    // yet stays until it does. Each unit also carries the first shift of its next day
    // (`nextSlots`), so the crew coming on after today's last shift is always in view.
    async function getLiveBoard({ unitIds = null, locationId = null, now = Date.now() } = {}) {
        const nowDate = new Date(now);
        const calendarDate = formatDate(nowDate);
        // A unit's board day is today or yesterday, and its day before may still be running.
        const units = await loadUnits(unitIds, [calendarDate, addDays(calendarDate, -1), addDays(calendarDate, -2)]);
        const dateOf = new Map(units.map((u) => [u.id, boardDate(nowDate, dayStartOf(u))]));
        const dates = new Set();
        for (const d of dateOf.values()) dates.add(d).add(addDays(d, -1)).add(addDays(d, 1));
        const [templates, sections, days, announcements] = await Promise.all([
            db.all('SELECT * FROM shift_templates ORDER BY sort, start_time, id'),
            db.all('SELECT * FROM sections ORDER BY sort, id'),
            loadDays([...dates]),
            db.all(`SELECT id, body, location_id FROM announcements
                    WHERE (start_date IS NULL OR start_date <= ?) AND (end_date IS NULL OR end_date >= ?)
                      AND (location_id IS NULL OR location_id = ?)
                    ORDER BY (location_id IS NOT NULL), sort, id`, calendarDate, calendarDate, locationId),
        ]);

        // The seats that start a unit's day: everyone on at its earliest start time. None
        // when the unit is not on the board that day, or is down for it.
        const firstShift = (u, d) => {
            if (!u.active && !(days.dayUnit(d, u.id) || {}).shown) return [];
            const day = unitDay(u, d, days, templates);
            if (day.status === 'down' || !day.slots.length) return [];
            const first = Math.min(...day.slots.map((s) => s.startAt));
            return day.slots.filter((s) => s.startAt === first).map((s) => ({ ...s, key: `n${s.key}`, next: true }));
        };

        let refreshAt = Infinity;
        const out = units.map((u) => {
            const date = dateOf.get(u.id);
            const dayStart = dayStartOf(u);
            const prevDate = addDays(date, -1);
            // A unit that is on the board for single days only counts on the days it was put up.
            const shown = (d) => u.active || Boolean((days.dayUnit(d, u.id) || {}).shown);
            if (!shown(date) && !shown(prevDate)) return null;
            refreshAt = Math.min(refreshAt, dayStartAt(addDays(date, 1), dayStart));
            const day = unitDay(u, date, days, templates);
            if (isFeed(u)) {
                const fed = feedSlots(u, now);
                for (const s of fed.slots) refreshAt = Math.min(refreshAt, s.endAt);
                return present(u, day, { date, ...fed });
            }
            const prev = unitDay(u, prevDate, days, templates);
            const carried = !shown(prevDate) || prev.status === 'down' ? [] : prev.slots
                .filter((s) => s.endAt > now)
                .map((s) => ({ ...s, key: `c${s.key}`, carry: true }));
            for (const s of carried) refreshAt = Math.min(refreshAt, s.endAt);
            if (shown(date)) {
                return present(u, day, { date, slots: [...carried, ...day.slots], nextSlots: firstShift(u, addDays(date, 1)) });
            }
            // Put up yesterday only: it stays while a shift from then is still running.
            return carried.length ? present(u, prev, { date: prevDate, slots: carried }) : null;
        }).filter(Boolean);

        return {
            date: boardDate(nowDate, settings.get('board_rollover')),
            rollover: settings.get('board_rollover'),
            sections: sections.map((s) => ({ id: s.id, name: s.name })),
            units: arrange(out, sections),
            announcements: announcements.map((a) => ({ id: a.id, body: a.body, scope: a.location_id ? 'station' : 'agency' })),
            refreshAt: Number.isFinite(refreshAt) ? refreshAt : null,
        };
    }

    // The board date each unit is on, as one string; it changes whenever any unit's day
    // rolls over, which is when screens need a fresh board.
    async function liveSignature(now = Date.now()) {
        const d = new Date(now);
        return (await db.all('SELECT id, day_start FROM units WHERE active ORDER BY id'))
            .map((u) => `${u.id}:${boardDate(d, dayStartOf(u))}`).join(',');
    }

    // The earliest board day still showing for any of these units (a unit whose day starts
    // later than the agency default is still on yesterday for a while each morning).
    async function earliestLiveDate(unitIds = null, now = Date.now()) {
        const d = new Date(now);
        let min = boardDate(d, settings.get('board_rollover'));
        for (const u of await loadUnits(unitIds)) {
            const date = boardDate(d, dayStartOf(u));
            if (date < min) min = date;
        }
        return min;
    }

    // The unit, if it is on the board for that day: always, or put up for the day.
    async function requireUnit(unitId, dateStr, { editable = false } = {}) {
        const u = await db.get('SELECT * FROM units WHERE id = ?', unitId);
        const onBoard = u && (u.active
            || await db.get('SELECT 1 FROM day_units WHERE date = ? AND unit_id = ? AND shown', dateStr, unitId));
        if (!onBoard) throw new BoardError(404, 'Unit not found');
        if (editable && isFeed(u)) throw new BoardError(409, `${u.name} is filled automatically from its schedule feed`);
        return u;
    }

    // Copies the standard shifts for (date, unit) into day_slots so they can be edited.
    // Each row remembers the standard-shift seat it came from, so a client still holding
    // that key (it loaded the board just before someone else's edit) keeps working.
    async function materialize(dateStr, unit) {
        await db.run('INSERT INTO day_units (date, unit_id) VALUES (?, ?) ON CONFLICT (date, unit_id) DO NOTHING', dateStr, unit.id);
        // The row lock makes two simultaneous first edits take turns.
        const d = await db.get('SELECT * FROM day_units WHERE date = ? AND unit_id = ? FOR UPDATE', dateStr, unit.id);
        if (d.materialized) return;
        const templates = await db.all('SELECT * FROM shift_templates WHERE unit_id = ? ORDER BY sort, start_time, id', unit.id);
        const slots = sortSlots(templateSlots(templates, dateStr), dayStartOf(unit));
        for (const [i, s] of slots.entries()) {
            await db.run(`INSERT INTO day_slots (date, unit_id, start_time, end_time, person, sort, origin_key)
                          VALUES (?, ?, ?, ?, NULL, ?, ?)`, dateStr, unit.id, s.start, s.end, i, s.key);
        }
        await db.run('UPDATE day_units SET materialized = TRUE, updated_at = unixepoch() WHERE date = ? AND unit_id = ?', dateStr, unit.id);
    }

    async function resolveSlot(dateStr, unit, key) {
        await materialize(dateStr, unit);
        const slot = /^\d+$/.test(key)
            ? await db.get('SELECT * FROM day_slots WHERE id = ?', Number(key))
            : await db.get('SELECT * FROM day_slots WHERE date = ? AND unit_id = ? AND origin_key = ?', dateStr, unit.id, String(key));
        if (!slot || slot.date !== dateStr || slot.unit_id !== unit.id) {
            throw new BoardError(409, 'That shift changed. Refresh and try again.');
        }
        return slot;
    }

    // Adds a name to the saved roster (or bumps its use count) so it is suggested next time.
    async function remember(person, previous = null) {
        if (!person || person === previous) return;
        await db.run(`INSERT INTO people (name, use_count, last_used_at) VALUES (?, 1, unixepoch())
                      ON CONFLICT (lower(name)) DO UPDATE SET use_count = people.use_count + 1, last_used_at = unixepoch()`, person);
    }

    function checkTimes(start, end) {
        if (!isTime(start) || !isTime(end)) throw new BoardError(400, 'Times must be HH:MM, 24-hour');
    }

    const updateSlot = (dateStr, unitId, key, patch) => db.tx(async () => {
        const unit = await requireUnit(unitId, dateStr, { editable: true });
        const slot = await resolveSlot(dateStr, unit, key);
        const next = {
            start: patch.start ?? slot.start_time,
            end: patch.end ?? slot.end_time,
            person: 'person' in patch ? cleanPerson(patch.person) : slot.person,
        };
        checkTimes(next.start, next.end);
        await db.run('UPDATE day_slots SET start_time = ?, end_time = ?, person = ?, updated_at = unixepoch() WHERE id = ?',
            next.start, next.end, next.person, slot.id);
        await remember(next.person, slot.person);
        await db.run('UPDATE day_units SET updated_at = unixepoch() WHERE date = ? AND unit_id = ?', dateStr, unitId);
        return { before: { start: slot.start_time, end: slot.end_time, person: slot.person }, after: next, id: slot.id };
    });

    const addSlot = (dateStr, unitId, { start, end, person }) => db.tx(async () => {
        const unit = await requireUnit(unitId, dateStr, { editable: true });
        checkTimes(start, end);
        await materialize(dateStr, unit);
        const name = cleanPerson(person);
        const { m } = await db.get('SELECT COALESCE(MAX(sort), -1) AS m FROM day_slots WHERE date = ? AND unit_id = ?', dateStr, unitId);
        const r = await db.run(`INSERT INTO day_slots (date, unit_id, start_time, end_time, person, sort)
                                VALUES (?, ?, ?, ?, ?, ?) RETURNING id`, dateStr, unitId, start, end, name, m + 1);
        await remember(name);
        return { id: r.rows[0].id, start, end, person: name };
    });

    const removeSlot = (dateStr, unitId, key) => db.tx(async () => {
        const unit = await requireUnit(unitId, dateStr, { editable: true });
        const slot = await resolveSlot(dateStr, unit, key);
        await db.run('DELETE FROM day_slots WHERE id = ?', slot.id);
        return { start: slot.start_time, end: slot.end_time, person: slot.person };
    });

    const updateUnitDay = (dateStr, unitId, patch) => db.tx(async () => {
        await requireUnit(unitId, dateStr);
        await db.run('INSERT INTO day_units (date, unit_id) VALUES (?, ?) ON CONFLICT (date, unit_id) DO NOTHING', dateStr, unitId);
        const before = await db.get('SELECT * FROM day_units WHERE date = ? AND unit_id = ? FOR UPDATE', dateStr, unitId);
        const next = { status: before.status, vehicle_id: before.vehicle_id, note: before.note };
        if (patch.status !== undefined) {
            if (!['in_service', 'down'].includes(patch.status)) throw new BoardError(400, 'Invalid status');
            next.status = patch.status;
        }
        if (patch.vehicleId !== undefined) {
            if (patch.vehicleId === null) next.vehicle_id = null;
            else {
                const v = await db.get('SELECT id FROM vehicles WHERE id = ?', Number(patch.vehicleId) || 0);
                if (!v) throw new BoardError(400, 'Unknown vehicle');
                next.vehicle_id = v.id;
            }
        }
        if (patch.note !== undefined) next.note = String(patch.note ?? '').trim().slice(0, 300);
        await db.run('UPDATE day_units SET status = ?, vehicle_id = ?, note = ?, updated_at = unixepoch() WHERE date = ? AND unit_id = ?',
            next.status, next.vehicle_id, next.note, dateStr, unitId);
        return { before: { status: before.status, vehicle_id: before.vehicle_id, note: before.note }, after: next };
    });

    const resetUnitDay = (dateStr, unitId) => db.tx(async () => {
        const unit = await requireUnit(unitId, dateStr);
        await db.run('DELETE FROM day_slots WHERE date = ? AND unit_id = ?', dateStr, unitId);
        await db.run('DELETE FROM day_units WHERE date = ? AND unit_id = ?', dateStr, unitId);
        // A unit put up for this day stays up; only its crew and details go back to standard.
        if (!unit.active) {
            await db.run('INSERT INTO day_units (date, unit_id, shown, materialized) VALUES (?, ?, TRUE, ?)',
                dateStr, unitId, Boolean(unit.one_off_date));
        }
    });

    // Puts a hidden unit on the board for one day, with its standard shifts for that day.
    const showUnit = (dateStr, unitId) => db.tx(async () => {
        const u = await db.get('SELECT * FROM units WHERE id = ?', unitId);
        if (!u || u.one_off_date) throw new BoardError(404, 'Unit not found');
        if (u.active) throw new BoardError(409, `${u.name} is already on the board every day`);
        if (isFeed(u)) throw new BoardError(409, `${u.name} is filled from a schedule feed and cannot be added for a day`);
        await db.run(`INSERT INTO day_units (date, unit_id, shown) VALUES (?, ?, TRUE)
                      ON CONFLICT (date, unit_id) DO UPDATE SET shown = TRUE, updated_at = unixepoch()`, dateStr, unitId);
        return { id: u.id, name: u.name };
    });

    // Makes up a unit for one day. It is not in the Units list, starts with no crew, and
    // shows on every screen.
    const addOneOffUnit = (dateStr, { name, kind, sectionId } = {}) => db.tx(async () => {
        const clean = cleanUnitName(name);
        if (!clean) throw new BoardError(400, 'Give the unit a name');
        const same = await db.all('SELECT active, one_off_date FROM units WHERE lower(name) = lower(?)', clean);
        if (same.some((u) => u.active)) throw new BoardError(409, `${clean} is already on the board`);
        if (same.some((u) => !u.one_off_date)) throw new BoardError(409, `${clean} is a hidden unit. Add it from the list of hidden units instead.`);
        if (same.some((u) => u.one_off_date === dateStr)) throw new BoardError(409, `${clean} was already added for this day`);
        const section = sectionId ? await db.get('SELECT id FROM sections WHERE id = ?', Number(sectionId) || 0) : null;
        if (sectionId && !section) throw new BoardError(400, 'Unknown board row');
        const { s } = await db.get('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM units');
        const { id } = (await db.run(`INSERT INTO units (name, kind, section_id, sort, active, one_off_date)
                                      VALUES (?, ?, ?, ?, FALSE, ?) RETURNING id`,
        clean, UNIT_KINDS.includes(kind) ? kind : 'other', section ? section.id : null, s, dateStr)).rows[0];
        // Nothing to copy from standard shifts, so the day is its own from the start.
        await db.run('INSERT INTO day_units (date, unit_id, shown, materialized) VALUES (?, ?, TRUE, TRUE)', dateStr, id);
        return { id, name: clean };
    });

    // Takes a unit that was put up for a day off that day's board again. A hidden unit
    // keeps what was entered, in case it is put back; a one-off unit is deleted with its crew.
    const hideUnit = (dateStr, unitId) => db.tx(async () => {
        const u = await requireUnit(unitId, dateStr);
        if (u.active) throw new BoardError(409, `${u.name} is on the board every day. Hide it on the Units page instead.`);
        const { n } = await db.get('SELECT COUNT(*)::int AS n FROM day_slots WHERE date = ? AND unit_id = ? AND person IS NOT NULL', dateStr, unitId);
        if (u.one_off_date) await db.run('DELETE FROM units WHERE id = ?', unitId);
        else await db.run('UPDATE day_units SET shown = FALSE, updated_at = unixepoch() WHERE date = ? AND unit_id = ?', dateStr, unitId);
        return { name: u.name, oneOff: Boolean(u.one_off_date), namesEntered: n };
    });

    const isOneOff = async (unitId) => Boolean(await db.get('SELECT 1 FROM units WHERE id = ? AND one_off_date IS NOT NULL', unitId));

    // The saved roster, most-used first, for the name suggestions on the edit page.
    async function roster() {
        return (await db.all('SELECT name FROM people ORDER BY use_count DESC, name LIMIT 2000')).map((r) => r.name);
    }

    return {
        getBoard, getLiveBoard, liveSignature, earliestLiveDate,
        updateSlot, addSlot, removeSlot, updateUnitDay, resetUnitDay, showUnit, addOneOffUnit, hideUnit, isOneOff,
        roster, cleanPerson, BoardError,
    };
};

module.exports.BoardError = BoardError;
