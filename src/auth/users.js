'use strict';

const { expand } = require('./permissions');

// Users, roles and how a user's permissions are worked out. Provider-agnostic: the
// ADMIN_PASSWORD login and a future Keycloak login both end in a users row whose roles
// decide what they may do.
module.exports = function userService(db) {
    const q = {
        byId: db.prepare('SELECT * FROM users WHERE id = ?'),
        byIdentity: db.prepare('SELECT * FROM users WHERE provider = ? AND subject = ?'),
        rolePerms: db.prepare(`SELECT DISTINCT r.permissions FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                               WHERE ur.user_id = ?`),
        mappedRoles: db.prepare('SELECT DISTINCT role_id FROM role_mappings WHERE provider = ? AND claim_value = ?'),
    };

    function permissionsFor(userId) {
        const perms = [];
        for (const row of q.rolePerms.all(userId)) {
            try {
                perms.push(...JSON.parse(row.permissions));
            } catch {
                // ignore a corrupt role
            }
        }
        return expand(perms);
    }

    const recordLogin = (userId) => db.prepare('UPDATE users SET last_login_at = unixepoch() WHERE id = ?').run(userId);

    // Called by an external identity provider (Keycloak) after a successful login.
    // Creates or updates the user, then replaces their mapping-derived roles with the roles
    // mapped from claimValues (e.g. Keycloak realm roles or groups). Manually assigned roles
    // are kept.
    const syncExternalUser = db.transaction((provider, { subject, username, displayName, email }, claimValues = []) => {
        if (!subject) throw new Error('subject is required');
        db.prepare(`INSERT INTO users (provider, subject, username, display_name, email) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT (provider, subject) DO UPDATE SET
                      username = excluded.username, display_name = excluded.display_name, email = excluded.email`)
            .run(provider, subject, username || null, displayName || username || null, email || null);
        const user = q.byIdentity.get(provider, subject);
        db.prepare("DELETE FROM user_roles WHERE user_id = ? AND source = 'mapping'").run(user.id);
        const add = db.prepare("INSERT OR IGNORE INTO user_roles (user_id, role_id, source) VALUES (?, ?, 'mapping')");
        for (const value of new Set(claimValues.map(String))) {
            for (const { role_id: roleId } of q.mappedRoles.all(provider, value)) add.run(user.id, roleId);
        }
        return user;
    });

    return {
        get: (id) => q.byId.get(id),
        byIdentity: (provider, subject) => q.byIdentity.get(provider, subject),
        permissionsFor,
        recordLogin,
        syncExternalUser,
    };
};
