'use strict';

const crypto = require('crypto');

const COOKIE = 'hs_session';
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');

function parseCookies(header) {
    const out = {};
    for (const part of String(header || '').split(';')) {
        const i = part.indexOf('=');
        if (i < 0) continue;
        const k = part.slice(0, i).trim();
        if (!k) continue;
        try {
            out[k] = decodeURIComponent(part.slice(i + 1).trim());
        } catch {
            // ignore malformed cookie
        }
    }
    return out;
}

module.exports = function sessionStore(db, { cookieSecure }) {
    const q = {
        insert: db.prepare(`INSERT INTO sessions (id, kind, user_id, screen_id, data, created_at, expires_at, last_seen_at, ip, user_agent)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
        get: db.prepare('SELECT * FROM sessions WHERE id = ? AND expires_at > ?'),
        touch: db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?'),
        setData: db.prepare('UPDATE sessions SET data = ? WHERE id = ?'),
        destroy: db.prepare('DELETE FROM sessions WHERE id = ?'),
        destroyForUser: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
        destroyForScreen: db.prepare('DELETE FROM sessions WHERE screen_id = ?'),
        cleanup: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    };

    function create({ kind, userId = null, screenId = null, data = {}, ttlMs, ip, userAgent }) {
        const token = crypto.randomBytes(32).toString('base64url');
        const now = Date.now();
        q.insert.run(hash(token), kind, userId, screenId, JSON.stringify(data), now, now + ttlMs, now, ip || null,
            String(userAgent || '').slice(0, 300));
        return { token, expiresAt: now + ttlMs };
    }

    function fromToken(token) {
        if (!token) return null;
        const id = hash(token);
        const row = q.get.get(id, Date.now());
        if (!row) return null;
        if (Date.now() - row.last_seen_at > 60000) q.touch.run(Date.now(), id);
        return { ...row, data: JSON.parse(row.data || '{}') };
    }

    function fromRequest(req) {
        return fromToken(parseCookies(req.headers.cookie)[COOKIE]);
    }

    function setCookie(res, token, expiresAt) {
        const parts = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Expires=${new Date(expiresAt).toUTCString()}`];
        if (cookieSecure) parts.push('Secure');
        res.append('Set-Cookie', parts.join('; '));
    }

    function clearCookie(res) {
        res.append('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);
    }

    return {
        create,
        fromToken,
        fromRequest,
        setCookie,
        clearCookie,
        setData: (session, data) => q.setData.run(JSON.stringify(data), session.id),
        destroy: (session) => q.destroy.run(session.id),
        destroyForUser: (userId) => q.destroyForUser.run(userId),
        destroyForScreen: (screenId) => q.destroyForScreen.run(screenId),
        cleanup: () => q.cleanup.run(Date.now()),
        parseCookies,
        COOKIE,
    };
};
