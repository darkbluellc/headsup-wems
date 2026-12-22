'use strict';

// Displays: the browsers that have a screen's address open. A Pi with the driver reports
// on itself (see drivers.js); this is for everything else, such as a smart TV's own
// browser, a stick, or a PC, where the page is all there is. Each browser makes itself an
// id and keeps it, so it is the same display the next time it connects, and tells the
// server what a web page is able to find out: the size of the display, the browser and
// system, the time zone, the network as the browser sees it, and so on. The server adds
// the address the connection came from. A browser cannot learn its own local address, so
// there is no local IP here; only a driver can give that.
//
// What is live (connected now, showing a test pattern) is kept by realtime.js; this file
// keeps what is remembered and tidies what a browser sends.

const { plainIp, isPrivateIp } = require('./drivers');

const KEEP_DAYS = 30; // a display not seen for this long is forgotten
const KEEP_PER_SCREEN = 50; // and only this many are remembered for one screen
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

const cleanId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(v) ? v : null);

// What a browser may report, and as what: n(umber), s(tring), b(oolean), or a group.
const INFO = {
    screen: { width: 'n', height: 'n', availWidth: 'n', availHeight: 'n', colorDepth: 'n' }, // CSS pixels
    window: { width: 'n', height: 'n' },
    pixelRatio: 'n',
    pixels: { width: 'n', height: 'n' }, // the display in real pixels
    orientation: 's',
    fullscreen: 'b',
    hdr: 'b',
    gamut: 's',
    touchPoints: 'n',
    platform: 's',
    model: 's',
    brands: 's',
    mobile: 'b',
    languages: 's',
    timeZone: 's',
    clockOffsetMs: 'n', // the server's clock minus the device's
    cores: 'n',
    memoryGb: 'n',
    gpu: 's',
    online: 'b',
    connection: { type: 's', effectiveType: 's', downlinkMbps: 'n', rttMs: 'n', saveData: 'b' },
    battery: { level: 'n', charging: 'b' },
    visible: 'b',
    wakeLock: 'b',
    offlineCopy: 'b',
    storage: 'b',
    loadedAt: 'n',
    pattern: 's',
};
function tidy(raw, spec) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [key, kind] of Object.entries(spec)) {
        const v = raw[key];
        if (v === undefined || v === null) continue;
        if (typeof kind === 'object') {
            const group = tidy(v, kind);
            if (Object.keys(group).length) out[key] = group;
        } else if (kind === 'n' && typeof v === 'number' && Number.isFinite(v)) out[key] = Math.round(v * 1000) / 1000;
        else if (kind === 's' && typeof v === 'string' && v) out[key] = v.slice(0, 200);
        else if (kind === 'b' && typeof v === 'boolean') out[key] = v;
    }
    return out;
}
const cleanInfo = (raw) => tidy(raw, INFO);

// "Chrome 131 on Android 12" from a User-Agent header, as far as it can be told.
function describeAgent(ua) {
    const s = String(ua || '');
    if (!s) return { browser: null, os: null, text: 'Unknown browser' };
    const m = (re) => (re.exec(s) || [])[1] || null;
    const major = (v) => (v ? v.split(/[._]/)[0] : null);
    const version = (v) => (v ? v.replace(/_/g, '.').split('.').slice(0, 2).join('.').replace(/\.0$/, '') : null);
    const BROWSERS = [
        ['Edge', /Edg(?:e|A|iOS)?\/([\d.]+)/], ['Opera', /OPR\/([\d.]+)/], ['Samsung Internet', /SamsungBrowser\/([\d.]+)/],
        ['Amazon Silk', /Silk\/([\d.]+)/], ['Firefox', /(?:Firefox|FxiOS)\/([\d.]+)/], ['Chrome', /(?:Chrome|CriOS)\/([\d.]+)/],
        ['Safari', /Version\/([\d.]+).*Safari\//],
    ];
    let browser = null;
    for (const [name, re] of BROWSERS) {
        const v = m(re);
        if (v) {
            browser = `${name} ${major(v)}`;
            break;
        }
    }
    let os = null;
    if (/Web0S|webOS/i.test(s)) os = 'LG webOS';
    else if (/Tizen/.test(s)) os = `Samsung Tizen${m(/Tizen ([\d.]+)/) ? ` ${version(m(/Tizen ([\d.]+)/))}` : ''}`;
    else if (/CrKey/.test(s)) os = 'Chromecast';
    else if (/Roku/.test(s)) os = 'Roku';
    else if (/\bAFT[A-Z0-9]+\b/.test(s)) os = `Amazon Fire TV${m(/Android ([\d.]+)/) ? ` (Android ${version(m(/Android ([\d.]+)/))})` : ''}`;
    else if (/Android/.test(s)) os = `Android${m(/Android ([\d.]+)/) ? ` ${version(m(/Android ([\d.]+)/))}` : ''}`;
    else if (/iPad|iPhone|iPod/.test(s)) os = `${m(/(iPad|iPhone|iPod)/)} iOS${m(/OS ([\d_]+)/) ? ` ${version(m(/OS ([\d_]+)/))}` : ''}`;
    else if (/CrOS/.test(s)) os = 'ChromeOS';
    else if (/Windows NT/.test(s)) os = m(/Windows NT ([\d.]+)/) === '10.0' ? 'Windows 10 or 11' : `Windows NT ${m(/Windows NT ([\d.]+)/)}`;
    else if (/Mac OS X/.test(s)) os = 'macOS';
    else if (/Xbox/.test(s)) os = 'Xbox';
    else if (/PlayStation/.test(s)) os = 'PlayStation';
    else if (/Linux/.test(s)) os = /aarch64|arm/i.test(s) ? 'Linux (ARM)' : 'Linux';
    else if (/X11/.test(s)) os = 'Unix';
    if (/SMART-TV|SmartTV|\bTV\b/i.test(s) && os && !/TV|webOS|Tizen|Chromecast|Roku/.test(os)) os += ' TV';
    return { browser, os, text: [browser || 'Unknown browser', os].filter(Boolean).join(' on ') };
}

module.exports = function displayService(db) {
    const one = (screenId, id) => db.get('SELECT * FROM screen_displays WHERE screen_id = ? AND id = ?', screenId, id);

    return {
        cleanId,
        cleanInfo,
        // A display connected (or sent what it knows). `info` and `driverId` are kept as
        // they were when not given.
        async seen({ screenId, id, ip, userAgent, info, driverId }) {
            await db.run(`INSERT INTO screen_displays (screen_id, id, ip, user_agent, info, driver_id, last_seen_at)
                          VALUES (?, ?, ?, ?, ?, ?, unixepoch())
                          ON CONFLICT (screen_id, id) DO UPDATE SET ip = EXCLUDED.ip, user_agent = EXCLUDED.user_agent,
                              info = COALESCE(EXCLUDED.info, screen_displays.info),
                              driver_id = EXCLUDED.driver_id, last_seen_at = EXCLUDED.last_seen_at`,
                screenId, id, plainIp(ip), String(userAgent || '').slice(0, 400) || null,
                info ? JSON.stringify(info) : null, driverId || null);
        },
        left: (screenId, id) => db.run('UPDATE screen_displays SET last_seen_at = unixepoch() WHERE screen_id = ? AND id = ?', screenId, id),
        one,
        // The displays remembered for a screen. `live` says which are connected now (from
        // realtime.js): id -> { tabs, connectedAt, transport, pattern }.
        async list(screenId, live = new Map()) {
            const rows = await db.all(`SELECT v.*, d.name AS driver_name FROM screen_displays v
                                       LEFT JOIN drivers d ON d.id = v.driver_id AND d.screen_id = v.screen_id
                                       WHERE v.screen_id = ?`, screenId);
            // A Pi whose driver is too old to say which browser is its own: its browser
            // looks like any other, and can only be guessed at by its address.
            const claimed = new Set(rows.filter((r) => r.driver_name).map((r) => r.driver_id));
            const unclaimed = (await db.all('SELECT id, name, remote_ip FROM drivers WHERE screen_id = ? AND online', screenId))
                .filter((d) => !claimed.has(d.id) && d.remote_ip);
            const now = Math.floor(Date.now() / 1000);
            return rows.map((r) => {
                const on = live.get(r.id) || null;
                const maybe = !r.driver_name && on ? unclaimed.find((d) => d.remote_ip === r.ip) : null;
                return {
                    id: r.id,
                    name: r.name || `Display ${r.id.slice(0, 4)}`,
                    named: Boolean(r.name),
                    connected: Boolean(on),
                    tabs: on ? on.tabs : 0,
                    connectedAt: on ? on.connectedAt : null,
                    transport: on ? on.transport : null,
                    pattern: on ? on.pattern : null,
                    firstSeenAt: r.first_seen_at,
                    lastSeenAt: on ? now : r.last_seen_at,
                    ip: r.ip,
                    ipIsPrivate: isPrivateIp(r.ip),
                    agent: describeAgent(r.user_agent),
                    userAgent: r.user_agent,
                    info: r.info || {},
                    // This browser is run by a Pi's driver (the driver says so itself).
                    driver: r.driver_name ? { id: r.driver_id, name: r.driver_name } : null,
                    // It comes from the same address as a Pi whose driver cannot say.
                    maybeDriver: maybe ? { id: maybe.id, name: maybe.name } : null,
                };
            }).sort((a, b) => Number(b.connected) - Number(a.connected) || b.lastSeenAt - a.lastSeenAt || a.id.localeCompare(b.id));
        },
        async rename(screenId, id, name) {
            const clean = String(name ?? '').trim().slice(0, 60);
            const r = await db.run('UPDATE screen_displays SET name = ? WHERE screen_id = ? AND id = ?', clean || null, screenId, id);
            if (!r.changes) throw bad('Display not found', 404);
            return clean;
        },
        forget: async (screenId, id) => (await db.run('DELETE FROM screen_displays WHERE screen_id = ? AND id = ?', screenId, id)).changes > 0,
        // Forgets displays long gone, and the oldest beyond what one screen may keep.
        // `connected` (screenId -> ids) are never forgotten.
        async prune(connected = new Map()) {
            const cutoff = Math.floor(Date.now() / 1000) - KEEP_DAYS * 86400;
            const rows = await db.all('SELECT screen_id, id, last_seen_at FROM screen_displays ORDER BY screen_id, last_seen_at DESC');
            const kept = new Map();
            for (const r of rows) {
                const live = connected.get(r.screen_id);
                if (live && live.has(r.id)) continue;
                const n = (kept.get(r.screen_id) || 0) + 1;
                kept.set(r.screen_id, n);
                if (r.last_seen_at < cutoff || n > KEEP_PER_SCREEN) await db.run('DELETE FROM screen_displays WHERE screen_id = ? AND id = ?', r.screen_id, r.id);
            }
        },
    };
};

Object.assign(module.exports, { cleanId, cleanInfo, describeAgent, KEEP_DAYS, KEEP_PER_SCREEN });
