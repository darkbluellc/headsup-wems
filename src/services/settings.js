'use strict';

const { isTime } = require('../time');

// Settings admins can change in the UI. app_secret is internal and never exposed.
const EDITABLE = {
    org_name: (v) => String(v).trim().slice(0, 80) || null,
    board_rollover: (v) => (isTime(v) ? v : null),
    qr_edit_days_ahead: (v) => {
        const n = parseInt(v, 10);
        return Number.isInteger(n) && n >= 0 && n <= 14 ? String(n) : null;
    },
    announcements_title: (v) => String(v).trim().slice(0, 40) || null,
    weather_lat: (v) => (v === '' || (Number(v) >= -90 && Number(v) <= 90) ? String(v).trim() : null),
    weather_lon: (v) => (v === '' || (Number(v) >= -180 && Number(v) <= 180) ? String(v).trim() : null),
};

module.exports = function settingsService(db) {
    const cache = new Map(db.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, r.value]));
    const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');

    return {
        get: (k) => cache.get(k),
        public() {
            const out = {};
            for (const k of Object.keys(EDITABLE)) out[k] = cache.get(k) ?? '';
            return out;
        },
        update(patch) {
            const changed = {};
            for (const [k, v] of Object.entries(patch || {})) {
                if (!EDITABLE[k]) continue;
                const clean = EDITABLE[k](v ?? '');
                if (clean === null) throw Object.assign(new Error(`Invalid value for ${k}`), { status: 400 });
                if (cache.get(k) !== clean) {
                    upsert.run(k, clean);
                    cache.set(k, clean);
                    changed[k] = clean;
                }
            }
            return changed;
        },
    };
};
