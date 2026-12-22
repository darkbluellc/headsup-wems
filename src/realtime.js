'use strict';

const QRCode = require('qrcode');

// Socket.IO push. Rooms:
//   board          everyone showing or editing the board (screens, editors, admins)
//   screen:<id>    the sockets of one screen
//   screens        users allowed to see screen status
//   drivers        users allowed to see driver health
module.exports = function realtime(io, { screens, displays, sessions, auth, qr, qrEditing, baseUrlFrom, ipOf, buildId }) {
    const connected = new Map(); // screenId -> Set<socketId>
    // The displays (browsers) connected now: screenId -> Map<displayId, { sockets, connectedAt, kept }>.
    // One browser with the screen open in two tabs is one display with two sockets.
    const live = new Map();
    // Test patterns being shown on displays: "<screenId>:<displayId>" -> { pattern, until, label }.
    // Kept here so a display that reloads or reconnects gets its pattern back.
    const patterns = new Map();
    let stopped = false; // the server is shutting down: its database is going away
    const logError = (what) => (e) => stopped || console.error(`[${what}]`, e.message);
    const displaysChanged = (screenId) => io.to('screens').emit('screens:displays', { screenId });

    function activePattern(screenId, displayId) {
        const key = `${screenId}:${displayId}`;
        const p = patterns.get(key);
        if (p && p.until * 1000 <= Date.now()) patterns.delete(key);
        return patterns.get(key) || null;
    }

    // A screen's socket: note which display it is and remember what is known about it.
    function trackDisplay(socket) {
        const screenId = socket.data.screenId;
        const hs = socket.handshake;
        const said = (hs.auth && typeof hs.auth.display === 'object' && hs.auth.display) || {};
        // A browser that cannot keep an id (or an older copy of the page) is a display
        // only for as long as it is connected.
        const ownId = displays.cleanId(said.id);
        const id = ownId || `t-${socket.id}`;
        const kept = Boolean(ownId) && said.persistent !== false;
        const driverId = typeof said.driver === 'string' && /^[0-9a-f-]{36}$/i.test(said.driver) ? said.driver.toLowerCase() : null;
        const about = { screenId, id, ip: ipOf(socket.request), userAgent: hs.headers['user-agent'], driverId };
        socket.data.displayId = id;

        if (!live.has(screenId)) live.set(screenId, new Map());
        const all = live.get(screenId);
        if (!all.has(id)) all.set(id, { sockets: new Set(), connectedAt: Math.floor(Date.now() / 1000), kept });
        all.get(id).sockets.add(socket.id);
        // One thing at a time for this socket, so "left" can never overtake "seen".
        let chain = displays.seen(about).then(() => displaysChanged(screenId), logError('display'));
        const pattern = activePattern(screenId, id);
        if (pattern) socket.emit('pattern', pattern);

        // What the page found out about its display. Sent on connect and when it changes.
        let infoAt = 0;
        socket.on('display:info', (raw) => {
            if (Date.now() - infoAt < 1000) return;
            infoAt = Date.now();
            const info = displays.cleanInfo(raw);
            chain = chain.then(() => displays.seen({ ...about, info })).then(() => displaysChanged(screenId), logError('display'));
        });
        socket.on('disconnect', () => {
            const entry = all.get(id);
            if (entry) {
                entry.sockets.delete(socket.id);
                if (!entry.sockets.size) all.delete(id);
            }
            if (!all.size && live.get(screenId) === all) live.delete(screenId);
            const gone = !all.has(id);
            if (stopped) return;
            chain = chain.then(() => (gone && !kept ? displays.forget(screenId, id) : displays.left(screenId, id)))
                .then(() => displaysChanged(screenId), logError('display'));
        });
    }

    async function qrPayload(screen, base) {
        const { token, expiresAt } = qr.issue(screen);
        const url = `${base}/e/${token}`;
        const svg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
        return { svg, url, expiresAt };
    }

    async function sendQr(socket) {
        const screen = await screens.get(socket.data.screenId);
        if (!screen || !screen.active) return;
        if (!screen.show_qr || !qrEditing()) return socket.emit('qr', null);
        socket.emit('qr', await qrPayload(screen, socket.data.base));
    }

    function screenStatus() {
        const out = {};
        for (const [id, set] of connected) out[id] = set.size;
        return out;
    }

    io.use(async (socket, next) => {
        try {
            const hs = socket.handshake;
            socket.data.base = baseUrlFrom(hs.headers, hs.secure);
            const screenToken = hs.auth && hs.auth.screenToken;
            if (screenToken) {
                const screen = await screens.byToken(screenToken);
                if (!screen || !screen.active) return next(new Error('invalid screen'));
                socket.data.screenId = screen.id;
                return next();
            }
            const session = await sessions.fromToken(sessions.parseCookies(hs.headers.cookie)[sessions.COOKIE]);
            const principal = await auth.principalFor(session);
            if (!principal) return next(new Error('unauthorized'));
            socket.data.principal = { kind: principal.kind, permissions: [...principal.permissions], expiresAt: principal.expiresAt };
            return next();
        } catch (err) {
            console.error('[socket]', err.message);
            return next(new Error('unavailable'));
        }
    });

    io.on('connection', (socket) => {
        socket.emit('hello', { serverTime: Date.now(), buildId });
        socket.join('board');
        if (socket.data.screenId) {
            const id = socket.data.screenId;
            socket.join(`screen:${id}`);
            if (!connected.has(id)) connected.set(id, new Set());
            connected.get(id).add(socket.id);
            screens.markConnected(id).catch((e) => console.error('[socket]', e.message));
            trackDisplay(socket);
            io.to('screens').emit('screens:status', screenStatus());
            sendQr(socket).catch((e) => console.error('[qr]', e));
            socket.on('disconnect', () => {
                const set = connected.get(id);
                if (set) {
                    set.delete(socket.id);
                    if (!set.size) connected.delete(id);
                }
                io.to('screens').emit('screens:status', screenStatus());
            });
        } else {
            const perms = new Set(socket.data.principal.permissions);
            if (perms.has('screens.view')) socket.join('screens');
            if (perms.has('drivers.view')) socket.join('drivers');
            // End the socket when the session does, so expired QR editors stop getting data.
            const ms = socket.data.principal.expiresAt - Date.now();
            if (ms < 2 ** 31) {
                const t = setTimeout(() => socket.disconnect(true), Math.max(ms, 0));
                socket.on('disconnect', () => clearTimeout(t));
            }
        }
        socket.on('time', (cb) => typeof cb === 'function' && cb(Date.now()));
    });

    // Sends these screens their code again (or takes it away, if it is not to be shown).
    function resendQr(ids) {
        for (const id of ids) {
            for (const sid of connected.get(id) || []) {
                const s = io.sockets.sockets.get(sid);
                if (s) sendQr(s).catch((e) => console.error('[qr]', e));
            }
        }
    }

    // Rotate QR codes on every period boundary.
    let qrTimer = null;
    function scheduleQr() {
        const wait = qr.period - (Date.now() % qr.period) + 50;
        qrTimer = setTimeout(() => {
            resendQr([...connected.keys()]);
            scheduleQr();
        }, wait);
        qrTimer.unref();
    }
    scheduleQr();

    // The displays of a screen that are connected now: id -> { tabs, connectedAt, transport, pattern }.
    function liveDisplays(screenId) {
        const out = new Map();
        for (const [id, entry] of live.get(screenId) || []) {
            const first = io.sockets.sockets.get([...entry.sockets][0]);
            out.set(id, {
                tabs: entry.sockets.size,
                connectedAt: entry.connectedAt,
                transport: first ? first.conn.transport.name : null,
                pattern: activePattern(screenId, id),
            });
        }
        return out;
    }

    // Puts a test pattern on one display of a screen (or all of them when displayId is
    // null) for `seconds`, or takes it down (pattern 'off'). The page draws it over the
    // board and says so; a page too old to know how does not answer.
    async function showPattern(screenId, displayId, pattern, seconds, labelFor = () => '') {
        const all = live.get(screenId) || new Map();
        const targets = displayId ? (all.has(displayId) ? [displayId] : []) : [...all.keys()];
        const until = pattern === 'off' ? null : Math.floor(Date.now() / 1000) + seconds;
        let confirmed = 0;
        await Promise.all(targets.map(async (id) => {
            const payload = until ? { pattern, until, label: String(labelFor(id) || '').slice(0, 60) } : null;
            if (payload) patterns.set(`${screenId}:${id}`, payload);
            else patterns.delete(`${screenId}:${id}`);
            const answers = await Promise.all([...all.get(id).sockets].map((sid) => {
                const s = io.sockets.sockets.get(sid);
                return s ? s.timeout(4000).emitWithAck('pattern', payload).then(Boolean, () => false) : false;
            }));
            if (answers.some(Boolean)) confirmed += 1;
        }));
        displaysChanged(screenId);
        return { displays: targets.length, confirmed, until };
    }

    return {
        liveDisplays,
        showPattern,
        // screenId -> the ids of its connected displays.
        connectedDisplays: () => new Map([...live].map(([screenId, all]) => [screenId, new Set(all.keys())])),
        boardChanged: (date = null) => io.to('board').emit('board:changed', { date }),
        screenChanged(id) {
            io.to(`screen:${id}`).emit('board:changed', { date: null });
            resendQr([id]);
        },
        // QR editing was turned on or off: every screen shows or drops its code.
        qrChanged: () => resendQr([...connected.keys()]),
        screenReload: (id) => io.to(`screen:${id}`).emit('reload'),
        screenRevoked(id) {
            io.to(`screen:${id}`).emit('revoked');
            io.in(`screen:${id}`).disconnectSockets(true);
        },
        weatherChanged: (data) => io.to('board').emit('weather', data),
        driversChanged: (id) => io.to('drivers').emit('drivers:changed', { id }),
        screenStatus,
        stop: () => {
            stopped = true;
            clearTimeout(qrTimer);
        },
    };
};
