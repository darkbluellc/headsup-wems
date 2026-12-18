'use strict';

const crypto = require('crypto');

const newToken = () => crypto.randomBytes(24).toString('base64url');

module.exports = function screenService(db) {
    const q = {
        get: db.prepare('SELECT * FROM screens WHERE id = ?'),
        byToken: db.prepare('SELECT * FROM screens WHERE token = ?'),
        list: db.prepare(`SELECT s.*, l.name AS location_name FROM screens s
                          LEFT JOIN locations l ON l.id = s.location_id ORDER BY s.name`),
        withLocation: db.prepare(`SELECT s.*, l.name AS location_name FROM screens s
                                  LEFT JOIN locations l ON l.id = s.location_id WHERE s.id = ?`),
    };

    function unitIds(screen) {
        if (!screen.unit_ids) return null;
        try {
            const ids = JSON.parse(screen.unit_ids);
            return Array.isArray(ids) ? ids.map(Number) : null;
        } catch {
            return null;
        }
    }

    function clean(input, existing = {}) {
        const s = { ...existing };
        if (input.name !== undefined) s.name = String(input.name).trim().slice(0, 80);
        if (input.locationId !== undefined) s.location_id = input.locationId ? Number(input.locationId) : null;
        if (input.unitIds !== undefined) {
            s.unit_ids = Array.isArray(input.unitIds) && input.unitIds.length
                ? JSON.stringify(input.unitIds.map(Number).filter(Number.isInteger)) : null;
        }
        for (const [k, col] of [['showQr', 'show_qr'], ['showWeather', 'show_weather'],
            ['showAnnouncements', 'show_announcements'], ['active', 'active']]) {
            if (input[k] !== undefined) s[col] = input[k] ? 1 : 0;
        }
        if (input.theme !== undefined) s.theme = input.theme === 'dark' ? 'dark' : 'light';
        if (!s.name) throw Object.assign(new Error('Name is required'), { status: 400 });
        return s;
    }

    function create(input) {
        const s = clean(input, { show_qr: 1, show_weather: 1, show_announcements: 1, active: 1, theme: 'light', unit_ids: null, location_id: null });
        const r = db.prepare(`INSERT INTO screens (name, location_id, token, unit_ids, show_qr, show_weather, show_announcements, theme, active)
                              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(s.name, s.location_id, newToken(), s.unit_ids, s.show_qr, s.show_weather, s.show_announcements, s.theme, s.active);
        return q.get.get(r.lastInsertRowid);
    }

    function update(id, input) {
        const existing = q.get.get(id);
        if (!existing) return null;
        const s = clean(input, existing);
        db.prepare(`UPDATE screens SET name = ?, location_id = ?, unit_ids = ?, show_qr = ?, show_weather = ?,
                    show_announcements = ?, theme = ?, active = ? WHERE id = ?`)
            .run(s.name, s.location_id, s.unit_ids, s.show_qr, s.show_weather, s.show_announcements, s.theme, s.active, id);
        return q.get.get(id);
    }

    // New URL token and new QR signing epoch: the old screen URL and any QR codes it showed
    // stop working, and edit sessions opened from it end.
    function regenerate(id) {
        db.prepare('UPDATE screens SET token = ?, qr_epoch = qr_epoch + 1 WHERE id = ?').run(newToken(), id);
        db.prepare("DELETE FROM sessions WHERE kind = 'qr' AND screen_id = ?").run(id);
        return q.get.get(id);
    }

    return {
        get: (id) => q.get.get(id),
        getWithLocation: (id) => q.withLocation.get(id),
        byToken: (t) => (t ? q.byToken.get(String(t)) : undefined),
        list: () => q.list.all(),
        unitIds,
        create,
        update,
        regenerate,
        remove: (id) => db.prepare('DELETE FROM screens WHERE id = ?').run(id).changes > 0,
        markConnected: (id) => db.prepare('UPDATE screens SET last_connected_at = unixepoch() WHERE id = ?').run(id),
    };
};
