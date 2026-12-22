'use strict';

const { expand, QR_PERMISSIONS, QR_ADD_UNITS } = require('./permissions');

// Builds req.principal from the session cookie:
//   { kind: 'user', userId, name, permissions: Set, unitScope: null, expiresAt }
//   { kind: 'qr', screenId, name, permissions: Set, unitScope: [ids] | null, expiresAt }
module.exports = function authMiddleware({ sessions, users, screens, settings }) {
    async function principalFor(session) {
        if (!session) return null;
        if (session.kind === 'user') {
            const user = await users.get(session.user_id);
            if (!user || !user.active) return null;
            return {
                kind: 'user',
                userId: user.id,
                name: user.display_name || user.username || 'User',
                provider: user.provider,
                permissions: await users.permissionsFor(user.id),
                unitScope: null,
                expiresAt: session.expires_at,
                session,
            };
        }
        if (session.kind === 'qr') {
            // QR editing turned off ends the sessions that came from a scan.
            if (settings.get('qr_editing') !== '1') return null;
            const screen = await screens.get(session.screen_id);
            if (!screen || !screen.active) return null;
            return {
                kind: 'qr',
                screenId: screen.id,
                screenName: screen.name,
                name: (session.data && session.data.name) || null,
                permissions: expand(settings.get('qr_add_units') === '1' ? [...QR_PERMISSIONS, QR_ADD_UNITS] : QR_PERMISSIONS),
                unitScope: screens.unitIds(screen),
                expiresAt: session.expires_at,
                session,
            };
        }
        return null;
    }

    async function load(req, res, next) {
        req.principal = await principalFor(await sessions.fromRequest(req));
        next();
    }

    const can = (req, perm) => Boolean(req.principal && req.principal.permissions.has(perm));

    function requirePerm(...perms) {
        return (req, res, next) => {
            if (!req.principal) return res.status(401).json({ error: 'Sign in required' });
            if (!perms.some((p) => req.principal.permissions.has(p))) return res.status(403).json({ error: 'Not allowed' });
            next();
        };
    }

    function requireUser(req, res, next) {
        if (!req.principal || req.principal.kind !== 'user') return res.status(401).json({ error: 'Sign in required' });
        next();
    }

    // Rejects cross-site state-changing requests. Cookies are SameSite=Lax, and this also
    // checks Origin / Sec-Fetch-Site for defense in depth.
    function sameOrigin(req, res, next) {
        if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
        if (req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).json({ error: 'Cross-site request blocked' });
        const origin = req.headers.origin;
        if (origin) {
            try {
                if (new URL(origin).host !== req.headers.host) return res.status(403).json({ error: 'Cross-site request blocked' });
            } catch {
                return res.status(403).json({ error: 'Bad origin' });
            }
        }
        next();
    }

    return { load, can, requirePerm, requireUser, sameOrigin, principalFor };
};
