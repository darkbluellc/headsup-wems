'use strict';

module.exports = function auditService(db) {
    function actorOf(principal) {
        if (!principal) return { type: 'system', id: null, name: 'System' };
        if (principal.kind === 'qr') {
            return { type: 'qr', id: `screen:${principal.screenId}`, name: `${principal.name || 'Unnamed'} (QR via ${principal.screenName})` };
        }
        return { type: 'user', id: String(principal.userId), name: principal.name };
    }

    // Never throws: a failed audit write must not fail the request it describes.
    async function log(req, action, target, details) {
        const a = actorOf(req && req.principal);
        try {
            await db.run(`INSERT INTO audit_log (actor_type, actor_id, actor_name, action, target, details, ip)
                          VALUES (?, ?, ?, ?, ?, ?, ?)`,
            a.type, a.id, a.name, action, target || null, details ? JSON.stringify(details) : null, (req && req.ip) || null);
        } catch (err) {
            console.error('[audit]', action, err.message);
        }
    }

    function list({ limit = 200, before = null } = {}) {
        return before
            ? db.all('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?', before, limit)
            : db.all('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', limit);
    }

    return { log, list, actorOf };
};
