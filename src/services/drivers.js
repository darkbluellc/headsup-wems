'use strict';

const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const COMMANDS = ['reload', 'reboot', 'restart_agent'];
const MAX_TELEMETRY = 64 * 1024;

module.exports = function driverService(db) {
    const q = {
        get: db.prepare('SELECT * FROM drivers WHERE id = ?'),
        list: db.prepare(`SELECT d.*, l.name AS location_name, s.name AS screen_name FROM drivers d
                          LEFT JOIN locations l ON l.id = d.location_id
                          LEFT JOIN screens s ON s.id = d.screen_id
                          ORDER BY l.name IS NULL, l.name, d.name`),
        one: db.prepare(`SELECT d.*, l.name AS location_name, s.name AS screen_name FROM drivers d
                         LEFT JOIN locations l ON l.id = d.location_id
                         LEFT JOIN screens s ON s.id = d.screen_id WHERE d.id = ?`),
        locationByName: db.prepare('SELECT id FROM locations WHERE lower(name) = lower(?)'),
        event: db.prepare('INSERT INTO driver_events (driver_id, type, details) VALUES (?, ?, ?)'),
        pending: db.prepare('SELECT id, type FROM driver_commands WHERE driver_id = ? AND delivered_at IS NULL ORDER BY id'),
        deliver: db.prepare('UPDATE driver_commands SET delivered_at = unixepoch() WHERE id = ?'),
        // The latest result for a command wins (a reboot can report "rebooting", then a failure).
        result: db.prepare(`UPDATE driver_commands SET completed_at = unixepoch(), ok = ?, message = ?
                            WHERE id = ? AND driver_id = ?`),
    };

    function present(d) {
        if (!d) return null;
        let telemetry = null;
        try {
            telemetry = d.telemetry ? JSON.parse(d.telemetry) : null;
        } catch {
            telemetry = null;
        }
        return {
            id: d.id,
            name: d.name,
            locationId: d.location_id,
            locationName: d.location_name || null,
            screenId: d.screen_id,
            screenName: d.screen_name || null,
            notes: d.notes,
            hostname: d.hostname,
            version: d.version,
            remoteIp: d.remote_ip,
            online: Boolean(d.online),
            firstSeenAt: d.first_seen_at,
            lastSeenAt: d.last_seen_at,
            telemetry,
        };
    }

    const heartbeat = db.transaction((screen, body, remoteIp) => {
        const id = String(body.driverId || '');
        if (!ID_RE.test(id)) throw Object.assign(new Error('Invalid driverId'), { status: 400 });
        let telemetry = body.telemetry && typeof body.telemetry === 'object' ? JSON.stringify(body.telemetry) : null;
        if (telemetry && telemetry.length > MAX_TELEMETRY) telemetry = JSON.stringify({ error: 'telemetry too large' });
        const hostname = body.telemetry && typeof body.telemetry.hostname === 'string' ? body.telemetry.hostname.slice(0, 100) : null;
        const version = typeof body.version === 'string' ? body.version.slice(0, 40) : null;

        let existing = q.get.get(id);
        const events = [];
        if (!existing) {
            const name = String(body.suggestedName || hostname || 'New driver').slice(0, 80);
            const loc = body.suggestedLocation ? q.locationByName.get(String(body.suggestedLocation)) : null;
            db.prepare('INSERT INTO drivers (id, name, location_id, screen_id) VALUES (?, ?, ?, ?)')
                .run(id, name, loc ? loc.id : null, screen.id);
            q.event.run(id, 'registered', JSON.stringify({ screenId: screen.id, remoteIp }));
            events.push('registered');
            existing = q.get.get(id);
        }
        if (!existing.online) {
            q.event.run(id, 'online', JSON.stringify({ remoteIp }));
            events.push('online');
        }
        if (existing.screen_id !== screen.id) {
            q.event.run(id, 'screen_changed', JSON.stringify({ from: existing.screen_id, to: screen.id }));
        }
        db.prepare(`UPDATE drivers SET hostname = ?, version = ?, remote_ip = ?, telemetry = ?, online = 1,
                    last_seen_at = unixepoch(), screen_id = ? WHERE id = ?`)
            .run(hostname, version, remoteIp || null, telemetry, screen.id, id);

        for (const r of Array.isArray(body.commandResults) ? body.commandResults.slice(0, 50) : []) {
            if (Number.isInteger(r && r.id)) q.result.run(r.ok ? 1 : 0, String(r.message || '').slice(0, 500), r.id, id);
        }
        const commands = q.pending.all(id);
        for (const c of commands) q.deliver.run(c.id);
        return { driver: present(q.one.get(id)), commands, events };
    });

    // Marks drivers offline when their heartbeats stop. Returns the ids that changed.
    function sweepOffline(offlineAfterSeconds) {
        const stale = db.prepare('SELECT id FROM drivers WHERE online = 1 AND last_seen_at < unixepoch() - ?')
            .all(offlineAfterSeconds);
        for (const { id } of stale) {
            db.prepare('UPDATE drivers SET online = 0 WHERE id = ?').run(id);
            q.event.run(id, 'offline', null);
        }
        return stale.map((r) => r.id);
    }

    function update(id, input) {
        const d = q.get.get(id);
        if (!d) return null;
        const name = input.name !== undefined ? String(input.name).trim().slice(0, 80) : d.name;
        if (!name) throw Object.assign(new Error('Name is required'), { status: 400 });
        const locationId = input.locationId !== undefined ? (input.locationId ? Number(input.locationId) : null) : d.location_id;
        const notes = input.notes !== undefined ? String(input.notes).slice(0, 1000) : d.notes;
        db.prepare('UPDATE drivers SET name = ?, location_id = ?, notes = ? WHERE id = ?').run(name, locationId, notes, id);
        return present(q.one.get(id));
    }

    function queueCommand(id, type, by) {
        if (!COMMANDS.includes(type)) throw Object.assign(new Error('Unknown command'), { status: 400 });
        if (!q.get.get(id)) return null;
        const r = db.prepare('INSERT INTO driver_commands (driver_id, type, created_by) VALUES (?, ?, ?)').run(id, type, by);
        q.event.run(id, 'command', JSON.stringify({ type, by }));
        return r.lastInsertRowid;
    }

    return {
        heartbeat,
        sweepOffline,
        update,
        queueCommand,
        get: (id) => present(q.one.get(id)),
        list: () => q.list.all().map(present),
        remove: (id) => db.prepare('DELETE FROM drivers WHERE id = ?').run(id).changes > 0,
        events: (id, limit = 50) => db.prepare('SELECT at, type, details FROM driver_events WHERE driver_id = ? ORDER BY id DESC LIMIT ?').all(id, limit),
        commands: (id, limit = 20) => db.prepare('SELECT * FROM driver_commands WHERE driver_id = ? ORDER BY id DESC LIMIT ?').all(id, limit),
        COMMANDS,
    };
};
