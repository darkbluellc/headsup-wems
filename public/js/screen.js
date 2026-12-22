/* global io */
import { fmtRange, groupSlots } from './common.mjs';

const token = location.pathname.split('/').filter(Boolean).pop();
// ?holiday=<key> on the address shows that holiday's colors now, to try one out.
const previewHoliday = new URLSearchParams(location.search).get('holiday');
// ?fools=date|tilt|font shows one of the April Fools' Day gags now.
const previewFools = new URLSearchParams(location.search).get('fools');
const CACHE_KEY = `headsup:screen:${token.slice(0, 8)}`;
const $ = (id) => document.getElementById(id);

let data = null; // last payload from /api/screen/:token/board
let clockOffset = 0; // server time minus this device's time, so a Pi with a bad clock still shows the right time
let buildId = null;

const now = () => new Date(Date.now() + clockOffset);

// This browser's own id, made once and kept, so the server knows it as the same display
// every time it connects (admins can list a screen's displays and send one a test
// pattern). A Pi's driver puts its id after the '#' of the address it opens; that marks
// this as the Pi's own browser.
const display = (() => {
    const fresh = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const driver = new URLSearchParams(location.hash.slice(1)).get('driver') || undefined;
    if (driver && /^[0-9a-f-]{36}$/i.test(driver)) return { id: `d-${driver.replace(/-/g, '').toLowerCase()}`, persistent: true, driver };
    try {
        let id = localStorage.getItem('headsup:display');
        if (!id) {
            id = fresh();
            localStorage.setItem('headsup:display', id);
        }
        return { id, persistent: localStorage.getItem('headsup:display') === id };
    } catch {
        return { id: fresh(), persistent: false }; // nowhere to keep it: a new display each time
    }
})();

function el(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
}

// ---------- rendering ----------
// `day` is set for a shift on the unit's next day: it is drawn apart and named by that day.
function renderShift(g, t, day = null) {
    const shift = el('div', day ? 'shift next' : 'shift');
    shift.dataset.from = g.startAt;
    shift.dataset.to = g.endAt;
    if (g.carry) shift.dataset.carry = '1';
    if (t >= g.endAt) shift.classList.add('past');
    else if (t >= g.startAt) shift.classList.add('now');
    const filled = g.slots.filter((s) => s.person);
    const open = g.slots.length - filled.length;
    for (const s of filled) shift.append(el('h4', null, s.person));
    // A fully open crew is one OPEN line; a partly open crew shows each missing seat.
    if (open && !filled.length) shift.append(el('h4', 'open', open > 1 ? `OPEN ×${open}` : 'OPEN'));
    else for (let i = 0; i < open; i++) shift.append(el('h4', 'open', 'OPEN'));
    // The times stay on one line; a label that does not fit beside them goes above.
    const time = el('p');
    if (day) time.append(el('span', 'label', `${day} `));
    else if (g.label) time.append(el('span', 'label', `${g.label} · `));
    time.append(el('span', 'range', fmtRange(g.start, g.end)));
    shift.append(time);
    return shift;
}

function renderUnit(unit) {
    const cell = el('div', `supercell ${unit.kind}`);
    const h3 = el('h3', null, unit.name);
    if (unit.vehicle) h3.append(el('span', 'vehicle', unit.vehicle.number));
    cell.append(h3);

    const crew = el('div', 'crew');
    const t = now();
    if (unit.status === 'down') {
        crew.append(el('h4', 'down', 'DOWN'));
    } else {
        for (const g of groupSlots(unit.slots)) {
            // A shift carried over from yesterday is dropped the moment it ends.
            if (g.carry && t >= g.endAt) continue;
            crew.append(renderShift(g, t));
        }
    }
    // The first shift of the unit's next day, named by its weekday so it is not read as today's.
    for (const g of groupSlots(unit.nextSlots || [])) {
        crew.append(renderShift(g, t, new Date(g.startAt).toLocaleDateString(undefined, { weekday: 'short' })));
    }
    cell.append(crew, el('div', 'notes', unit.note || ''));
    return cell;
}

function render() {
    if (!data) return;
    const { screen, org, board, weather } = data;
    applyTheme();
    const logo = $('logo');
    logo.hidden = !screen.logoUrl;
    if (screen.logoUrl && logo.getAttribute('src') !== screen.logoUrl) logo.src = screen.logoUrl;
    document.title = `${org.name} | ${screen.name}`;
    $('org').textContent = org.name;
    $('location').textContent = screen.locationName || '';

    const display = $('display');
    display.replaceChildren();
    const rows = new Map();
    for (const u of board.units) {
        const key = u.sectionId ?? 'none';
        if (!rows.has(key)) rows.set(key, el('div', 'row-units'));
        rows.get(key).append(renderUnit(u));
    }
    if (!rows.size) display.append(el('div', 'empty', 'No units on this screen yet. Add them in the admin page.'));
    for (const row of rows.values()) display.append(row);

    renderWeather(screen.showWeather ? weather : null);
    renderNotes();
    fit();
}

// Runs after the weather is drawn. With no notes to show, the Notes column stays up with a
// placeholder while the weather is showing, so the weather keeps its usual place instead of
// sliding over to the left edge.
function renderNotes() {
    const { screen, org, board } = data;
    const notes = screen.showAnnouncements ? board.announcements : [];
    const placeholder = screen.showAnnouncements && !notes.length && !$('weather').hidden;
    $('notes').hidden = !notes.length && !placeholder;
    $('notes-title').textContent = org.announcementsTitle || 'Notes';
    $('notes-body').replaceChildren(
        ...(placeholder
            ? [el('p', 'none', 'Nothing posted right now')]
            : notes.map((a) => el('p', a.scope === 'station' ? 'station' : null, a.body))),
    );
    $('footer').hidden = $('notes').hidden && $('weather').hidden && $('qr').hidden;
}

function renderWeather(w) {
    $('weather').hidden = !w || !w.now;
    const body = $('weather-body');
    body.replaceChildren();
    if (!w || !w.now) return;
    const nowBox = el('div');
    nowBox.append(el('div', 'now-temp', `${w.now.temperature}°`), el('div', null, w.now.shortForecast), el('div', null, w.now.wind));
    body.append(nowBox);
    for (const p of w.periods.slice(0, 2)) {
        const box = el('div', 'period');
        box.append(el('b', null, p.name), el('span', null, `${p.isDaytime ? 'High' : 'Low'} ${p.temperature}° · ${p.shortForecast}`));
        body.append(box);
    }
    if (w.alerts.length) {
        const a = el('div', 'alerts');
        for (const alert of w.alerts) a.append(el('div', null, `⚠ ${alert.event}`));
        body.append(a);
    }
}

// Sizes the root font so the whole board fits: start large, shrink until nothing overflows
// vertically, and keep shrinking (down to a floor) while any name is cut off.
function fit() {
    const root = document.documentElement;
    const display = $('display');
    const start = Math.max(12, Math.round(window.innerWidth * 0.0135 * 10) / 10);
    const nameFloor = start * 0.62;
    let size = start;
    const overflows = () => display.scrollHeight > display.clientHeight + 1
        || document.body.scrollHeight > window.innerHeight + 1;
    const namesCut = () => [...display.querySelectorAll('h4, h3')].some((n) => n.scrollWidth > n.clientWidth + 1);
    root.style.fontSize = `${size}px`;
    while (size > 8 && (overflows() || (size > nameFloor && namesCut()))) {
        size -= 0.5;
        root.style.fontSize = `${size}px`;
    }
}

// Light or dark: forced by the screen's setting, or following the sunset schedule the
// server sent (dark as of when it was sent, plus the switches still to come).
function applyTheme() {
    if (!data) return;
    const { theme, dark } = data.screen;
    let isDark = theme === 'dark';
    if (theme === 'auto' && dark) {
        isDark = dark.dark;
        const t = now().getTime();
        for (const c of dark.changes || []) if (c.at <= t) isDark = c.dark;
    }
    document.body.classList.toggle('dark', isDark);
    applyHoliday(isDark);
}

// Holiday colors: the server names the holiday that is on and until when. They are set
// over the light or dark colors, and dropped once that time passes, connected or not.
let holidayVars = [];
function applyHoliday(isDark) {
    const h = data.screen.holiday;
    const on = h && h.active && (!h.changeAt || now().getTime() < h.changeAt) ? h.active : null;
    const vars = on ? on.vars[isDark ? 'dark' : 'light'] : {};
    const style = document.body.style;
    for (const name of holidayVars) if (!(name in vars)) style.removeProperty(name);
    for (const [name, value] of Object.entries(vars)) if (style.getPropertyValue(name) !== value) style.setProperty(name, value);
    holidayVars = Object.keys(vars);
    document.body.classList.toggle('holiday', Boolean(on));
    if (on) document.body.dataset.holiday = on.key;
    else delete document.body.dataset.holiday;
}

// ---------- April Fools' Day ----------
// The server sends the day's schedule ahead of time (a gag for each half hour of April 1);
// the screen follows it by its own clock, so it stops at midnight connected or not. Only
// ever one gag at a time, and none of them changes what the board says.
const FOOLS = ['date', 'tilt', 'font'];
let foolsNow = null;
function currentGag() {
    const a = data && data.screen.aprilFools;
    if (!a || patternNow) return null;
    if (FOOLS.includes(a.preview)) return a.preview;
    const t = now().getTime();
    const slot = (a.slots || []).find((s) => t >= s.from && t < s.to);
    return slot && FOOLS.includes(slot.gag) ? slot.gag : null;
}
// Fetches the comic lettering ahead of the moment it is needed, so the switch is clean
// and the font is on hand if the connection is not.
let foolsFont = null;
function loadFoolsFont() {
    const a = data && data.screen.aprilFools;
    if (foolsFont || !a || !(a.fontCss || []).length || !(a.preview === 'font' || (a.slots || []).length)) return foolsFont || Promise.resolve();
    for (const href of a.fontCss) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = href;
        document.head.append(link);
    }
    foolsFont = new Promise((resolve) => setTimeout(resolve, 300))
        .then(() => Promise.all(['400', '700'].map((w) => document.fonts.load(`${w} 1em "Comic Neue"`))))
        .catch(() => {});
    return foolsFont;
}
function applyFools() {
    const gag = currentGag();
    loadFoolsFont();
    if (gag === foolsNow) return;
    foolsNow = gag;
    for (const g of FOOLS) document.body.classList.toggle(`fools-${g}`, gag === g);
    // Different lettering takes different room: fit the board again, now and once the
    // font has arrived.
    fit();
    loadFoolsFont().then(fit);
}

let refreshedFor = null;
let holidayCheckedFor = null;
function tickClock() {
    const t = now();
    applyTheme();
    if (data) applyFools();
    // A holiday starts or ends: ask the server what to show now.
    const holidayDue = data && data.screen.holiday && data.screen.holiday.changeAt;
    if (holidayDue && t >= holidayDue && holidayCheckedFor !== holidayDue) {
        holidayCheckedFor = holidayDue;
        load();
    }
    // The server says when the board is next due to change by itself (a unit's day rolls
    // over, or a carried-over shift ends); fetch a fresh one then.
    const due = data && data.board.refreshAt;
    if (due && t >= due && refreshedFor !== due) {
        refreshedFor = due;
        if (data.board.units.some((u) => u.slots.some((s) => s.carry && s.endAt <= t))) render();
        load();
    }
    if (patternNow && t.getTime() >= patternNow.until * 1000) hidePattern();
    updateStatus();
    updateChangedAt();
    $('date').textContent = foolsNow === 'date'
        ? `${t.toLocaleDateString(undefined, { weekday: 'short' })}, Mar 32`
        : t.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    $('time').textContent = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    for (const shift of document.querySelectorAll('.shift')) {
        const from = Number(shift.dataset.from);
        const to = Number(shift.dataset.to);
        shift.classList.toggle('past', t >= to);
        shift.classList.toggle('now', t >= from && t < to);
    }
}

// ---------- what is reachable ----------
// Three different failures, each with its own small mark in the header:
//   external  the server is fine but could not get the weather or a schedule feed
//   server    this screen cannot reach the crew board server (the internet works)
//   internet  this screen has no internet connection at all
// Whatever fails, the board stays up with what it last had.
const DOWN_AFTER_MS = 10000; // ignore blips shorter than this
const PROBE_EVERY_MS = 30000;
let loadFailed = false;
let downSince = null;
let internetUp = null; // null = not known
let probedAt = 0;
let probing = false;

// Asks the outside address the server named whether the internet is there. Only an
// answer of any kind matters, so nothing is read from it.
async function probeInternet() {
    const url = data && data.internetCheckUrl;
    if (!url || probing) return;
    probing = true;
    probedAt = Date.now();
    try {
        await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(8000) });
        internetUp = true;
    } catch {
        internetUp = false;
    } finally {
        probing = false;
    }
}

function updateStatus() {
    const down = loadFailed || !socket.connected;
    if (!down) {
        downSince = null;
        internetUp = null;
    } else if (!downSince) {
        downSince = Date.now();
        probedAt = 0;
    }
    const shownDown = down && Date.now() - downSince >= DOWN_AFTER_MS;
    if (shownDown && navigator.onLine !== false && Date.now() - probedAt >= PROBE_EVERY_MS) probeInternet();
    const noInternet = shownDown && (navigator.onLine === false || internetUp === false);
    // (An SVG element has no `hidden` property, only the attribute.)
    const mark = (id, on) => $(id).toggleAttribute('hidden', !on);
    mark('warn-internet', noInternet);
    mark('warn-server', shownDown && !noInternet);
    // What the server could not fetch is only known, and only shown, while it can be reached.
    const external = (data && data.status && data.status.external) || [];
    mark('warn-external', !down && external.length > 0);
    $('warn-external').querySelector('title').textContent = `Could not be fetched: ${external.join(', ')}`;
}

// When someone last changed what this screen shows (never the weather or a schedule
// feed): the time alone for today, with the day for older.
function updateChangedAt() {
    const at = data && data.changedAt;
    $('updated').hidden = !at;
    if (!at) return;
    const d = new Date(at + clockOffset);
    const t = now();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const days = Math.round((new Date(t.getFullYear(), t.getMonth(), t.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
    const day = days <= 0 ? '' : days < 7 ? `${d.toLocaleDateString(undefined, { weekday: 'short' })} `
        : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, `;
    $('updated').textContent = `Updated ${day}${hm}`;
}

// Reloads the page, but only when there is a page to load: a reload while the server is
// away would swap the board for the browser's error page.
async function safeReload() {
    try {
        const res = await fetch(location.pathname, { cache: 'no-store' });
        if (res.ok) location.reload();
    } catch {
        // not now; the board stays as it is
    }
}

// ---------- data ----------
let loading = null;
let queued = false;
async function load() {
    if (loading) {
        queued = true;
        return loading;
    }
    loading = (async () => {
        try {
            const ask = new URLSearchParams();
            if (previewHoliday) ask.set('holiday', previewHoliday);
            if (previewFools) ask.set('fools', previewFools);
            const query = ask.size ? `?${ask}` : '';
            const res = await fetch(`/api/screen/${encodeURIComponent(token)}/board${query}`, { cache: 'no-store' });
            // Only the server's own "this link is gone" clears the screen. Any other failure,
            // a proxy's error page included, leaves the last board up.
            if (res.status === 404 && (await res.json().catch(() => null) || {}).revoked) return revoked();
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const sent = Date.now();
            data = await res.json();
            clockOffset = data.serverTime - sent;
            if (Math.abs(clockOffset) < 2000) clockOffset = 0;
            loadFailed = false;
            try {
                localStorage.setItem(CACHE_KEY, JSON.stringify(data));
            } catch {
                // storage full or unavailable; the cache is only a convenience
            }
            render();
            tickClock();
        } catch (err) {
            console.warn('board load failed', err);
            loadFailed = true;
        } finally {
            loading = null;
            if (queued) {
                queued = false;
                load();
            }
        }
    })();
    return loading;
}

function revoked() {
    data = null;
    try {
        localStorage.removeItem(CACHE_KEY);
    } catch {
        // ignore
    }
    $('display').replaceChildren(el('div', 'empty', 'This screen link is no longer valid. Ask an admin for the new URL.'));
    $('footer').hidden = true;
}

// Show the last board we had straight away, so a Pi that boots before the network is up
// (or during a server restart) is not blank.
try {
    const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (cached) {
        data = cached;
        render();
    }
} catch {
    // ignore a bad cache
}

const socket = io({ auth: { screenToken: token, display }, transports: ['websocket', 'polling'] });
socket.on('connect', () => {
    load();
    reportSoon();
});
socket.on('connect_error', (err) => {
    if (err && err.message === 'invalid screen') revoked();
});
socket.on('hello', (h) => {
    // The server restarted with a new build: reload to pick up new page code.
    if (buildId && h.buildId !== buildId) safeReload();
    buildId = h.buildId;
});
socket.on('board:changed', () => load());
socket.on('weather', (w) => {
    if (!data) return;
    data.weather = w;
    renderWeather(data.screen.showWeather ? w : null);
    renderNotes();
    fit();
});
socket.on('qr', (qr) => {
    $('qr').hidden = !qr;
    // The SVG comes from our own server's QR generator.
    $('qr-code').innerHTML = qr ? qr.svg : '';
    $('footer').hidden = $('notes').hidden && $('weather').hidden && $('qr').hidden;
    fit();
});
socket.on('reload', safeReload);
socket.on('revoked', revoked);

// ---------- test patterns ----------
// An admin can put a test pattern on this display from the admin page. It is drawn over
// the board, which goes on updating underneath and is back when the time is up, when the
// admin says so, or when the page reloads.
let patternNow = null; // { pattern, until, label, canvas, shown }
function hidePattern() {
    if (!patternNow) return;
    patternNow.shown.stop();
    patternNow.canvas.remove();
    patternNow = null;
    if (data) applyFools();
    reportSoon();
}
async function showPattern(p) {
    hidePattern();
    if (!p || !(p.until * 1000 > now().getTime())) return false;
    const { show } = await import('./test-pattern.mjs');
    hidePattern(); // another one may have arrived while that was loading
    const canvas = el('canvas');
    canvas.id = 'pattern';
    document.body.append(canvas);
    patternNow = { ...p, canvas, shown: show(canvas, { pattern: p.pattern, label: p.label, until: p.until }) };
    if (data) applyFools();
    reportSoon();
    return true;
}
// The server asks, and is told whether it worked.
socket.on('pattern', (p, answer) => {
    const say = (ok) => typeof answer === 'function' && answer(ok);
    showPattern(p).then((shown) => say(p ? shown : true), () => say(false));
});

// ---------- what this display is ----------
// Everything a web page is able to find out about the display and device it is on, for
// the admin page. A page cannot learn its device's local network address; the server
// sees the public one the connection comes from.
let wakeLockHeld = false;
let slowFacts = null; // found once: they need asking, and do not change
function findSlowFacts() {
    const facts = {};
    try {
        const gl = document.createElement('canvas').getContext('webgl');
        const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
        facts.gpu = gl ? String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '') : undefined;
        const lose = gl && gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
    } catch { /* no WebGL */ }
    const ua = navigator.userAgentData;
    if (ua) {
        facts.platform = ua.platform;
        facts.mobile = ua.mobile;
        facts.brands = (ua.brands || []).filter((b) => !/not.?a.?brand/i.test(b.brand)).map((b) => `${b.brand} ${b.version}`).join(', ');
    }
    const asked = [
        ua && ua.getHighEntropyValues ? ua.getHighEntropyValues(['model', 'platformVersion', 'architecture']).then((h) => {
            if (h.model) facts.model = h.model;
            facts.platform = [ua.platform, h.platformVersion, h.architecture].filter(Boolean).join(' ');
        }) : null,
        navigator.getBattery ? navigator.getBattery().then((b) => { facts.batteryManager = b; }) : null,
    ].map((ask) => Promise.resolve(ask).catch(() => {}));
    return Promise.all(asked).then(() => facts);
}
async function report() {
    if (!socket.connected) return;
    slowFacts = slowFacts || findSlowFacts();
    const facts = await slowFacts;
    const media = (q) => matchMedia(q).matches;
    const net = navigator.connection;
    const battery = facts.batteryManager;
    socket.emit('display:info', {
        screen: { width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight, colorDepth: screen.colorDepth },
        window: { width: innerWidth, height: innerHeight },
        pixelRatio: devicePixelRatio,
        // CSS pixels times the ratio: the real pixels the browser is given.
        pixels: { width: Math.round(screen.width * devicePixelRatio), height: Math.round(screen.height * devicePixelRatio) },
        orientation: screen.orientation ? screen.orientation.type : undefined,
        fullscreen: media('(display-mode: fullscreen)') || (innerWidth >= screen.width && innerHeight >= screen.height),
        hdr: media('(dynamic-range: high)'),
        gamut: ['rec2020', 'p3', 'srgb'].find((g) => media(`(color-gamut: ${g})`)),
        touchPoints: navigator.maxTouchPoints,
        platform: facts.platform || navigator.platform,
        model: facts.model,
        brands: facts.brands,
        mobile: facts.mobile,
        languages: (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language]).filter(Boolean).join(', '),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        clockOffsetMs: clockOffset,
        cores: navigator.hardwareConcurrency,
        memoryGb: navigator.deviceMemory,
        gpu: facts.gpu,
        online: navigator.onLine,
        connection: net ? { type: net.type, effectiveType: net.effectiveType, downlinkMbps: net.downlink, rttMs: net.rtt, saveData: net.saveData } : undefined,
        battery: battery ? { level: battery.level, charging: battery.charging } : undefined,
        visible: document.visibilityState === 'visible',
        wakeLock: wakeLockHeld,
        offlineCopy: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
        storage: display.persistent,
        loadedAt: Math.round(performance.timeOrigin + clockOffset),
        pattern: patternNow ? patternNow.pattern : undefined,
    });
}
// Told a moment after something changes, so a burst of changes is one message.
let reportTimer = null;
function reportSoon() {
    clearTimeout(reportTimer);
    reportTimer = setTimeout(() => report().catch(() => {}), 1500);
}
setInterval(reportSoon, 10 * 60 * 1000);
window.addEventListener('resize', reportSoon);
document.addEventListener('visibilitychange', reportSoon);
window.addEventListener('online', reportSoon);
window.addEventListener('offline', reportSoon);

setInterval(tickClock, 1000);
setInterval(load, 5 * 60 * 1000); // safety net if a push is ever missed
window.addEventListener('resize', fit);
document.fonts && document.fonts.ready.then(fit);
window.addEventListener('online', updateStatus);
window.addEventListener('offline', updateStatus);
tickClock();

// Keeps a copy of this page and its files, so a screen that restarts with the server or
// the network down still comes up with the last board (see screen-sw.js). Browsers only
// allow this over https or on localhost.
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/screen-sw.js', { scope: '/s/' }).catch((err) => console.warn('offline copy not available', err));
    // The first visit loads before the service worker is in charge, so it would miss this
    // page and its scripts. Store the page and every file it used (same cache name as in
    // screen-sw.js); a file that cannot be fetched right now keeps its older copy.
    navigator.serviceWorker.ready.then(async () => {
        const cache = await caches.open('headsup-screen-v1');
        const urls = new Set([location.pathname, '/socket.io/socket.io.js']);
        for (const entry of performance.getEntriesByType('resource')) {
            const u = new URL(entry.name);
            const live = u.pathname.startsWith('/api/') || (u.pathname.startsWith('/socket.io/') && u.search);
            if (u.origin === location.origin && !live) urls.add(u.pathname + u.search);
        }
        await Promise.all([...urls].map((u) => cache.add(u).catch(() => {})));
    }).catch(() => {});
}

// Ask the browser to keep the display awake (the Pi driver also disables blanking).
if ('wakeLock' in navigator) {
    const held = (is) => {
        wakeLockHeld = is;
        reportSoon();
    };
    const lock = () => navigator.wakeLock.request('screen').then((sentinel) => {
        held(true);
        sentinel.addEventListener('release', () => held(false));
    }).catch(() => {});
    lock();
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && lock());
}
