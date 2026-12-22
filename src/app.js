'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const dbLib = require('./db');
const time = require('./time');
const settingsService = require('./services/settings');
const boardService = require('./services/board');
const screenService = require('./services/screens');
const driverService = require('./services/drivers');
const auditService = require('./services/audit');
const feedService = require('./services/feeds');
const logoService = require('./services/logos');
const sunService = require('./services/sun');
const holidayService = require('./services/holidays');
const aprilFoolsService = require('./services/aprilfools');
const displayService = require('./services/displays');
const weatherService = require('./services/weather');
const changeService = require('./services/changes');
const sessionStore = require('./auth/sessions');
const userService = require('./auth/users');
const authMiddleware = require('./auth/middleware');
const qrTokens = require('./auth/qr');
const oidcLib = require('./auth/oidc');
const realtimeLib = require('./realtime');
const adminRoutes = require('./routes/admin');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

// `db` lets the tests pass in their own database; otherwise DATABASE_URL is used.
async function createApp(config, { db: givenDb, startBackground = true, fetchImpl } = {}) {
    const db = givenDb || await dbLib.open(config.databaseUrl);
    const buildId = crypto.randomBytes(6).toString('hex');

    let realtime = null;
    const settings = await settingsService(db);
    const feeds = feedService(db, {
        pollSeconds: config.feedPollSeconds,
        userAgent: config.weatherUserAgent,
        fetchImpl,
        onChange: () => realtime && realtime.boardChanged(null),
    });
    const board = boardService(db, settings, feeds);
    const screens = screenService(db);
    const displays = displayService(db);
    const logos = logoService(db, settings);
    const sun = sunService(settings, config.darkMode);
    const holidays = holidayService(settings);
    // The comic-book font for April Fools' Day, if its package is installed.
    const COMIC_FONT = path.join(ROOT, 'node_modules/@fontsource/comic-neue');
    const comicFont = fs.existsSync(path.join(COMIC_FONT, '400.css'));
    const aprilFools = aprilFoolsService(settings, { fontCss: comicFont ? ['/vendor/comic-neue/400.css', '/vendor/comic-neue/700.css'] : [] });
    const drivers = driverService(db, { driverFile: path.join(ROOT, 'driver', 'headsup_driver.py') });
    const audit = auditService(db);
    const changes = changeService(db);
    const sessions = sessionStore(db, config);
    const users = userService(db);
    const auth = authMiddleware({ sessions, users, screens, settings });
    const qr = qrTokens(settings.get('app_secret'), config.qr);
    const qrEditing = () => settings.get('qr_editing') === '1';

    const app = express();
    app.set('trust proxy', config.trustProxy);
    app.disable('x-powered-by');
    const server = http.createServer(app);
    const io = new Server(server, { serveClient: true });

    function baseUrlFrom(headers, secure) {
        if (config.publicUrl) return config.publicUrl;
        const proto = (config.trustProxy && headers['x-forwarded-proto'] ? String(headers['x-forwarded-proto']).split(',')[0] : null)
            || (secure ? 'https' : 'http');
        const host = (config.trustProxy && headers['x-forwarded-host']) || headers.host;
        return `${proto}://${host}`;
    }
    const baseUrl = (req) => baseUrlFrom(req.headers, req.secure);

    // The address a socket's connection came from, worked out as Express does for a
    // request (so the proxy in front, if trusted, is looked past).
    function ipOf(request) {
        const probe = Object.create(app.request);
        Object.assign(probe, { app, socket: request.socket, connection: request.socket, headers: request.headers });
        return probe.ip || null;
    }

    realtime = realtimeLib(io, { screens, displays, sessions, auth, qr, qrEditing, baseUrlFrom, ipOf, buildId });
    const weather = weatherService(settings, {
        userAgent: config.weatherUserAgent,
        onChange: realtime.weatherChanged,
        // Screens mark weather they could not get, so tell them when that starts or ends.
        onHealth: () => realtime.boardChanged(null),
    });

    const today = () => time.boardDate(new Date(), settings.get('board_rollover'));
    const ctx = { config, db, settings, board, screens, displays, drivers, audit, changes, sessions, users, auth, qr, qrEditing, realtime, weather, feeds, logos, sun, holidays, aprilFools, today, baseUrl };
    const oidc = oidcLib(config, { fetchImpl });
    ctx.oidc = oidc;

    // ---- common middleware ----
    const csp = (connect = '') => "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        + `img-src 'self' data:; font-src 'self'; connect-src 'self'${connect}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
    // The one outside address a screen may ask, to tell a server outage from an internet one.
    let internetCheck = null;
    try {
        if (config.internetCheckUrl) internetCheck = new URL(config.internetCheckUrl);
    } catch {
        console.warn('[config] INTERNET_CHECK_URL is not a valid address; the internet check is off');
    }
    app.use((req, res, next) => {
        res.set({
            'Content-Security-Policy': csp(),
            // Marks an answer as this server's own, not an error page from a proxy in front.
            'X-Headsup': '1',
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
        });
        next();
    });
    app.use(express.json({ limit: '256kb' }));
    app.use(auth.load);
    app.use(auth.sameOrigin);

    const page = (name) => (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.sendFile(path.join(PUBLIC, name));
    };
    // Always revalidate, so screens pick up new page code as soon as the server is updated.
    const staticOpts = { maxAge: 0, etag: true };
    app.use('/static', express.static(PUBLIC, { ...staticOpts, index: false }));
    // The screen page's service worker. It lives at the top so it may cover /s/.
    app.get('/screen-sw.js', (req, res) => {
        res.set({ 'Service-Worker-Allowed': '/s/', 'Cache-Control': 'no-cache' });
        res.type('text/javascript').sendFile(path.join(PUBLIC, 'screen-sw.js'));
    });
    app.get('/vendor/htm-preact.mjs', (req, res) => {
        res.type('text/javascript').sendFile(path.join(ROOT, 'node_modules/htm/preact/standalone.module.js'), staticOpts);
    });
    app.use('/vendor/roboto', express.static(path.join(ROOT, 'node_modules/@fontsource/roboto'), staticOpts));
    if (comicFont) app.use('/vendor/comic-neue', express.static(COMIC_FONT, staticOpts));
    app.use('/driver', express.static(path.join(ROOT, 'driver'), {
        index: false,
        setHeaders: (res, file) => {
            if (/\.(sh|py|md|service|desktop)$/.test(file)) res.type('text/plain; charset=utf-8');
        },
    }));

    // ---- pages ----
    app.get('/', (req, res) => res.redirect(req.principal && req.principal.kind === 'qr' ? '/edit' : '/admin'));
    app.get('/healthz', async (req, res) => {
        await db.get('SELECT 1');
        res.json({ ok: true });
    });

    // Logos are not secret, and their URL changes when the file does, so they cache hard.
    app.get('/logo/:id', async (req, res) => {
        const logo = /^\d+$/.test(req.params.id) ? await logos.file(Number(req.params.id)) : null;
        if (!logo) return res.sendStatus(404);
        res.set({
            'Content-Type': logo.mime,
            'Cache-Control': req.query.v === logo.etag ? 'public, max-age=31536000, immutable' : 'no-cache',
            ETag: `"${logo.etag}"`,
            // An SVG opened on its own must not be able to run script on this origin.
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        });
        res.send(logo.data);
    });

    app.get('/s/:token', async (req, res) => {
        const screen = await screens.byToken(req.params.token);
        if (!screen || !screen.active) return res.status(404).sendFile(path.join(PUBLIC, 'not-found.html'));
        if (internetCheck) res.set('Content-Security-Policy', csp(` ${internetCheck.origin}`));
        page('screen.html')(req, res);
    });

    app.get('/e/:token', async (req, res) => {
        const screen = await qr.verify(req.params.token, screens.get);
        res.set('Cache-Control', 'no-store');
        // A signed-in user who can already edit keeps their own session (and their name in
        // the audit log) instead of being downgraded to an anonymous QR session.
        if (req.principal && req.principal.kind === 'user' && req.principal.permissions.has('board.edit')) {
            return res.redirect('/admin#board');
        }
        // With QR editing off, editing needs a sign-in, whatever code was scanned.
        if (!qrEditing()) return res.redirect('/login');
        if (!screen) return res.status(410).sendFile(path.join(PUBLIC, 'expired.html'));
        // The name this phone gave before (kept in a long-lived cookie), so people are only
        // asked once per device.
        const prev = (req.principal && req.principal.kind === 'qr' && req.principal.name) || sessions.rememberedName(req);
        const ttl = config.qr.sessionMinutes * 60000;
        if (req.principal && req.principal.session) await sessions.destroy(req.principal.session);
        if (prev) sessions.rememberName(res, prev); // push the cookie's expiry out again
        const { token, expiresAt } = await sessions.create({
            kind: 'qr', screenId: screen.id, data: { name: prev }, ttlMs: ttl, ip: req.ip, userAgent: req.headers['user-agent'],
        });
        sessions.setCookie(res, token, expiresAt);
        await audit.log({ principal: { kind: 'qr', screenId: screen.id, screenName: screen.name, name: prev }, ip: req.ip },
            'qr.scan', `screen:${screen.id}`);
        res.redirect('/edit');
    });

    app.get('/edit', (req, res) => {
        if (!req.principal || !req.principal.permissions.has('board.edit')) {
            if (!qrEditing()) return res.redirect('/login');
            return res.status(401).sendFile(path.join(PUBLIC, 'expired.html'));
        }
        page('edit.html')(req, res);
    });

    app.get('/login', page('login.html'));
    // Test patterns for checking a TV (the Drivers page sends a Pi here for a few minutes).
    // Nothing on it is secret, so it needs no sign-in.
    app.get('/test-pattern', page('test-pattern.html'));
    app.get('/admin', (req, res) => {
        if (!req.principal || req.principal.kind !== 'user') return res.redirect('/login');
        page('admin.html')(req, res);
    });

    // ---- sign-in ----
    const attempts = new Map();
    app.post('/auth/password', async (req, res) => {
        if (!config.adminPassword) return res.status(404).json({ error: 'Password sign-in is turned off' });
        const key = req.ip;
        const now = Date.now();
        const a = attempts.get(key) || { n: 0, reset: now + 15 * 60000 };
        if (now > a.reset) Object.assign(a, { n: 0, reset: now + 15 * 60000 });
        if (a.n >= 10) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
        const given = crypto.createHash('sha256').update(String((req.body && req.body.password) || '')).digest();
        const want = crypto.createHash('sha256').update(config.adminPassword).digest();
        if (!crypto.timingSafeEqual(given, want)) {
            a.n++;
            attempts.set(key, a);
            await audit.log({ ip: req.ip }, 'auth.password_failed', null);
            return res.status(401).json({ error: 'Wrong password' });
        }
        attempts.delete(key);
        const user = await users.byIdentity('local', 'admin');
        if (!user || !user.active) return res.status(403).json({ error: 'The local admin account is disabled' });
        await createUserSession(req, res, user);
        res.json({ ok: true });
    });

    // `data` is kept with the session (the identity provider's token, for signing out there).
    async function createUserSession(req, res, user, data = {}) {
        if (req.principal && req.principal.session) await sessions.destroy(req.principal.session);
        const { token, expiresAt } = await sessions.create({
            kind: 'user', userId: user.id, data, ttlMs: config.adminSessionHours * 3600000, ip: req.ip, userAgent: req.headers['user-agent'],
        });
        sessions.setCookie(res, token, expiresAt);
        await users.recordLogin(user.id);
        await audit.log({ principal: { kind: 'user', userId: user.id, name: user.display_name }, ip: req.ip }, 'auth.login', `user:${user.id}`,
            { provider: user.provider });
    }
    ctx.createUserSession = createUserSession;

    app.post('/auth/logout', async (req, res) => {
        const session = req.principal && req.principal.session;
        if (session) await sessions.destroy(session);
        sessions.clearCookie(res);
        // Someone who signed in with Keycloak is signed out there too, or the next
        // "Sign in" on a shared computer would let them straight back in.
        const redirect = oidc.enabled && session && session.kind === 'user'
            ? await oidc.logoutUrl(session.data, `${baseUrl(req)}/login`).catch(() => null) : null;
        res.json({ ok: true, redirect });
    });
    app.get('/auth/methods', (req, res) => res.json({
        password: Boolean(config.adminPassword),
        oidc: oidc.enabled ? { name: oidc.displayName, url: '/auth/oidc/login' } : null,
        orgName: settings.get('org_name'),
    }));
    app.get('/auth/oidc/login', (req, res) => (oidc.enabled ? oidc.login(req, res, ctx) : res.sendStatus(404)));
    app.get('/auth/oidc/callback', (req, res) => (oidc.enabled ? oidc.callback(req, res, ctx) : res.sendStatus(404)));

    // ---- APIs ----
    app.use('/api', (req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });
    require('./routes/public')(app, ctx);
    app.use('/api/admin', adminRoutes(ctx));

    app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        let status = err.status || err.statusCode || 500;
        let message = err.message;
        // PostgreSQL: 23505 = unique violation, 23503 = foreign key violation.
        if (err.code === '23505' || err.code === '23503') {
            status = 409;
            message = err.code === '23505' ? 'That name is already in use' : 'That refers to something that does not exist or is still in use';
        }
        if (err.type === 'entity.too.large') message = 'That file is too large';
        if (status >= 500) {
            console.error(err);
            message = 'Something went wrong';
        }
        res.status(status).json({ error: message });
    });

    // ---- background jobs ----
    const timers = [];
    if (startBackground) {
        const job = (name, ms, fn) => timers.push(setInterval(() => fn().catch((e) => console.error(`[${name}]`, e.message)), ms));
        weather.start();
        feeds.start();
        job('sessions', 10 * 60000, () => sessions.cleanup());
        job('drivers', 15000, async () => {
            for (const id of await drivers.sweepOffline(config.drivers.offlineAfterSeconds)) realtime.driversChanged(id);
        });
        // Tell screens when any unit's board day rolls over.
        job('displays', 6 * 3600000, () => displays.prune(realtime.connectedDisplays()));
        job('changes', 6 * 3600000, () => changes.prune(time.addDays(today(), -14)));
        let lastDays = await board.liveSignature();
        job('rollover', 20000, async () => {
            const days = await board.liveSignature();
            if (days !== lastDays) {
                lastDays = days;
                realtime.boardChanged(null);
            }
        });
        timers.forEach((t) => t.unref());
    }

    async function close() {
        timers.forEach(clearInterval);
        weather.stop();
        feeds.stop();
        realtime.stop();
        io.close();
        await db.close();
    }

    return { app, server, io, ctx, close };
}

module.exports = { createApp };
