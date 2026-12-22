'use strict';

const QRCode = require('qrcode');

// Socket.IO push. Rooms:
//   board          everyone showing or editing the board (screens, editors, admins)
//   screen:<id>    the sockets of one screen
//   screens        users allowed to see screen status
//   drivers        users allowed to see driver health
module.exports = function realtime(io, { screens, sessions, auth, qr, qrEditing, baseUrlFrom, buildId }) {
    const connected = new Map(); // screenId -> Set<socketId>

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

    return {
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
        stop: () => clearTimeout(qrTimer),
    };
};
