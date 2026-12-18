'use strict';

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
const weatherService = require('./services/weather');
const sessionStore = require('./auth/sessions');
const userService = require('./auth/users');
const authMiddleware = require('./auth/middleware');
const qrTokens = require('./auth/qr');
const oidcLib = require('./auth/oidc');
const realtimeLib = require('./realtime');
const adminRoutes = require('./routes/admin');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

function createApp(config, { dbFile, startBackground = true } = {}) {
    const db = dbLib.open(dbFile || path.join(config.dataDir, 'headsup.db'));
    const buildId = crypto.randomBytes(6).toString('hex');

    const settings = settingsService(db);
    const board = boardService(db, settings);
    const screens = screenService(db);
    const drivers = driverService(db);
    const audit = auditService(db);
    const sessions = sessionStore(db, config);
    const users = userService(db);
    const auth = authMiddleware({ sessions, users, screens });
    const qr = qrTokens(settings.get('app_secret'), config.qr);
    const oidc = oidcLib(config);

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

    const realtime = realtimeLib(io, { screens, sessions, auth, qr, baseUrlFrom, buildId });
    const weather = weatherService(settings, { userAgent: config.weatherUserAgent, onChange: realtime.weatherChanged });

    const today = () => time.boardDate(new Date(), settings.get('board_rollover'));
    const ctx = { config, db, settings, board, screens, drivers, audit, sessions, users, auth, qr, oidc, realtime, weather, today, baseUrl };

    // ---- common middleware ----
    app.use((req, res, next) => {
        res.set({
            'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                + "img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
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
    app.get('/vendor/htm-preact.mjs', (req, res) => {
        res.type('text/javascript').sendFile(path.join(ROOT, 'node_modules/htm/preact/standalone.module.js'), staticOpts);
    });
    app.use('/vendor/roboto', express.static(path.join(ROOT, 'node_modules/@fontsource/roboto'), staticOpts));
    app.use('/driver', express.static(path.join(ROOT, 'driver'), {
        index: false,
        setHeaders: (res, file) => {
            if (/\.(sh|py|md|service|desktop)$/.test(file)) res.type('text/plain; charset=utf-8');
        },
    }));

    // ---- pages ----
    app.get('/', (req, res) => res.redirect(req.principal && req.principal.kind === 'qr' ? '/edit' : '/admin'));
    app.get('/healthz', (req, res) => res.json({ ok: true }));

    app.get('/s/:token', (req, res) => {
        const screen = screens.byToken(req.params.token);
        if (!screen || !screen.active) return res.status(404).sendFile(path.join(PUBLIC, 'not-found.html'));
        page('screen.html')(req, res);
    });

    app.get('/e/:token', (req, res) => {
        const screen = qr.verify(req.params.token, screens.get);
        res.set('Cache-Control', 'no-store');
        if (!screen) return res.status(410).sendFile(path.join(PUBLIC, 'expired.html'));
        // A signed-in user who can already edit keeps their own session (and their name in
        // the audit log) instead of being downgraded to an anonymous QR session.
        if (req.principal && req.principal.kind === 'user' && req.principal.permissions.has('board.edit')) {
            return res.redirect('/admin#board');
        }
        // Keep the name an editor already gave if they re-scan.
        const prev = req.principal && req.principal.kind === 'qr' ? req.principal.name : null;
        const ttl = config.qr.sessionMinutes * 60000;
        if (req.principal && req.principal.session) sessions.destroy(req.principal.session);
        const { token, expiresAt } = sessions.create({
            kind: 'qr', screenId: screen.id, data: { name: prev }, ttlMs: ttl, ip: req.ip, userAgent: req.headers['user-agent'],
        });
        sessions.setCookie(res, token, expiresAt);
        audit.log({ principal: { kind: 'qr', screenId: screen.id, screenName: screen.name, name: prev }, ip: req.ip },
            'qr.scan', `screen:${screen.id}`);
        res.redirect('/edit');
    });

    app.get('/edit', (req, res) => {
        if (!req.principal || !req.principal.permissions.has('board.edit')) {
            return res.status(401).sendFile(path.join(PUBLIC, 'expired.html'));
        }
        page('edit.html')(req, res);
    });

    app.get('/login', page('login.html'));
    app.get('/admin', (req, res) => {
        if (!req.principal || req.principal.kind !== 'user') return res.redirect('/login');
        page('admin.html')(req, res);
    });

    // ---- sign-in ----
    const attempts = new Map();
    app.post('/auth/password', (req, res) => {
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
            audit.log({ ip: req.ip }, 'auth.password_failed', null);
            return res.status(401).json({ error: 'Wrong password' });
        }
        attempts.delete(key);
        const user = users.byIdentity('local', 'admin');
        if (!user || !user.active) return res.status(403).json({ error: 'The local admin account is disabled' });
        createUserSession(req, res, user);
        res.json({ ok: true });
    });

    function createUserSession(req, res, user) {
        if (req.principal && req.principal.session) sessions.destroy(req.principal.session);
        const { token, expiresAt } = sessions.create({
            kind: 'user', userId: user.id, ttlMs: config.adminSessionHours * 3600000, ip: req.ip, userAgent: req.headers['user-agent'],
        });
        sessions.setCookie(res, token, expiresAt);
        users.recordLogin(user.id);
        audit.log({ principal: { kind: 'user', userId: user.id, name: user.display_name }, ip: req.ip }, 'auth.login', `user:${user.id}`,
            { provider: user.provider });
    }
    ctx.createUserSession = createUserSession;

    app.post('/auth/logout', (req, res) => {
        if (req.principal && req.principal.session) sessions.destroy(req.principal.session);
        sessions.clearCookie(res);
        res.json({ ok: true });
    });
    app.get('/auth/methods', (req, res) => res.json({
        password: Boolean(config.adminPassword),
        oidc: oidc.enabled ? { name: oidc.displayName, url: '/auth/oidc/login' } : null,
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
        if (err.code && String(err.code).startsWith('SQLITE_CONSTRAINT')) {
            status = 409;
            message = err.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 'That name is already in use' : 'That conflicts with existing data';
        }
        if (status >= 500) {
            console.error(err);
            message = 'Something went wrong';
        }
        res.status(status).json({ error: message });
    });

    // ---- background jobs ----
    const timers = [];
    if (startBackground) {
        weather.start();
        timers.push(setInterval(() => sessions.cleanup(), 10 * 60000));
        timers.push(setInterval(() => {
            for (const id of drivers.sweepOffline(config.drivers.offlineAfterSeconds)) realtime.driversChanged(id);
        }, 15000));
        // Tell screens when the board date rolls over.
        let lastDay = today();
        timers.push(setInterval(() => {
            const d = today();
            if (d !== lastDay) {
                lastDay = d;
                realtime.boardChanged(null);
            }
        }, 20000));
        timers.forEach((t) => t.unref());
    }

    function close() {
        timers.forEach(clearInterval);
        weather.stop();
        realtime.stop();
        io.close();
        db.close();
    }

    return { app, server, io, ctx, close };
}

module.exports = { createApp };
