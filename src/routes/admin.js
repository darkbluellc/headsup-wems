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
    const { db, auth, audit, realtime, screens, drivers, settings, weather, baseUrl, config, oidc } = ctx;
    const r = express.Router();
    r.use(auth.requireUser);
    const perm = auth.requirePerm;
    const changed = (date = null) => realtime.boardChanged(date);

    r.get('/meta', (req, res) => {
        res.json({
            me: { name: req.principal.name, provider: req.principal.provider, permissions: [...req.principal.permissions] },
            permissions: PERMISSIONS,
            oidc: { enabled: oidc.enabled, providerName: config.oidc.providerName, roleClaim: config.oidc.roleClaim },
            baseUrl: baseUrl(req),
            publicUrlSet: Boolean(config.publicUrl),
            driverCommands: drivers.COMMANDS,
        });
    });

    // Reference data most admin pages need; readable with any admin-side permission.
    r.get('/catalog', (req, res) => {
        res.json({
            sections: db.prepare('SELECT * FROM sections ORDER BY sort, id').all(),
            units: db.prepare('SELECT * FROM units ORDER BY sort, name').all(),
            vehicles: db.prepare('SELECT * FROM vehicles ORDER BY number').all(),
            locations: db.prepare('SELECT * FROM locations ORDER BY name').all(),
        });
    });

    // ---------- sections ----------
    r.post('/sections', perm('units.manage'), (req, res) => {
        const name = str(req.body.name);
        if (!name) throw bad('Name is required');
        const sort = db.prepare('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM sections').get().s;
        const info = db.prepare('INSERT INTO sections (name, sort) VALUES (?, ?)').run(name, sort);
        audit.log(req, 'section.create', `section:${info.lastInsertRowid}`, { name });
        changed();
        res.json({ id: info.lastInsertRowid });
    });
    r.patch('/sections/:id', perm('units.manage'), (req, res) => {
        const name = str(req.body.name);
        if (!name) throw bad('Name is required');
        db.prepare('UPDATE sections SET name = ? WHERE id = ?').run(name, idOf(req));
        audit.log(req, 'section.update', `section:${req.params.id}`, { name });
        changed();
        res.json({ ok: true });
    });
    r.delete('/sections/:id', perm('units.manage'), (req, res) => {
        db.prepare('DELETE FROM sections WHERE id = ?').run(idOf(req));
        audit.log(req, 'section.delete', `section:${req.params.id}`);
        changed();
        res.json({ ok: true });
    });
    r.post('/sections/reorder', perm('units.manage'), (req, res) => {
        const upd = db.prepare('UPDATE sections SET sort = ? WHERE id = ?');
        db.transaction((ids) => ids.forEach((id, i) => upd.run(i, Number(id))))(req.body.ids || []);
        changed();
        res.json({ ok: true });
    });

    // ---------- units & standard shifts ----------
    function unitInput(body, existing = {}) {
        const u = { ...existing };
        if (body.name !== undefined) u.name = str(body.name, 40);
        if (body.kind !== undefined) u.kind = ['als', 'bls', 'command', 'other'].includes(body.kind) ? body.kind : 'other';
        if (body.sectionId !== undefined) u.section_id = body.sectionId ? Number(body.sectionId) : null;
        if (body.defaultVehicleId !== undefined) u.default_vehicle_id = body.defaultVehicleId ? Number(body.defaultVehicleId) : null;
        if (body.active !== undefined) u.active = body.active ? 1 : 0;
        if (!u.name) throw bad('Name is required');
        return u;
    }

    function cleanTemplates(list) {
        if (!Array.isArray(list)) throw bad('templates must be a list');
        return list.map((t, i) => {
            const days = Number(t.days);
            const seats = Number(t.seats);
            if (!Number.isInteger(days) || days < 1 || days > 127) throw bad(`Shift ${i + 1}: pick at least one day`);
            if (!isTime(t.start) || !isTime(t.end)) throw bad(`Shift ${i + 1}: start and end times are required`);
            if (!Number.isInteger(seats) || seats < 1 || seats > 12) throw bad(`Shift ${i + 1}: crew size must be 1 to 12`);
            let seatTimes = null;
            if (Array.isArray(t.seatTimes) && t.seatTimes.some(Boolean)) {
                seatTimes = Array.from({ length: seats }, (_, s) => {
                    const st = t.seatTimes[s];
                    if (!st) return null;
                    if (!isTime(st.start) || !isTime(st.end)) throw bad(`Shift ${i + 1}: crew member ${s + 1} needs a start and end time`);
                    return st.start === t.start && st.end === t.end ? null : { start: st.start, end: st.end };
                });
                if (!seatTimes.some(Boolean)) seatTimes = null;
            }
            return { days, start: t.start, end: t.end, seats, seatTimes, sort: i };
        });
    }

    const presentTemplate = (t) => ({
        id: t.id, days: t.days, start: t.start_time, end: t.end_time, seats: t.seats,
        seatTimes: t.seat_times ? JSON.parse(t.seat_times) : null,
    });

    r.get('/units/:id/templates', perm('units.manage'), (req, res) => {
        res.json(db.prepare('SELECT * FROM shift_templates WHERE unit_id = ? ORDER BY sort, start_time, id').all(idOf(req)).map(presentTemplate));
    });

    // Replaces all of a unit's standard shifts. Each shift carries a set of weekdays, so a
    // whole week (or weekdays vs. weekends) is set in one go.
    r.put('/units/:id/templates', perm('units.manage'), (req, res) => {
        const unitId = idOf(req);
        if (!db.prepare('SELECT 1 FROM units WHERE id = ?').get(unitId)) throw bad('Unit not found', 404);
        const list = cleanTemplates(req.body.templates);
        db.transaction(() => {
            db.prepare('DELETE FROM shift_templates WHERE unit_id = ?').run(unitId);
            const ins = db.prepare(`INSERT INTO shift_templates (unit_id, days, start_time, end_time, seats, seat_times, sort)
                                    VALUES (?, ?, ?, ?, ?, ?, ?)`);
            for (const t of list) ins.run(unitId, t.days, t.start, t.end, t.seats, t.seatTimes ? JSON.stringify(t.seatTimes) : null, t.sort);
        })();
        audit.log(req, 'unit.templates', `unit:${unitId}`, { shifts: list.length });
        changed();
        res.json({ ok: true });
    });

    r.post('/units', perm('units.manage'), (req, res) => {
        const u = unitInput(req.body, { kind: 'other', section_id: null, default_vehicle_id: null, active: 1 });
        const sort = db.prepare('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM units').get().s;
        const info = db.prepare('INSERT INTO units (name, kind, section_id, sort, default_vehicle_id, active) VALUES (?, ?, ?, ?, ?, ?)')
            .run(u.name, u.kind, u.section_id, sort, u.default_vehicle_id, u.active);
        // Optionally start from another unit's standard shifts.
        if (req.body.copyTemplatesFrom) {
            db.prepare(`INSERT INTO shift_templates (unit_id, days, start_time, end_time, seats, seat_times, sort)
                        SELECT ?, days, start_time, end_time, seats, seat_times, sort FROM shift_templates WHERE unit_id = ?`)
                .run(info.lastInsertRowid, Number(req.body.copyTemplatesFrom));
        }
        audit.log(req, 'unit.create', `unit:${info.lastInsertRowid}`, { name: u.name });
        changed();
        res.json({ id: info.lastInsertRowid });
    });
    r.patch('/units/:id', perm('units.manage'), (req, res) => {
        const id = idOf(req);
        const existing = db.prepare('SELECT * FROM units WHERE id = ?').get(id);
        if (!existing) throw bad('Unit not found', 404);
        const u = unitInput(req.body, existing);
        db.prepare('UPDATE units SET name = ?, kind = ?, section_id = ?, default_vehicle_id = ?, active = ? WHERE id = ?')
            .run(u.name, u.kind, u.section_id, u.default_vehicle_id, u.active, id);
        audit.log(req, 'unit.update', `unit:${id}`, { name: u.name });
        changed();
        res.json({ ok: true });
    });
    r.delete('/units/:id', perm('units.manage'), (req, res) => {
        const id = idOf(req);
        const u = db.prepare('SELECT name FROM units WHERE id = ?').get(id);
        db.prepare('DELETE FROM units WHERE id = ?').run(id);
        audit.log(req, 'unit.delete', `unit:${id}`, u);
        changed();
        res.json({ ok: true });
    });
    r.post('/units/reorder', perm('units.manage'), (req, res) => {
        const upd = db.prepare('UPDATE units SET sort = ? WHERE id = ?');
        db.transaction((ids) => ids.forEach((id, i) => upd.run(i, Number(id))))(req.body.ids || []);
        changed();
        res.json({ ok: true });
    });

    // ---------- vehicles ----------
    r.post('/vehicles', perm('vehicles.manage'), (req, res) => {
        const number = str(req.body.number, 20);
        if (!number) throw bad('Number is required');
        const info = db.prepare('INSERT INTO vehicles (number, description) VALUES (?, ?)').run(number, str(req.body.description, 120));
        audit.log(req, 'vehicle.create', `vehicle:${info.lastInsertRowid}`, { number });
        res.json({ id: info.lastInsertRowid });
    });
    r.patch('/vehicles/:id', perm('vehicles.manage'), (req, res) => {
        const id = idOf(req);
        const v = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id);
        if (!v) throw bad('Vehicle not found', 404);
        const number = req.body.number !== undefined ? str(req.body.number, 20) : v.number;
        if (!number) throw bad('Number is required');
        db.prepare('UPDATE vehicles SET number = ?, description = ?, active = ? WHERE id = ?').run(
            number,
            req.body.description !== undefined ? str(req.body.description, 120) : v.description,
            req.body.active !== undefined ? (req.body.active ? 1 : 0) : v.active,
            id,
        );
        audit.log(req, 'vehicle.update', `vehicle:${id}`, { number });
        changed();
        res.json({ ok: true });
    });
    r.delete('/vehicles/:id', perm('vehicles.manage'), (req, res) => {
        const id = idOf(req);
        const v = db.prepare('SELECT number FROM vehicles WHERE id = ?').get(id);
        db.prepare('DELETE FROM vehicles WHERE id = ?').run(id);
        audit.log(req, 'vehicle.delete', `vehicle:${id}`, v);
        changed();
        res.json({ ok: true });
    });

    // ---------- people (saved crew roster) ----------
    const cleanName = (v) => ctx.board.cleanPerson(v);
    r.get('/people', perm('people.manage'), (req, res) => {
        res.json(db.prepare('SELECT id, name, use_count AS useCount, last_used_at AS lastUsedAt FROM people ORDER BY name').all());
    });
    r.post('/people', perm('people.manage'), (req, res) => {
        // Accepts one name or many (one per line) so a roster can be pasted in.
        const names = [...new Set(String(req.body.names ?? req.body.name ?? '').split(/\r?\n/).map(cleanName).filter(Boolean))];
        if (!names.length) throw bad('Enter at least one name');
        const ins = db.prepare('INSERT OR IGNORE INTO people (name) VALUES (?)');
        const added = db.transaction(() => names.reduce((n, name) => n + ins.run(name).changes, 0))();
        audit.log(req, 'person.create', null, { added, of: names.length });
        res.json({ added, skipped: names.length - added });
    });
    r.patch('/people/:id', perm('people.manage'), (req, res) => {
        const id = idOf(req);
        const person = db.prepare('SELECT * FROM people WHERE id = ?').get(id);
        if (!person) throw bad('Person not found', 404);
        const name = cleanName(req.body.name);
        if (!name) throw bad('Name is required');
        // Fixing a name also fixes it on today's and future boards.
        db.transaction(() => {
            db.prepare('UPDATE people SET name = ? WHERE id = ?').run(name, id);
            db.prepare('UPDATE day_slots SET person = ? WHERE person = ? COLLATE NOCASE AND date >= ?').run(name, person.name, ctx.today());
        })();
        audit.log(req, 'person.update', `person:${id}`, { from: person.name, to: name });
        changed();
        res.json({ ok: true });
    });
    r.delete('/people/:id', perm('people.manage'), (req, res) => {
        const id = idOf(req);
        const person = db.prepare('SELECT name FROM people WHERE id = ?').get(id);
        db.prepare('DELETE FROM people WHERE id = ?').run(id);
        audit.log(req, 'person.delete', `person:${id}`, person);
        res.json({ ok: true });
    });

    // ---------- locations ----------
    r.post('/locations', perm('locations.manage'), (req, res) => {
        const name = str(req.body.name);
        if (!name) throw bad('Name is required');
        const info = db.prepare('INSERT INTO locations (name, address) VALUES (?, ?)').run(name, str(req.body.address, 200));
        audit.log(req, 'location.create', `location:${info.lastInsertRowid}`, { name });
        res.json({ id: info.lastInsertRowid });
    });
    r.patch('/locations/:id', perm('locations.manage'), (req, res) => {
        const name = str(req.body.name);
        if (!name) throw bad('Name is required');
        db.prepare('UPDATE locations SET name = ?, address = ? WHERE id = ?').run(name, str(req.body.address, 200), idOf(req));
        audit.log(req, 'location.update', `location:${req.params.id}`, { name });
        changed();
        res.json({ ok: true });
    });
    r.delete('/locations/:id', perm('locations.manage'), (req, res) => {
        db.prepare('DELETE FROM locations WHERE id = ?').run(idOf(req));
        audit.log(req, 'location.delete', `location:${req.params.id}`);
        changed();
        res.json({ ok: true });
    });

    // ---------- announcements (the notes panel on screens) ----------
    function announcementInput(body) {
        const text = str(body.body, 500);
        if (!text) throw bad('Text is required');
        const start = body.startDate || null;
        const end = body.endDate || null;
        if ((start && !isDate(start)) || (end && !isDate(end))) throw bad('Bad date');
        if (start && end && end < start) throw bad('The end date is before the start date');
        return { text, start, end };
    }
    r.get('/announcements', perm('announcements.manage'), (req, res) => {
        res.json(db.prepare('SELECT * FROM announcements ORDER BY sort, id').all());
    });
    r.post('/announcements', perm('announcements.manage'), (req, res) => {
        const a = announcementInput(req.body);
        const sort = db.prepare('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM announcements').get().s;
        const info = db.prepare('INSERT INTO announcements (body, start_date, end_date, sort) VALUES (?, ?, ?, ?)').run(a.text, a.start, a.end, sort);
        audit.log(req, 'announcement.create', `announcement:${info.lastInsertRowid}`, a);
        changed();
        res.json({ id: info.lastInsertRowid });
    });
    r.patch('/announcements/:id', perm('announcements.manage'), (req, res) => {
        const a = announcementInput(req.body);
        db.prepare('UPDATE announcements SET body = ?, start_date = ?, end_date = ? WHERE id = ?').run(a.text, a.start, a.end, idOf(req));
        audit.log(req, 'announcement.update', `announcement:${req.params.id}`, a);
        changed();
        res.json({ ok: true });
    });
    r.delete('/announcements/:id', perm('announcements.manage'), (req, res) => {
        db.prepare('DELETE FROM announcements WHERE id = ?').run(idOf(req));
        audit.log(req, 'announcement.delete', `announcement:${req.params.id}`);
        changed();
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
            showQr: Boolean(s.show_qr),
            showWeather: Boolean(s.show_weather),
            showAnnouncements: Boolean(s.show_announcements),
            theme: s.theme,
            active: Boolean(s.active),
            lastConnectedAt: s.last_connected_at,
            // The URL is the screen's credential, so only screen managers get it.
            url: canSeeTokens(req) ? `${baseUrl(req)}/s/${s.token}` : null,
        };
    }
    r.get('/screens', perm('screens.view', 'screens.manage'), (req, res) => {
        res.json({ screens: screens.list().map((s) => presentScreen(req, s)), connected: realtime.screenStatus() });
    });
    r.post('/screens', perm('screens.manage'), (req, res) => {
        const s = screens.create(req.body || {});
        audit.log(req, 'screen.create', `screen:${s.id}`, { name: s.name });
        res.json(presentScreen(req, screens.getWithLocation(s.id)));
    });
    r.patch('/screens/:id', perm('screens.manage'), (req, res) => {
        const s = screens.update(idOf(req), req.body || {});
        if (!s) throw bad('Screen not found', 404);
        audit.log(req, 'screen.update', `screen:${s.id}`, { name: s.name });
        if (s.active) realtime.screenChanged(s.id);
        else realtime.screenRevoked(s.id);
        res.json(presentScreen(req, screens.getWithLocation(s.id)));
    });
    r.post('/screens/:id/regenerate', perm('screens.manage'), (req, res) => {
        const id = idOf(req);
        if (!screens.get(id)) throw bad('Screen not found', 404);
        realtime.screenRevoked(id);
        const s = screens.regenerate(id);
        audit.log(req, 'screen.regenerate_token', `screen:${id}`, { name: s.name });
        res.json(presentScreen(req, screens.getWithLocation(id)));
    });
    r.post('/screens/:id/reload', perm('screens.manage'), (req, res) => {
        realtime.screenReload(idOf(req));
        res.json({ ok: true });
    });
    r.delete('/screens/:id', perm('screens.manage'), (req, res) => {
        const id = idOf(req);
        const s = screens.get(id);
        realtime.screenRevoked(id);
        screens.remove(id);
        audit.log(req, 'screen.delete', `screen:${id}`, s && { name: s.name });
        res.json({ ok: true });
    });

    // ---------- drivers ----------
    r.get('/drivers', perm('drivers.view', 'drivers.manage'), (req, res) => {
        res.json({ drivers: drivers.list(), offlineAfterSeconds: config.drivers.offlineAfterSeconds });
    });
    r.get('/drivers/:id', perm('drivers.view', 'drivers.manage'), (req, res) => {
        const d = drivers.get(req.params.id);
        if (!d) throw bad('Driver not found', 404);
        res.json({ driver: d, events: drivers.events(d.id), commands: drivers.commands(d.id) });
    });
    r.patch('/drivers/:id', perm('drivers.manage'), (req, res) => {
        const d = drivers.update(req.params.id, req.body || {});
        if (!d) throw bad('Driver not found', 404);
        audit.log(req, 'driver.update', `driver:${d.id}`, { name: d.name, locationId: d.locationId });
        realtime.driversChanged(d.id);
        res.json(d);
    });
    r.post('/drivers/:id/commands', perm('drivers.manage'), (req, res) => {
        const id = drivers.queueCommand(req.params.id, String(req.body.type || ''), req.principal.name);
        if (!id) throw bad('Driver not found', 404);
        audit.log(req, 'driver.command', `driver:${req.params.id}`, { type: req.body.type });
        realtime.driversChanged(req.params.id);
        res.json({ id });
    });
    r.delete('/drivers/:id', perm('drivers.manage'), (req, res) => {
        const d = drivers.get(req.params.id);
        drivers.remove(req.params.id);
        audit.log(req, 'driver.delete', `driver:${req.params.id}`, d && { name: d.name });
        realtime.driversChanged(req.params.id);
        res.json({ ok: true });
    });

    // ---------- roles, users, identity-provider mappings ----------
    const cleanPerms = (list) => {
        if (!Array.isArray(list)) throw bad('permissions must be a list');
        return [...new Set(list.filter((p) => p === '*' || ALL_PERMISSIONS.includes(p)))];
    };
    const presentRole = (role) => ({ ...role, permissions: JSON.parse(role.permissions), builtin: Boolean(role.builtin) });

    r.get('/roles', perm('users.manage'), (req, res) => {
        res.json({
            roles: db.prepare('SELECT * FROM roles ORDER BY builtin DESC, name').all().map(presentRole),
            mappings: db.prepare(`SELECT m.id, m.provider, m.claim_value AS claimValue, m.role_id AS roleId, r.name AS roleName
                                  FROM role_mappings m JOIN roles r ON r.id = m.role_id ORDER BY m.provider, m.claim_value`).all(),
        });
    });
    r.post('/roles', perm('users.manage'), (req, res) => {
        const name = str(req.body.name, 60);
        if (!name) throw bad('Name is required');
        const info = db.prepare('INSERT INTO roles (name, description, permissions) VALUES (?, ?, ?)')
            .run(name, str(req.body.description, 200), JSON.stringify(cleanPerms(req.body.permissions || [])));
        audit.log(req, 'role.create', `role:${info.lastInsertRowid}`, { name });
        res.json({ id: info.lastInsertRowid });
    });
    r.patch('/roles/:id', perm('users.manage'), (req, res) => {
        const id = idOf(req);
        const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(id);
        if (!role) throw bad('Role not found', 404);
        if (role.builtin) throw bad('The Administrator role cannot be changed');
        const name = req.body.name !== undefined ? str(req.body.name, 60) : role.name;
        if (!name) throw bad('Name is required');
        const perms = req.body.permissions !== undefined ? JSON.stringify(cleanPerms(req.body.permissions)) : role.permissions;
        db.prepare('UPDATE roles SET name = ?, description = ?, permissions = ? WHERE id = ?')
            .run(name, req.body.description !== undefined ? str(req.body.description, 200) : role.description, perms, id);
        audit.log(req, 'role.update', `role:${id}`, { name, permissions: JSON.parse(perms) });
        res.json({ ok: true });
    });
    r.delete('/roles/:id', perm('users.manage'), (req, res) => {
        const id = idOf(req);
        const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(id);
        if (!role) throw bad('Role not found', 404);
        if (role.builtin) throw bad('The Administrator role cannot be deleted');
        db.prepare('DELETE FROM roles WHERE id = ?').run(id);
        audit.log(req, 'role.delete', `role:${id}`, { name: role.name });
        res.json({ ok: true });
    });

    r.post('/role-mappings', perm('users.manage'), (req, res) => {
        const provider = str(req.body.provider, 40) || config.oidc.providerName;
        const claimValue = str(req.body.claimValue, 200);
        const roleId = Number(req.body.roleId);
        if (!claimValue || !Number.isInteger(roleId)) throw bad('A claim value and a role are required');
        const info = db.prepare('INSERT INTO role_mappings (provider, claim_value, role_id) VALUES (?, ?, ?)').run(provider, claimValue, roleId);
        audit.log(req, 'role_mapping.create', `role:${roleId}`, { provider, claimValue });
        res.json({ id: info.lastInsertRowid });
    });
    r.delete('/role-mappings/:id', perm('users.manage'), (req, res) => {
        db.prepare('DELETE FROM role_mappings WHERE id = ?').run(idOf(req));
        audit.log(req, 'role_mapping.delete', `mapping:${req.params.id}`);
        res.json({ ok: true });
    });

    r.get('/users', perm('users.manage'), (req, res) => {
        const roles = db.prepare('SELECT user_id, role_id, source FROM user_roles').all();
        res.json(db.prepare('SELECT * FROM users ORDER BY provider, display_name').all().map((u) => ({
            id: u.id,
            provider: u.provider,
            username: u.username,
            displayName: u.display_name,
            email: u.email,
            active: Boolean(u.active),
            lastLoginAt: u.last_login_at,
            roles: roles.filter((x) => x.user_id === u.id).map((x) => ({ roleId: x.role_id, source: x.source })),
        })));
    });
    r.patch('/users/:id', perm('users.manage'), (req, res) => {
        const id = idOf(req);
        const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
        if (!user) throw bad('User not found', 404);
        const isLocalAdmin = user.provider === 'local' && user.subject === 'admin';
        db.transaction(() => {
            if (req.body.active !== undefined) {
                if (isLocalAdmin && !req.body.active) throw bad('Remove ADMIN_PASSWORD from the environment to turn off the local admin');
                db.prepare('UPDATE users SET active = ? WHERE id = ?').run(req.body.active ? 1 : 0, id);
                if (!req.body.active) ctx.sessions.destroyForUser(id);
            }
            if (Array.isArray(req.body.roleIds)) {
                if (isLocalAdmin) throw bad('The local admin always has the Administrator role');
                db.prepare("DELETE FROM user_roles WHERE user_id = ? AND source = 'manual'").run(id);
                const add = db.prepare("INSERT OR IGNORE INTO user_roles (user_id, role_id, source) VALUES (?, ?, 'manual')");
                for (const roleId of req.body.roleIds) add.run(id, Number(roleId));
            }
        })();
        audit.log(req, 'user.update', `user:${id}`, { active: req.body.active, roleIds: req.body.roleIds });
        res.json({ ok: true });
    });

    // ---------- settings & audit ----------
    r.get('/settings', perm('settings.manage'), (req, res) => res.json(settings.public()));
    r.patch('/settings', perm('settings.manage'), (req, res) => {
        const diff = settings.update(req.body);
        if (Object.keys(diff).length) {
            audit.log(req, 'settings.update', null, diff);
            if ('weather_lat' in diff || 'weather_lon' in diff) weather.reload();
            changed();
        }
        res.json(settings.public());
    });

    r.get('/audit', perm('audit.view'), (req, res) => {
        const before = req.query.before ? Number(req.query.before) : null;
        res.json(audit.list({ limit: 200, before }));
    });

    return r;
};
