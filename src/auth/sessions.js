'use strict';

const crypto = require('crypto');

const COOKIE = 'hs_session';
// Remembers the name a QR editor gave, so a phone is only asked once.
const NAME_COOKIE = 'hs_editor';
const NAME_COOKIE_DAYS = 400; // the longest browsers keep a cookie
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

// A name as typed by a person: trimmed, single-spaced, 2 to 60 characters; otherwise null.
function cleanEditorName(v) {
    // eslint-disable-next-line no-control-regex
    const name = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    return name.length >= 2 ? name : null;
}

module.exports = function sessionStore(db, { cookieSecure }) {
    async function create({ kind, userId = null, screenId = null, data = {}, ttlMs, ip, userAgent }) {
        const token = crypto.randomBytes(32).toString('base64url');
        const now = Date.now();
        await db.run(`INSERT INTO sessions (id, kind, user_id, screen_id, data, created_at, expires_at, last_seen_at, ip, user_agent)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        hash(token), kind, userId, screenId, JSON.stringify(data), now, now + ttlMs, now, ip || null, String(userAgent || '').slice(0, 300));
        return { token, expiresAt: now + ttlMs };
    }

    async function fromToken(token) {
        if (!token) return null;
        const id = hash(token);
        const row = await db.get('SELECT * FROM sessions WHERE id = ? AND expires_at > ?', id, Date.now());
        if (!row) return null;
        if (Date.now() - row.last_seen_at > 60000) await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', Date.now(), id);
        return { ...row, data: row.data || {} };
    }

    const cookie = (name, value, expires, extra = []) => [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax',
        `Expires=${new Date(expires).toUTCString()}`, ...(cookieSecure ? ['Secure'] : []), ...extra].join('; ');

    return {
        create,
        fromToken,
        fromRequest: (req) => fromToken(parseCookies(req.headers.cookie)[COOKIE]),
        setCookie: (res, token, expiresAt) => res.append('Set-Cookie', cookie(COOKIE, token, expiresAt)),
        clearCookie: (res) => res.append('Set-Cookie', cookie(COOKIE, '', 0)),
        // The remembered editor name. It is only a convenience (anyone can type any name),
        // so it is not signed.
        rememberedName: (req) => cleanEditorName(parseCookies(req.headers.cookie)[NAME_COOKIE]),
        rememberName: (res, name) => res.append('Set-Cookie',
            cookie(NAME_COOKIE, encodeURIComponent(name), Date.now() + NAME_COOKIE_DAYS * 86400000)),
        forgetName: (res) => res.append('Set-Cookie', cookie(NAME_COOKIE, '', 0)),
        setData: (session, data) => db.run('UPDATE sessions SET data = ? WHERE id = ?', JSON.stringify(data), session.id),
        destroy: (session) => db.run('DELETE FROM sessions WHERE id = ?', session.id),
        destroyForUser: (userId) => db.run('DELETE FROM sessions WHERE user_id = ?', userId),
        destroyForScreen: (screenId) => db.run('DELETE FROM sessions WHERE screen_id = ?', screenId),
        cleanup: () => db.run('DELETE FROM sessions WHERE expires_at <= ?', Date.now()),
        parseCookies,
        cleanEditorName,
        COOKIE,
    };
};
