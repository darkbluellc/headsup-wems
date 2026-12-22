'use strict';

const express = require('express');
const { PERMISSIONS, ALL_PERMISSIONS } = require('../auth/permissions');
const { isTime, isDate } = require('../time');

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const str = (v, max = 80) => String(v ?? '').trim().slice(0, max);
const idOf = (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw bad('Bad id');
    return id;
};

// Admin API. Every route is gated by a permission, never by "is admin", so roles (and later
// Keycloak-mapped roles) decide who can do what.
module.exports = function adminRoutes(ctx) {
    const { db, auth, audit, changes, realtime, screens, displays, drivers, settings, weather, feeds, logos, baseUrl, config, oidc, holidays, aprilFools } = ctx;
    const r = express.Router();
    r.use(auth.requireUser);
    const perm = auth.requirePerm;
    // Something people set up was changed: note when (for the "Updated" time on screens)
    // and tell screens and editors. `scopes` narrows it; see services/changes.js.
    const changed = async (...scopes) => {
        await changes.mark(scopes.length ? scopes : ['config']);
        realtime.boardChanged(null);
    };
    const insertId = async (sql, ...params) => (await db.run(`${sql} RETURNING id`, ...params)).rows[0].id;
    const nextSort = async (table) => (await db.get(`SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM ${table}`)).s;

    r.get('/meta', (req, res) => {
        res.json({
            me: { name: req.principal.name, provider: req.principal.provider, permissions: [...req.principal.permissions] },
            permissions: PERMISSIONS,
            oidc: {
                enabled: oidc.enabled, providerName: config.oidc.providerName, displayName: config.oidc.displayName,
                roleClaim: config.oidc.roleClaim, requiredRole: config.oidc.requiredRole, defaultRole: config.oidc.defaultRole,
                adminRole: config.oidc.adminRole,
            },
            baseUrl: baseUrl(req),
            publicUrlSet: Boolean(config.publicUrl),
            driverCommands: drivers.COMMANDS,
            testPatterns: drivers.PATTERNS,
            darkMode: config.darkMode,
            feedPollSeconds: config.feedPollSeconds,
            defaultDayStart: settings.get('board_rollover'),
        });
    });

    // The feed key is write-only: the API says whether one is set, never what it is.
    const UNIT_COLUMNS = `id, name, kind, section_id, sort, default_vehicle_id, day_start, active,
                          feed_url, feed_groups, (feed_api_key IS NOT NULL AND feed_api_key <> '') AS feed_key_set`;

    // Reference data most admin pages need; readable with any admin-side permission.
    r.get('/catalog', async (req, res) => {
        const [sections, units, vehicles, locations] = await Promise.all([
            db.all('SELECT * FROM sections ORDER BY sort, id'),
            db.all(`SELECT ${UNIT_COLUMNS} FROM units WHERE one_off_date IS NULL ORDER BY sort, name`),
            db.all('SELECT * FROM vehicles ORDER BY number'),
            db.all('SELECT * FROM locations ORDER BY name'),
        ]);
        res.json({
            sections, units, vehicles, locations,
            logos: (await logos.list()).map(presentLogo),
            feeds: feeds.status(),
            defaultDayStart: settings.get('board_rollover'),
            feedPollSeconds: config.feedPollSeconds,
        });
    });

    // ---------- sections ----------
    r.post('/sections', perm('units.manage'), async (req, res) => {
        const name = str(req.body.name);
        if (!name) throw bad('Name is required');
        const id = await insertId('INSERT INTO sections (name, sort) VALUES (?, ?)', name, await nextSort('sections'));
        await audit.log(req, 'section.create', `section:${id}`, { name });
        await changed();
        res.json({ id });
    });
    r.patch('/sections/:id', perm('units.manage'), async (req, res) => {
        const name = str(req.body.name);
        if (!name) throw bad('Name is required');
        await db.run('UPDATE sections SET name = ? WHERE id = ?', name, idOf(req));
        await audit.log(req, 'section.update', `section:${req.params.id}`, { name });
        await changed();
        res.json({ ok: true });
    });
    r.delete('/sections/:id', perm('units.manage'), async (req, res) => {
        await db.run('DELETE FROM sections WHERE id = ?', idOf(req));
        await audit.log(req, 'section.delete', `section:${req.params.id}`);
        await changed();
        res.json({ ok: true });
    });
    const reorder = (table) => async (req, res) => {
        const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger);
        await db.tx(async () => {
            for (const [i, id] of ids.entries()) await db.run(`UPDATE ${table} SET sort = ? WHERE id = ?`, i, id);
        });
        await changed();
        res.json({ ok: true });
    };
    r.post('/sections/reorder', perm('units.manage'), reorder('sections'));

    // ---------- units & standard shifts ----------
    function unitInput(body, existing = {}) {
        const u = { ...existing };
        if (body.name !== undefined) u.name = str(body.name, 40);
        if (body.kind !== undefined) u.kind = ['als', 'bls', 'command', 'other'].includes(body.kind) ? body.kind : 'other';
        if (body.sectionId !== undefined) u.section_id = body.sectionId ? Number(body.sectionId) : null;
        if (body.defaultVehicleId !== undefined) u.default_vehicle_id = body.defaultVehicleId ? Number(body.defaultVehicleId) : null;
        if (body.active !== undefined) u.active = Boolean(body.active);
        if (body.dayStart !== undefined) {
            if (body.dayStart && !isTime(body.dayStart)) throw bad('The day start must be a time like 07:00');
            u.day_start = body.dayStart || null;
        }
        // Schedule feed (e.g. Medical Director). A blank URL turns it off and forgets the key.
        if (body.feedUrl !== undefined) {
            const url = str(body.feedUrl, 500);
            if (url) {
                let parsed = null;
                try {
                    parsed = new URL(url);
                } catch {
                    // handled below
                }
                if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) throw bad('The schedule URL must start with http:// or https://');
            }
            u.feed_url = url || null;
        }
        if (body.feedApiKey !== undefined && String(body.feedApiKey).trim()) u.feed_api_key = String(body.feedApiKey).trim().slice(0, 500);
        if (body.feedGroups !== undefined) u.feed_groups = str(body.feedGroups, 300) || null;
        if (!u.feed_url) Object.assign(u, { feed_api_key: null, feed_groups: null });
        if (!u.name) throw bad('Name is required');
        return u;
    }
    const unitParams = (u) => [u.name, u.kind, u.section_id, u.default_vehicle_id, u.day_start, u.feed_url, u.feed_api_key, u.feed_groups, u.active];

    const MAX_SEAT_SHIFTS = 6;
    function cleanTemplates(list) {
        if (!Array.isArray(list)) throw bad('templates must be a list');
        return list.map((t, i) => {
            const days = Number(t.days);
            const seats = Number(t.seats);
            if (!Number.isInteger(days) || days < 1 || days > 127) throw bad(`Shift ${i + 1}: pick at least one day`);
            if (!isTime(t.start) || !isTime(t.end)) throw bad(`Shift ${i + 1}: start and end times are required (24-hour, like 07:00)`);
            if (!Number.isInteger(seats) || seats < 1 || seats > 12) throw bad(`Shift ${i + 1}: crew size must be 1 to 12`);
            let seatTimes = null;
            if (Array.isArray(t.seatTimes) && t.seatTimes.some(Boolean)) {
                // Each crew member: nothing (the shift's times), one start and end, or a list
                // of them when their day is cut into different shifts than the others'.
                seatTimes = Array.from({ length: seats }, (_, s) => {
                    const st = t.seatTimes[s];
                    const ranges = Array.isArray(st) ? st : (st ? [st] : []);
                    if (!ranges.length) return null;
                    if (ranges.length > MAX_SEAT_SHIFTS) throw bad(`Shift ${i + 1}: crew member ${s + 1} can have at most ${MAX_SEAT_SHIFTS} shifts`);
                    const clean = ranges.map((r) => {
                        if (!r || !isTime(r.start) || !isTime(r.end)) throw bad(`Shift ${i + 1}: crew member ${s + 1} needs a start and end time`);
                        return { start: r.start, end: r.end };
                    });
                    if (clean.length > 1) return clean;
                    return clean[0].start === t.start && clean[0].end === t.end ? null : clean[0];
                });
                if (!seatTimes.some(Boolean)) seatTimes = null;
            }
            return { days, start: t.start, end: t.end, seats, seatTimes, sort: i };
        });
    }

    const presentTemplate = (t) => ({
        id: t.id, days: t.days, start: t.start_time, end: t.end_time, seats: t.seats, seatTimes: t.seat_times || null,
    });

    r.get('/units/:id/templates', perm('units.manage'), async (req, res) => {
        res.json((await db.all('SELECT * FROM shift_templates WHERE unit_id = ? ORDER BY sort, start_time, id', idOf(req))).map(presentTemplate));
    });

    // Replaces all of a unit's standard shifts. Each shift carries a set of weekdays, so a
    // whole week (or weekdays vs. weekends) is set in one go.
    r.put('/units/:id/templates', perm('units.manage'), async (req, res) => {
        const unitId = idOf(req);
        if (!await db.get('SELECT 1 FROM units WHERE id = ?', unitId)) throw bad('Unit not found', 404);
        const list = cleanTemplates(req.body.templates);
        await db.tx(async () => {
            await db.run('DELETE FROM shift_templates WHERE unit_id = ?', unitId);
            for (const t of list) {
                await db.run(`INSERT INTO shift_templates (unit_id, days, start_time, end_time, seats, seat_times, sort)
                              VALUES (?, ?, ?, ?, ?, ?, ?)`,
                unitId, t.days, t.start, t.end, t.seats, t.seatTimes ? JSON.stringify(t.seatTimes) : null, t.sort);
            }
        });
        await audit.log(req, 'unit.templates', `unit:${unitId}`, { shifts: list.length });
        await changed();
        res.json({ ok: true });
    });

    r.post('/units', perm('units.manage'), async (req, res) => {
        const u = unitInput(req.body, { kind: 'other', section_id: null, default_vehicle_id: null, day_start: null, active: true });
        const id = await db.tx(async () => {
            const newId = await insertId(`INSERT INTO units (name, kind, section_id, default_vehicle_id, day_start, feed_url,
                                          feed_api_key, feed_groups, active, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ...unitParams(u), await nextSort('units'));
            // Optionally start from another unit's standard shifts.
            if (req.body.copyTemplatesFrom) {
                await db.run(`INSERT INTO shift_templates (unit_id, days, start_time, end_time, seats, seat_times, sort)
                              SELECT ?, days, start_time, end_time, seats, seat_times, sort FROM shift_templates WHERE unit_id = ?`,
                newId, Number(req.body.copyTemplatesFrom));
            }
            return newId;
        });
        await audit.log(req, 'unit.create', `unit:${id}`, { name: u.name, feed: Boolean(u.feed_url) });
        if (u.feed_url) await feeds.refresh();
        await changed();
        res.json({ id });
    });
    r.patch('/units/:id', perm('units.manage'), async (req, res) => {
        const id = idOf(req);
        const existing = await db.get('SELECT * FROM units WHERE id = ?', id);
        if (!existing) throw bad('Unit not found', 404);
        const u = unitInput(req.body, existing);
        await db.run(`UPDATE units SET name = ?, kind = ?, section_id = ?, default_vehicle_id = ?, day_start = ?, feed_url = ?,
                      feed_api_key = ?, feed_groups = ?, active = ? WHERE id = ?`, ...unitParams(u), id);
        await audit.log(req, 'unit.update', `unit:${id}`, { name: u.name, dayStart: u.day_start, feed: Boolean(u.feed_url) });
        if (u.feed_url || existing.feed_url) await feeds.refresh();
        await changed();
        res.json({ ok: true });
    });
    r.delete('/units/:id', perm('units.manage'), async (req, res) => {
        const id = idOf(req);
        const u = await db.get('SELECT name FROM units WHERE id = ?', id);
        await db.run('DELETE FROM units WHERE id = ?', id);
        await audit.log(req, 'unit.delete', `unit:${id}`, u);
        await changed();
        res.json({ ok: true });
    });
    r.post('/units/reorder', perm('units.manage'), reorder('units'));

    // Fetches every schedule feed now instead of waiting for the next poll.
    r.post('/feeds/refresh', perm('units.manage'), async (req, res) => {
        await feeds.refresh();
        res.json(feeds.status());
    });

    // ---------- vehicles ----------
    r.post('/vehicles', perm('vehicles.manage'), async (req, res) => {
        const number = str(req.body.number, 20);
        if (!number) throw bad('Number is required');
        const id = await insertId('INSERT INTO vehicles (number, description) VALUES (?, ?)', number, str(req.body.description, 120));
        await audit.log(req, 'vehicle.create', `vehicle:${id}`, { number });
        res.json({ id });
    });
    r.patch('/vehicles/:id', perm('vehicles.manage'), async (req, res) => {
        const id = idOf(req);
        const v = await db.get('SELECT * FROM vehicles WHERE id = ?', id);
        if (!v) throw bad('Vehicle not found', 404);
        const number = req.body.number !== undefined ? str(req.body.number, 20) : v.number;
        if (!number) throw bad('Number is required');
        await db.run('UPDATE vehicles SET number = ?, description = ?, active = ? WHERE id = ?',
            number,
            req.body.description !== undefined ? str(req.body.description, 120) : v.description,
            req.body.active !== undefined ? Boolean(req.body.active) : v.active,
            id);
        await audit.log(req, 'vehicle.update', `vehicle:${id}`, { number });
        await changed();
        res.json({ ok: true });
    });
    r.delete('/vehicles/:id', perm('vehicles.manage'), async (req, res) => {
        const id = idOf(req);
        const v = await db.get('SELECT number FROM vehicles WHERE id = ?', id);
        await db.run('DELETE FROM vehicles WHERE id = ?', id);
        await audit.log(req, 'vehicle.delete', `vehicle:${id}`, v);
        await changed();
        res.json({ ok: true });
    });

    // ---------- people (saved crew roster) ----------
    const cleanName = (v) => ctx.board.cleanPerson(v);
    r.get('/people', perm('people.manage'), async (req, res) => {
        res.json(await db.all('SELECT id, name, use_count AS "useCount", last_used_at AS "lastUsedAt" FROM people ORDER BY lower(name)'));
    });
    r.post('/people', perm('people.manage'), async (req, res) => {
        // Accepts one name or many (one per line) so a roster can be pasted in.
        const seen = new Set();
        const names = String(req.body.names ?? req.body.name ?? '').split(/\r?\n/).map(cleanName)
            .filter((n) => n && !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()));
        if (!names.length) throw bad('Enter at least one name');
        let added = 0;
        await db.tx(async () => {
            for (const name of names) {
                added += (await db.run('INSERT INTO people (name) VALUES (?) ON CONFLICT (lower(name)) DO NOTHING', name)).changes;
            }
        });
        await audit.log(req, 'person.create', null, { added, of: names.length });
        res.json({ added, skipped: names.length - added });
    });
    r.patch('/people/:id', perm('people.manage'), async (req, res) => {
        const id = idOf(req);
        const person = await db.get('SELECT * FROM people WHERE id = ?', id);
        if (!person) throw bad('Person not found', 404);
        const name = cleanName(req.body.name);
        if (!name) throw bad('Name is required');
        // Fixing a name also fixes it on today's and future boards.
        await db.tx(async () => {
            await db.run('UPDATE people SET name = ? WHERE id = ?', name, id);
            await db.run('UPDATE day_slots SET person = ? WHERE lower(person) = lower(?) AND date >= ?', name, person.name, ctx.today());
        });
        await audit.log(req, 'person.update', `person:${id}`, { from: person.name, to: name });
        await changed();
        res.json({ ok: true });
    });
    r.delete('/people/:id', perm('people.manage'), async (req, res) => {
        const id = idOf(req);
        const person = await db.get('SELECT name FROM people WHERE id = ?', id);
        await db.run('DELETE FROM people WHERE id = ?', id);
        await audit.log(req, 'person.delete', `person:${id}`, person);
        res.json({ ok: true });
    });

    // ---------- locations ----------
    r.post('/locations', perm('locations.manage'), async (req, res) => {
        const name = str(req.body.name);
        if (!name) throw bad('Name is required');
        const id = await insertId('INSERT INTO locations (name, address) VALUES (?, ?)', name, str(req.body.address, 200));
        await audit.log(req, 'location.create', `location:${id}`, { name });
        res.json({ id });
    });
    r.patch('/locations/:id', perm('locations.manage'), async (req, res) => {
        const name = str(req.body.name);
        if (!name) throw bad('Name is required');
        await db.run('UPDATE locations SET name = ?, address = ? WHERE id = ?', name, str(req.body.address, 200), idOf(req));
        await audit.log(req, 'location.update', `location:${req.params.id}`, { name });
        await changed();
        res.json({ ok: true });
    });
    r.delete('/locations/:id', perm('locations.manage'), async (req, res) => {
        await db.run('DELETE FROM locations WHERE id = ?', idOf(req));
        await audit.log(req, 'location.delete', `location:${req.params.id}`);
        await changed();
        res.json({ ok: true });
    });

    // ---------- announcements (the notes panel on screens) ----------
    // A note is agency-wide (every screen) or for one station (screens at that location).
    function announcementInput(body) {
        const text = str(body.body, 500);
        if (!text) throw bad('Text is required');
        const start = body.startDate || null;
        const end = body.endDate || null;
        if ((start && !isDate(start)) || (end && !isDate(end))) throw bad('Bad date');
        if (start && end && end < start) throw bad('The end date is before the start date');
        const locationId = body.locationId ? Number(body.locationId) : null;
        if (locationId !== null && !Number.isInteger(locationId)) throw bad('Bad location');
        return { text, start, end, locationId };
    }
    r.get('/announcements', perm('announcements.manage'), async (req, res) => {
        res.json(await db.all(`SELECT a.*, l.name AS location_name FROM announcements a
                               LEFT JOIN locations l ON l.id = a.location_id
                               ORDER BY (a.location_id IS NOT NULL), l.name, a.sort, a.id`));
    });
    r.post('/announcements', perm('announcements.manage'), async (req, res) => {
        const a = announcementInput(req.body);
        const id = await insertId('INSERT INTO announcements (body, start_date, end_date, location_id, sort) VALUES (?, ?, ?, ?, ?)',
            a.text, a.start, a.end, a.locationId, await nextSort('announcements'));
        await audit.log(req, 'announcement.create', `announcement:${id}`, a);
        await changed(changes.noteScope(a.locationId));
        res.json({ id });
    });
    r.patch('/announcements/:id', perm('announcements.manage'), async (req, res) => {
        const a = announcementInput(req.body);
        const before = await db.get('SELECT location_id FROM announcements WHERE id = ?', idOf(req));
        await db.run('UPDATE announcements SET body = ?, start_date = ?, end_date = ?, location_id = ? WHERE id = ?',
            a.text, a.start, a.end, a.locationId, idOf(req));
        await audit.log(req, 'announcement.update', `announcement:${req.params.id}`, a);
        await changed(changes.noteScope(a.locationId), before && changes.noteScope(before.location_id));
        res.json({ ok: true });
    });
    r.delete('/announcements/:id', perm('announcements.manage'), async (req, res) => {
        const before = await db.get('SELECT location_id FROM announcements WHERE id = ?', idOf(req));
        await db.run('DELETE FROM announcements WHERE id = ?', idOf(req));
        await audit.log(req, 'announcement.delete', `announcement:${req.params.id}`);
        await changed(changes.noteScope(before && before.location_id));
        res.json({ ok: true });
    });

    // ---------- logos ----------
    function presentLogo(l) {
        return { id: l.id, name: l.name, mime: l.mime, size: l.size, url: logos.url(l), agencyWide: settings.get('logo_id') === String(l.id) };
    }
    r.get('/logos', perm('settings.manage', 'screens.manage', 'screens.view'), async (req, res) => {
        res.json((await logos.list()).map(presentLogo));
    });
    // The image file is the request body; its name comes in the query string.
    r.post('/logos', perm('settings.manage', 'screens.manage'),
        express.raw({ type: () => true, limit: logos.MAX_BYTES }),
        async (req, res) => {
            const logo = await logos.create(req.query.name, req.headers['content-type'], Buffer.isBuffer(req.body) ? req.body : null);
            await audit.log(req, 'logo.create', `logo:${logo.id}`, { name: logo.name, size: logo.size });
            res.json(presentLogo(logo));
        });
    r.delete('/logos/:id', perm('settings.manage', 'screens.manage'), async (req, res) => {
        const logo = await logos.remove(idOf(req));
        if (!logo) throw bad('Logo not found', 404);
        await audit.log(req, 'logo.delete', `logo:${logo.id}`, { name: logo.name });
        await changed();
        res.json({ ok: true });
    });

    // ---------- screens ----------
    const canSeeTokens = (req) => req.principal.permissions.has('screens.manage');
    function presentScreen(req, s) {
        return {
            id: s.id,
            name: s.name,
            locationId: s.location_id,
            locationName: s.location_name || null,
            unitIds: screens.unitIds(s),
            showQr: s.show_qr,
            showWeather: s.show_weather,
            showAnnouncements: s.show_announcements,
            theme: s.theme,
            logoMode: s.logo_mode,
            logoId: s.logo_id,
            active: s.active,
            lastConnectedAt: s.last_connected_at,
            // The URL is the screen's credential, so only screen managers get it.
            url: canSeeTokens(req) ? `${baseUrl(req)}/s/${s.token}` : null,
        };
    }
    const screenOut = async (req, id) => presentScreen(req, await screens.getWithLocation(id));
    r.get('/screens', perm('screens.view', 'screens.manage'), async (req, res) => {
        res.json({ screens: (await screens.list()).map((s) => presentScreen(req, s)), connected: realtime.screenStatus() });
    });
    r.post('/screens', perm('screens.manage'), async (req, res) => {
        const s = await screens.create(req.body || {});
        await audit.log(req, 'screen.create', `screen:${s.id}`, { name: s.name });
        res.json(await screenOut(req, s.id));
    });
    r.patch('/screens/:id', perm('screens.manage'), async (req, res) => {
        const s = await screens.update(idOf(req), req.body || {});
        if (!s) throw bad('Screen not found', 404);
        await audit.log(req, 'screen.update', `screen:${s.id}`, { name: s.name });
        await changes.mark(`screen:${s.id}`);
        if (s.active) realtime.screenChanged(s.id);
        else realtime.screenRevoked(s.id);
        res.json(await screenOut(req, s.id));
    });
    r.post('/screens/:id/regenerate', perm('screens.manage'), async (req, res) => {
        const id = idOf(req);
        if (!await screens.get(id)) throw bad('Screen not found', 404);
        realtime.screenRevoked(id);
        const s = await screens.regenerate(id);
        await audit.log(req, 'screen.regenerate_token', `screen:${id}`, { name: s.name });
        res.json(await screenOut(req, id));
    });
    r.post('/screens/:id/reload', perm('screens.manage'), (req, res) => {
        realtime.screenReload(idOf(req));
        res.json({ ok: true });
    });
    // ---------- displays: the browsers that have a screen open ----------
    // What each one and its connection said about itself, and test patterns for those
    // that have no Pi driver to ask (see services/displays.js).
    const screenOr404 = async (req) => {
        const s = await screens.get(idOf(req));
        if (!s) throw bad('Screen not found', 404);
        return s;
    };
    const displayId = (req) => {
        const id = displays.cleanId(req.params.displayId);
        if (!id) throw bad('Display not found', 404);
        return id;
    };
    r.get('/screens/:id/displays', perm('screens.view', 'screens.manage'), async (req, res) => {
        const s = await screenOr404(req);
        res.json({ screen: { id: s.id, name: s.name }, displays: await displays.list(s.id, realtime.liveDisplays(s.id)) });
    });
    r.patch('/screens/:id/displays/:displayId', perm('screens.manage'), async (req, res) => {
        const s = await screenOr404(req);
        const name = await displays.rename(s.id, displayId(req), (req.body || {}).name);
        await audit.log(req, 'display.rename', `screen:${s.id}`, { display: displayId(req), name });
        res.json({ ok: true });
    });
    r.delete('/screens/:id/displays/:displayId', perm('screens.manage'), async (req, res) => {
        const s = await screenOr404(req);
        if (realtime.liveDisplays(s.id).has(displayId(req))) throw bad('That display is connected. It can be forgotten once it is not.', 409);
        if (!await displays.forget(s.id, displayId(req))) throw bad('Display not found', 404);
        await audit.log(req, 'display.forget', `screen:${s.id}`, { display: displayId(req) });
        res.json({ ok: true });
    });
    // displayId "all" is every display of the screen that is connected.
    r.post('/screens/:id/displays/:displayId/pattern', perm('screens.manage'), async (req, res) => {
        const s = await screenOr404(req);
        const one = req.params.displayId === 'all' ? null : displayId(req);
        const body = req.body || {};
        const pattern = String(body.pattern || '');
        if (pattern !== 'off' && !drivers.PATTERNS.includes(pattern)) throw bad('Unknown test pattern');
        const { min, max, default: usual } = drivers.PATTERN_SECONDS;
        const seconds = Math.min(max, Math.max(min, Math.round(Number(body.seconds) || usual)));
        const names = new Map((await displays.list(s.id)).map((d) => [d.id, d.name]));
        const result = await realtime.showPattern(s.id, one, pattern, seconds, (id) => `${s.name} · ${names.get(id) || 'display'}`);
        if (!result.displays) throw bad(one ? 'That display is not connected, so it cannot be asked.' : 'No display of this screen is connected.', 409);
        await audit.log(req, 'display.pattern', `screen:${s.id}`, { display: one || 'all', pattern, seconds: pattern === 'off' ? undefined : seconds });
        res.json(result);
    });

    r.delete('/screens/:id', perm('screens.manage'), async (req, res) => {
        const id = idOf(req);
        const s = await screens.get(id);
        realtime.screenRevoked(id);
        await screens.remove(id);
        await audit.log(req, 'screen.delete', `screen:${id}`, s && { name: s.name });
        res.json({ ok: true });
    });

    // ---------- drivers ----------
    r.get('/drivers', perm('drivers.view', 'drivers.manage'), async (req, res) => {
        res.json({ drivers: await drivers.list(), release: drivers.release(), offlineAfterSeconds: config.drivers.offlineAfterSeconds });
    });
    r.get('/drivers/:id', perm('drivers.view', 'drivers.manage'), async (req, res) => {
        const d = await drivers.get(req.params.id);
        if (!d) throw bad('Driver not found', 404);
        res.json({ driver: d, events: await drivers.events(d.id), commands: await drivers.commands(d.id) });
    });
    r.patch('/drivers/:id', perm('drivers.manage'), async (req, res) => {
        const d = await drivers.update(req.params.id, req.body || {});
        if (!d) throw bad('Driver not found', 404);
        await audit.log(req, 'driver.update', `driver:${d.id}`, { name: d.name, locationId: d.locationId });
        realtime.driversChanged(d.id);
        res.json(d);
    });
    // Screenshots and updates each have their own permission; the other commands need drivers.manage.
    r.post('/drivers/:id/commands', perm('drivers.manage', 'drivers.screenshot', 'drivers.update'), async (req, res) => {
        const type = String(req.body.type || '');
        const needed = { screenshot: 'drivers.screenshot', update: 'drivers.update' }[type] || 'drivers.manage';
        if (!req.principal.permissions.has(needed)) throw bad('Not allowed', 403);
        const id = await drivers.queueCommand(req.params.id, type, req.principal.name, req.body);
        if (!id) throw bad('Driver not found', 404);
        await audit.log(req, 'driver.command', `driver:${req.params.id}`, { type, ...(type === 'pattern' ? { pattern: String(req.body.pattern) } : {}) });
        realtime.driversChanged(req.params.id);
        res.json({ id });
    });
    // The latest picture of what the driver's display is showing.
    r.get('/drivers/:id/screenshot', perm('drivers.screenshot'), async (req, res) => {
        const shot = await drivers.screenshot(req.params.id);
        if (!shot) throw bad('No screenshot yet', 404);
        res.set({ 'Content-Type': shot.mime, 'Cache-Control': 'no-store' });
        res.send(shot.data);
    });
    r.delete('/drivers/:id', perm('drivers.manage'), async (req, res) => {
        const d = await drivers.get(req.params.id);
        await drivers.remove(req.params.id);
        await audit.log(req, 'driver.delete', `driver:${req.params.id}`, d && { name: d.name });
        realtime.driversChanged(req.params.id);
        res.json({ ok: true });
    });

    // ---------- roles, users, identity-provider mappings ----------
    const cleanPerms = (list) => {
        if (!Array.isArray(list)) throw bad('permissions must be a list');
        return [...new Set(list.filter((p) => p === '*' || ALL_PERMISSIONS.includes(p)))];
    };

    r.get('/roles', perm('users.manage'), async (req, res) => {
        res.json({
            roles: await db.all('SELECT * FROM roles ORDER BY builtin DESC, name'),
            mappings: await db.all(`SELECT m.id, m.provider, m.claim_value AS "claimValue", m.role_id AS "roleId", r.name AS "roleName"
                                    FROM role_mappings m JOIN roles r ON r.id = m.role_id ORDER BY m.provider, m.claim_value`),
        });
    });
    r.post('/roles', perm('users.manage'), async (req, res) => {
        const name = str(req.body.name, 60);
        if (!name) throw bad('Name is required');
        const id = await insertId('INSERT INTO roles (name, description, permissions) VALUES (?, ?, ?)',
            name, str(req.body.description, 200), JSON.stringify(cleanPerms(req.body.permissions || [])));
        await audit.log(req, 'role.create', `role:${id}`, { name });
        res.json({ id });
    });
    r.patch('/roles/:id', perm('users.manage'), async (req, res) => {
        const id = idOf(req);
        const role = await db.get('SELECT * FROM roles WHERE id = ?', id);
        if (!role) throw bad('Role not found', 404);
        if (role.builtin) throw bad('The Administrator role cannot be changed');
        const name = req.body.name !== undefined ? str(req.body.name, 60) : role.name;
        if (!name) throw bad('Name is required');
        const perms = req.body.permissions !== undefined ? cleanPerms(req.body.permissions) : role.permissions;
        await db.run('UPDATE roles SET name = ?, description = ?, permissions = ? WHERE id = ?',
            name, req.body.description !== undefined ? str(req.body.description, 200) : role.description, JSON.stringify(perms), id);
        await audit.log(req, 'role.update', `role:${id}`, { name, permissions: perms });
        res.json({ ok: true });
    });
    r.delete('/roles/:id', perm('users.manage'), async (req, res) => {
        const id = idOf(req);
        const role = await db.get('SELECT * FROM roles WHERE id = ?', id);
        if (!role) throw bad('Role not found', 404);
        if (role.builtin) throw bad('The Administrator role cannot be deleted');
        await db.run('DELETE FROM roles WHERE id = ?', id);
        await audit.log(req, 'role.delete', `role:${id}`, { name: role.name });
        res.json({ ok: true });
    });

    r.post('/role-mappings', perm('users.manage'), async (req, res) => {
        const provider = str(req.body.provider, 40) || config.oidc.providerName;
        const claimValue = str(req.body.claimValue, 200);
        const roleId = Number(req.body.roleId);
        if (!claimValue || !Number.isInteger(roleId)) throw bad('A claim value and a role are required');
        const id = await insertId('INSERT INTO role_mappings (provider, claim_value, role_id) VALUES (?, ?, ?)', provider, claimValue, roleId);
        await audit.log(req, 'role_mapping.create', `role:${roleId}`, { provider, claimValue });
        res.json({ id });
    });
    r.delete('/role-mappings/:id', perm('users.manage'), async (req, res) => {
        await db.run('DELETE FROM role_mappings WHERE id = ?', idOf(req));
        await audit.log(req, 'role_mapping.delete', `mapping:${req.params.id}`);
        res.json({ ok: true });
    });

    r.get('/users', perm('users.manage'), async (req, res) => {
        const roles = await db.all('SELECT user_id, role_id, source FROM user_roles');
        res.json((await db.all('SELECT * FROM users ORDER BY provider, display_name')).map((u) => ({
            id: u.id,
            provider: u.provider,
            username: u.username,
            displayName: u.display_name,
            email: u.email,
            active: u.active,
            lastLoginAt: u.last_login_at,
            roles: roles.filter((x) => x.user_id === u.id).map((x) => ({ roleId: x.role_id, source: x.source })),
        })));
    });
    r.patch('/users/:id', perm('users.manage'), async (req, res) => {
        const id = idOf(req);
        const user = await db.get('SELECT * FROM users WHERE id = ?', id);
        if (!user) throw bad('User not found', 404);
        const isLocalAdmin = user.provider === 'local' && user.subject === 'admin';
        await db.tx(async () => {
            if (req.body.active !== undefined) {
                if (isLocalAdmin && !req.body.active) throw bad('Remove ADMIN_PASSWORD from the environment to turn off the local admin');
                await db.run('UPDATE users SET active = ? WHERE id = ?', Boolean(req.body.active), id);
                if (!req.body.active) await ctx.sessions.destroyForUser(id);
            }
            if (Array.isArray(req.body.roleIds)) {
                if (isLocalAdmin) throw bad('The local admin always has the Administrator role');
                await db.run("DELETE FROM user_roles WHERE user_id = ? AND source = 'manual'", id);
                for (const roleId of new Set(req.body.roleIds.map(Number).filter(Number.isInteger))) {
                    await db.run("INSERT INTO user_roles (user_id, role_id, source) VALUES (?, ?, 'manual') ON CONFLICT DO NOTHING", id, roleId);
                }
            }
        });
        await audit.log(req, 'user.update', `user:${id}`, { active: req.body.active, roleIds: req.body.roleIds });
        res.json({ ok: true });
    });

    // ---------- settings & audit ----------
    r.get('/settings', perm('settings.manage'), (req, res) => res.json(settings.public()));
    // The holidays to pick from, with their colors and next dates. previewUrl opens a real
    // screen in a holiday's colors, for those allowed to see screen links.
    r.get('/holidays', perm('settings.manage'), async (req, res) => {
        const screen = canSeeTokens(req) ? await db.get('SELECT token FROM screens WHERE active ORDER BY id LIMIT 1') : null;
        res.json(holidays.list().map((h) => ({
            ...h, previewUrl: screen ? `/s/${screen.token}?holiday=${h.key}` : null,
        })));
    });

    // April Fools' Day: whether it is on, the gags, and a link that shows each on a real screen.
    r.get('/april-fools', perm('settings.manage'), async (req, res) => {
        const screen = canSeeTokens(req) ? await db.get('SELECT token FROM screens WHERE active ORDER BY id LIMIT 1') : null;
        const info = aprilFools.describe();
        res.json({ ...info, gags: info.gags.map((g) => ({ ...g, previewUrl: screen ? `/s/${screen.token}?fools=${g.key}` : null })) });
    });

    r.patch('/settings', perm('settings.manage'), async (req, res) => {
        const body = req.body || {};
        if (body.logo_id && !await logos.meta(Number(body.logo_id))) throw bad('That logo no longer exists');
        const diff = await settings.update(body);
        if (Object.keys(diff).length) {
            await audit.log(req, 'settings.update', null, diff);
            if ('weather_lat' in diff || 'weather_lon' in diff) weather.reload();
            if ('qr_editing' in diff) realtime.qrChanged();
            await changed();
        }
        res.json(settings.public());
    });

    r.get('/audit', perm('audit.view'), async (req, res) => {
        const before = req.query.before ? Number(req.query.before) : null;
        res.json(await audit.list({ limit: 200, before }));
    });

    return r;
};
