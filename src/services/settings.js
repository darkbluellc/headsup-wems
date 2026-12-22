'use strict';

const { isTime } = require('../time');
const { cleanKeys } = require('./holidays');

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
    // The agency-wide logo ('' = none). The id is checked by the route that sets it.
    logo_id: (v) => (v === '' || /^\d+$/.test(String(v)) ? String(v) : null),
    // Whether scanning the code on a screen lets anyone edit without signing in. Off: the
    // code is not shown and editing needs a sign-in.
    qr_editing: (v) => (v === '1' || v === 1 || v === true || v === 'true' ? '1' : '0'),
    // Whether QR editors may put a hidden or one-off unit on the board for a day.
    qr_add_units: (v) => (v === '1' || v === 1 || v === true || v === 'true' ? '1' : '0'),
    // Whether QR editors may add notes to the screens' notes panel.
    qr_add_notes: (v) => (v === '1' || v === 1 || v === true || v === 'true' ? '1' : '0'),
    // Whether screens play their April Fools' Day gags on April 1.
    april_fools: (v) => (v === '1' || v === 1 || v === true || v === 'true' ? '1' : '0'),
    // The holidays whose colors screens take on, as a comma-separated list ('' = none).
    holiday_themes: (v) => cleanKeys(v).join(','),
};

// Settings are read constantly and change rarely, so they are kept in memory; reads are
// synchronous and writes go to the database first.
module.exports = async function settingsService(db) {
    const cache = new Map((await db.all('SELECT key, value FROM settings')).map((r) => [r.key, r.value]));

    return {
        get: (k) => cache.get(k),
        public() {
            const out = {};
            for (const k of Object.keys(EDITABLE)) out[k] = cache.get(k) ?? '';
            return out;
        },
        async update(patch) {
            const changed = {};
            for (const [k, v] of Object.entries(patch || {})) {
                if (!EDITABLE[k]) continue;
                const clean = EDITABLE[k](v ?? '');
                if (clean === null) throw Object.assign(new Error(`Invalid value for ${k}`), { status: 400 });
                if (cache.get(k) !== clean) {
                    await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', k, clean);
                    cache.set(k, clean);
                    changed[k] = clean;
                }
            }
            return changed;
        },
    };
};
