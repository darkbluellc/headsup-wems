'use strict';

module.exports = function auditService(db) {
    const insert = db.prepare(`INSERT INTO audit_log (actor_type, actor_id, actor_name, action, target, details, ip)
                               VALUES (?, ?, ?, ?, ?, ?, ?)`);

    function actorOf(principal) {
        if (!principal) return { type: 'system', id: null, name: 'System' };
        if (principal.kind === 'qr') {
            return { type: 'qr', id: `screen:${principal.screenId}`, name: `${principal.name || 'Unnamed'} (QR via ${principal.screenName})` };
        }
        return { type: 'user', id: String(principal.userId), name: principal.name };
    }

    function log(req, action, target, details) {
        const a = actorOf(req && req.principal);
        insert.run(a.type, a.id, a.name, action, target || null, details ? JSON.stringify(details) : null, (req && req.ip) || null);
    }

    function list({ limit = 200, before = null } = {}) {
        const rows = before
            ? db.prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?').all(before, limit)
            : db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
        return rows.map((r) => ({ ...r, details: r.details ? JSON.parse(r.details) : null }));
    }

    return { log, list, actorOf };
};
