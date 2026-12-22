'use strict';

const { expand } = require('./permissions');

// Users, roles and how a user's permissions are worked out. Provider-agnostic: the
// ADMIN_PASSWORD login and the Keycloak login both end in a users row whose roles
// decide what they may do.
module.exports = function userService(db) {
    const byIdentity = (provider, subject) => db.get('SELECT * FROM users WHERE provider = ? AND subject = ?', provider, subject);

    async function permissionsFor(userId) {
        const rows = await db.all(`SELECT r.permissions FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                                   WHERE ur.user_id = ?`, userId);
        return expand(rows.flatMap((r) => (Array.isArray(r.permissions) ? r.permissions : [])));
    }

    // Called after a successful sign-in with an external identity provider (Keycloak).
    // Creates or updates the user, then replaces the roles they get from the provider:
    // the roles mapped from claimValues (their Keycloak roles or groups, Access page), plus
    // the local roles named in alwaysRoles (the default role; Administrator for holders of
    // the admin role). Roles an admin assigned by hand are kept.
    const syncExternalUser = (provider, { subject, username, displayName, email }, claimValues = [], { alwaysRoles = [] } = {}) => db.tx(async () => {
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
        await db.run(`INSERT INTO user_roles (user_id, role_id, source)
                      SELECT ?::integer, id, 'mapping' FROM roles WHERE name = ANY(?::text[])
                      ON CONFLICT DO NOTHING`, user.id, [...new Set(alwaysRoles.map(String))]);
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
