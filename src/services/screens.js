'use strict';

const crypto = require('crypto');

const newToken = () => crypto.randomBytes(24).toString('base64url');
const THEMES = ['auto', 'light', 'dark'];
const LOGO_MODES = ['default', 'custom', 'none'];
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

module.exports = function screenService(db) {
    const WITH_LOCATION = `SELECT s.*, l.name AS location_name FROM screens s
                           LEFT JOIN locations l ON l.id = s.location_id`;

    const get = (id) => db.get('SELECT * FROM screens WHERE id = ?', id);

    const unitIds = (screen) => (Array.isArray(screen.unit_ids) ? screen.unit_ids.map(Number) : null);

    function clean(input, existing = {}) {
        const s = { ...existing };
        if (input.name !== undefined) s.name = String(input.name).trim().slice(0, 80);
        if (input.locationId !== undefined) s.location_id = input.locationId ? Number(input.locationId) : null;
        if (input.unitIds !== undefined) {
            s.unit_ids = Array.isArray(input.unitIds) && input.unitIds.length
                ? input.unitIds.map(Number).filter(Number.isInteger) : null;
        }
        for (const [k, col] of [['showQr', 'show_qr'], ['showWeather', 'show_weather'],
            ['showAnnouncements', 'show_announcements'], ['active', 'active']]) {
            if (input[k] !== undefined) s[col] = Boolean(input[k]);
        }
        if (input.theme !== undefined) {
            if (!THEMES.includes(input.theme)) throw bad('Theme must be auto, light or dark');
            s.theme = input.theme;
        }
        if (input.logoMode !== undefined) {
            if (!LOGO_MODES.includes(input.logoMode)) throw bad('Bad logo choice');
            s.logo_mode = input.logoMode;
        }
        if (input.logoId !== undefined) s.logo_id = input.logoId ? Number(input.logoId) : null;
        if (s.logo_mode === 'custom' && !s.logo_id) throw bad('Pick a logo for this screen');
        if (s.logo_mode !== 'custom') s.logo_id = null;
        if (!s.name) throw bad('Name is required');
        return s;
    }

    const params = (s) => [s.name, s.location_id, s.unit_ids ? JSON.stringify(s.unit_ids) : null, s.show_qr, s.show_weather,
        s.show_announcements, s.theme, s.logo_mode, s.logo_id, s.active];

    async function create(input) {
        const s = clean(input, {
            show_qr: true, show_weather: true, show_announcements: true, active: true, theme: 'auto',
            logo_mode: 'default', logo_id: null, unit_ids: null, location_id: null,
        });
        const r = await db.run(`INSERT INTO screens (name, location_id, unit_ids, show_qr, show_weather, show_announcements,
                                theme, logo_mode, logo_id, active, token)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`, ...params(s), newToken());
        return r.rows[0];
    }

    async function update(id, input) {
        const existing = await get(id);
        if (!existing) return null;
        const s = clean(input, existing);
        const r = await db.run(`UPDATE screens SET name = ?, location_id = ?, unit_ids = ?, show_qr = ?, show_weather = ?,
                                show_announcements = ?, theme = ?, logo_mode = ?, logo_id = ?, active = ?
                                WHERE id = ? RETURNING *`, ...params(s), id);
        return r.rows[0];
    }

    // New URL token and new QR signing epoch: the old screen URL and any QR codes it showed
    // stop working, and edit sessions opened from it end.
    const regenerate = (id) => db.tx(async () => {
        await db.run("DELETE FROM sessions WHERE kind = 'qr' AND screen_id = ?", id);
        return (await db.run('UPDATE screens SET token = ?, qr_epoch = qr_epoch + 1 WHERE id = ? RETURNING *', newToken(), id)).rows[0];
    });

    return {
        get,
        getWithLocation: (id) => db.get(`${WITH_LOCATION} WHERE s.id = ?`, id),
        byToken: async (t) => (t ? db.get('SELECT * FROM screens WHERE token = ?', String(t)) : undefined),
        list: () => db.all(`${WITH_LOCATION} ORDER BY s.name`),
        unitIds,
        create,
        update,
        regenerate,
        remove: async (id) => (await db.run('DELETE FROM screens WHERE id = ?', id)).changes > 0,
        markConnected: (id) => db.run('UPDATE screens SET last_connected_at = unixepoch() WHERE id = ?', id),
    };
};
