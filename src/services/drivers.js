'use strict';

const crypto = require('crypto');
const fs = require('fs');

const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const COMMANDS = ['reload', 'reboot', 'restart_agent', 'screenshot', 'update'];
const MAX_TELEMETRY = 64 * 1024;
const MAX_SCREENSHOT = 5 * 1024 * 1024;
const IMAGE = {
    'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
    'image/png': (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
};
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

module.exports = function driverService(db, { driverFile } = {}) {
    // The driver program this server hands out (driver/headsup_driver.py): its version and
    // checksum. A Pi told to update downloads that file and checks it against this checksum.
    let cached = null;
    function release() {
        if (!driverFile) return null;
        try {
            const stat = fs.statSync(driverFile);
            if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
                const data = fs.readFileSync(driverFile);
                const version = /^VERSION = "([^"\n]{1,40})"/m.exec(data.toString('utf8'));
                cached = {
                    mtimeMs: stat.mtimeMs,
                    size: stat.size,
                    version: version ? version[1] : null,
                    sha256: crypto.createHash('sha256').update(data).digest('hex'),
                };
            }
            return { version: cached.version, sha256: cached.sha256, size: cached.size };
        } catch {
            return null;
        }
    }

    const ONE = `SELECT d.*, l.name AS location_name, s.name AS screen_name,
                        p.taken_at AS screenshot_at, p.size AS screenshot_size,
                        u.created_at AS update_at, u.completed_at AS update_done_at, u.ok AS update_ok, u.message AS update_message
                 FROM drivers d
                 LEFT JOIN locations l ON l.id = d.location_id
                 LEFT JOIN screens s ON s.id = d.screen_id
                 LEFT JOIN driver_screenshots p ON p.driver_id = d.id
                 LEFT JOIN LATERAL (SELECT created_at, completed_at, ok, message FROM driver_commands c
                                    WHERE c.driver_id = d.id AND c.type = 'update' ORDER BY c.id DESC LIMIT 1) u ON TRUE`;

    const event = (id, type, details) => db.run('INSERT INTO driver_events (driver_id, type, details) VALUES (?, ?, ?)',
        id, type, details ? JSON.stringify(details) : null);

    function present(d) {
        if (!d) return null;
        const telemetry = d.telemetry && typeof d.telemetry === 'object' ? d.telemetry : null;
        const caps = (telemetry && telemetry.capabilities) || {};
        const current = release();
        const sha256 = telemetry && typeof telemetry.driverSha256 === 'string' ? telemetry.driverSha256 : null;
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
            canScreenshot: Boolean(caps.screenshot),
            // Whether this Pi can replace its own driver, why not if it says so, and whether
            // it is running something other than what this server has.
            canUpdate: Boolean(caps.update),
            updateBlocked: typeof caps.updateBlocked === 'string' ? caps.updateBlocked.slice(0, 200) : null,
            updateAvailable: Boolean(current && (sha256 ? sha256 !== current.sha256 : d.version && d.version !== current.version)),
            // The most recent update asked of this driver, until it has an answer.
            lastUpdate: d.update_at ? {
                requestedAt: d.update_at,
                finishedAt: d.update_done_at,
                ok: d.update_done_at ? Boolean(d.update_ok) : null,
                message: d.update_message || null,
            } : null,
            screenshot: d.screenshot_at ? { takenAt: d.screenshot_at, size: d.screenshot_size } : null,
        };
    }

    const getOne = async (id) => present(await db.get(`${ONE} WHERE d.id = ?`, id));

    const heartbeat = (screen, body, remoteIp) => db.tx(async () => {
        const id = String(body.driverId || '');
        if (!ID_RE.test(id)) throw bad('Invalid driverId');
        let telemetry = body.telemetry && typeof body.telemetry === 'object' ? JSON.stringify(body.telemetry) : null;
        if (telemetry && telemetry.length > MAX_TELEMETRY) telemetry = JSON.stringify({ error: 'telemetry too large' });
        const hostname = body.telemetry && typeof body.telemetry.hostname === 'string' ? body.telemetry.hostname.slice(0, 100) : null;
        const version = typeof body.version === 'string' ? body.version.slice(0, 40) : null;

        const events = [];
        const name = String(body.suggestedName || hostname || 'New driver').slice(0, 80);
        const loc = body.suggestedLocation
            ? await db.get('SELECT id FROM locations WHERE lower(name) = lower(?)', String(body.suggestedLocation)) : null;
        const inserted = await db.run(`INSERT INTO drivers (id, name, location_id, screen_id) VALUES (?, ?, ?, ?)
                                       ON CONFLICT (id) DO NOTHING`, id, name, loc ? loc.id : null, screen.id);
        if (inserted.changes) {
            await event(id, 'registered', { screenId: screen.id, remoteIp });
            events.push('registered');
        }
        const existing = await db.get('SELECT * FROM drivers WHERE id = ? FOR UPDATE', id);
        if (!existing.online) {
            await event(id, 'online', { remoteIp });
            events.push('online');
        }
        if (existing.screen_id !== screen.id) await event(id, 'screen_changed', { from: existing.screen_id, to: screen.id });
        await db.run(`UPDATE drivers SET hostname = ?, version = ?, remote_ip = ?, telemetry = ?, online = TRUE,
                      last_seen_at = unixepoch(), screen_id = ? WHERE id = ?`, hostname, version, remoteIp || null, telemetry, screen.id, id);

        // The latest result for a command wins (a reboot can report "rebooting", then a failure).
        for (const r of Array.isArray(body.commandResults) ? body.commandResults.slice(0, 50) : []) {
            if (Number.isInteger(r && r.id)) {
                await db.run(`UPDATE driver_commands SET completed_at = unixepoch(), ok = ?, message = ?
                              WHERE id = ? AND driver_id = ?`, Boolean(r.ok), String(r.message || '').slice(0, 500), r.id, id);
            }
        }
        const commands = (await db.run(`UPDATE driver_commands SET delivered_at = unixepoch()
                                        WHERE driver_id = ? AND delivered_at IS NULL RETURNING id, type`, id)).rows
            .sort((a, b) => a.id - b.id);
        // An update says which file to expect, so the Pi can refuse anything else.
        const current = release();
        for (const c of commands) {
            if (c.type === 'update' && current) Object.assign(c, { version: current.version, sha256: current.sha256, size: current.size });
        }
        return { driver: await getOne(id), commands, events };
    });

    // Marks drivers offline when their heartbeats stop. Returns the ids that changed.
    async function sweepOffline(offlineAfterSeconds) {
        const stale = (await db.run('UPDATE drivers SET online = FALSE WHERE online AND last_seen_at < unixepoch() - ? RETURNING id',
            offlineAfterSeconds)).rows;
        for (const { id } of stale) await event(id, 'offline', null);
        return stale.map((r) => r.id);
    }

    async function update(id, input) {
        const d = await db.get('SELECT * FROM drivers WHERE id = ?', id);
        if (!d) return null;
        const name = input.name !== undefined ? String(input.name).trim().slice(0, 80) : d.name;
        if (!name) throw bad('Name is required');
        const locationId = input.locationId !== undefined ? (input.locationId ? Number(input.locationId) : null) : d.location_id;
        const notes = input.notes !== undefined ? String(input.notes).slice(0, 1000) : d.notes;
        await db.run('UPDATE drivers SET name = ?, location_id = ?, notes = ? WHERE id = ?', name, locationId, notes, id);
        return getOne(id);
    }

    async function queueCommand(id, type, by) {
        if (!COMMANDS.includes(type)) throw bad('Unknown command');
        if (!await db.get('SELECT 1 FROM drivers WHERE id = ?', id)) return null;
        if (type === 'update') {
            if (!release()) throw bad('This server has no driver program to hand out', 409);
            const waiting = await db.get(`SELECT 1 FROM driver_commands WHERE driver_id = ? AND type = 'update'
                                          AND completed_at IS NULL AND created_at > unixepoch() - 900`, id);
            if (waiting) throw bad('An update is already under way on this driver', 409);
        }
        const r = await db.run('INSERT INTO driver_commands (driver_id, type, created_by) VALUES (?, ?, ?) RETURNING id', id, type, by);
        await event(id, 'command', { type, by });
        return r.rows[0].id;
    }

    // Stores the picture a driver took of its display; only the newest is kept.
    async function saveScreenshot(screen, driverId, commandId, mime, data) {
        const type = String(mime || '').split(';')[0].trim().toLowerCase();
        if (!IMAGE[type]) throw bad('Screenshots must be JPEG or PNG', 415);
        if (!Buffer.isBuffer(data) || !data.length) throw bad('Empty screenshot');
        if (data.length > MAX_SCREENSHOT) throw bad('Screenshot too large', 413);
        if (!IMAGE[type](data)) throw bad('That is not a JPEG or PNG image', 415);
        const d = ID_RE.test(String(driverId || '')) && await db.get('SELECT id, screen_id FROM drivers WHERE id = ?', driverId);
        // The token must be the one for the screen this driver reports on.
        if (!d || d.screen_id !== screen.id) throw bad('Unknown driver', 404);
        await db.run(`INSERT INTO driver_screenshots (driver_id, command_id, mime, data, size) VALUES (?, ?, ?, ?, ?)
                      ON CONFLICT (driver_id) DO UPDATE SET command_id = excluded.command_id, mime = excluded.mime,
                        data = excluded.data, size = excluded.size, taken_at = unixepoch()`,
        d.id, Number.isInteger(commandId) ? commandId : null, type, data, data.length);
        await event(d.id, 'screenshot', { size: data.length });
        return d.id;
    }

    return {
        heartbeat,
        sweepOffline,
        update,
        queueCommand,
        saveScreenshot,
        screenshot: (id) => db.get('SELECT mime, data, taken_at FROM driver_screenshots WHERE driver_id = ?', id),
        get: getOne,
        list: async () => (await db.all(`${ONE} ORDER BY l.name NULLS LAST, d.name`)).map(present),
        remove: async (id) => (await db.run('DELETE FROM drivers WHERE id = ?', id)).changes > 0,
        events: (id, limit = 50) => db.all('SELECT at, type, details FROM driver_events WHERE driver_id = ? ORDER BY id DESC LIMIT ?', id, limit),
        commands: (id, limit = 20) => db.all('SELECT * FROM driver_commands WHERE driver_id = ? ORDER BY id DESC LIMIT ?', id, limit),
        release,
        COMMANDS,
        MAX_SCREENSHOT,
    };
};
