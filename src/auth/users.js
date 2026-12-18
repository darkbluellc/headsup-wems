'use strict';

const { expand } = require('./permissions');

// Users, roles and how a user's permissions are worked out. Provider-agnostic: the
// ADMIN_PASSWORD login and a future Keycloak login both end in a users row whose roles
// decide what they may do.
module.exports = function userService(db) {
    const byIdentity = (provider, subject) => db.get('SELECT * FROM users WHERE provider = ? AND subject = ?', provider, subject);

    async function permissionsFor(userId) {
        const rows = await db.all(`SELECT r.permissions FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                                   WHERE ur.user_id = ?`, userId);
        return expand(rows.flatMap((r) => (Array.isArray(r.permissions) ? r.permissions : [])));
    }

    // Called by an external identity provider (Keycloak) after a successful login.
    // Creates or updates the user, then replaces their mapping-derived roles with the roles
    // mapped from claimValues (e.g. Keycloak realm roles or groups). Manually assigned roles
    // are kept.
    const syncExternalUser = (provider, { subject, username, displayName, email }, claimValues = []) => db.tx(async () => {
        if (!subject) throw new Error('subject is required');
        const user = (await db.run(`INSERT INTO users (provider, subject, username, display_name, email) VALUES (?, ?, ?, ?, ?)
                                    ON CONFLICT (provider, subject) DO UPDATE SET
                                      username = excluded.username, display_name = excluded.display_name, email = excluded.email
                                    RETURNING *`, provider, subject, username || null, displayName || username || null, email || null)).rows[0];
        await db.run("DELETE FROM user_roles WHERE user_id = ? AND source = 'mapping'", user.id);
        await db.run(`INSERT INTO user_roles (user_id, role_id, source)
                      SELECT DISTINCT ?::integer, role_id, 'mapping' FROM role_mappings
                      WHERE provider = ? AND claim_value = ANY(?::text[])
                      ON CONFLICT DO NOTHING`, user.id, provider, [...new Set(claimValues.map(String))]);
        return user;
    });

    return {
        get: (id) => db.get('SELECT * FROM users WHERE id = ?', id),
        byIdentity,
        permissionsFor,
        recordLogin: (userId) => db.run('UPDATE users SET last_login_at = unixepoch() WHERE id = ?', userId),
        syncExternalUser,
    };
};
