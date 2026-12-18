'use strict';

// Keycloak / OpenID Connect sign-in — the seam is in place but the flow is not built yet.
//
// What is ready:
//   - users are keyed by (provider, subject), so Keycloak users sit next to the local admin;
//   - roles are sets of permissions, and every route checks permissions, never "is admin";
//   - role_mappings (Roles page) map values of a token claim (realm roles or groups) to
//     local roles, and users.syncExternalUser() applies them at each login;
//   - the login page shows a "Sign in with <OIDC_DISPLAY_NAME>" button when OIDC_ENABLED=true.
//
// To finish it:
//   1. npm install openid-client
//   2. login(req, res): discover config.oidc.issuer, build an authorization URL with PKCE
//      (code_verifier + state + nonce kept in a short-lived signed cookie), redirect.
//   3. callback(req, res): exchange the code, validate the ID token, then
//        const claims = tokens.claims();
//        const user = users.syncExternalUser(config.oidc.providerName, {
//            subject: claims.sub, username: claims.preferred_username,
//            displayName: claims.name, email: claims.email,
//        }, readClaim(claims, config.oidc.roleClaim));
//        if (!user.active) -> 403
//        createUserSession(req, res, user)   // same function the password login uses
//   4. Optionally add RP-initiated logout (end_session_endpoint) to /auth/logout.

// Reads a dotted claim path such as "realm_access.roles" or "resource_access.headsup.roles".
function readClaim(claims, path) {
    let v = claims;
    for (const part of String(path).split('.')) v = v == null ? undefined : v[part];
    if (Array.isArray(v)) return v.map(String);
    if (typeof v === 'string') return [v];
    return [];
}

module.exports = function oidc(config) {
    const enabled = config.oidc.enabled;
    const notReady = (req, res) => res.status(501).send('Keycloak sign-in is not implemented yet. See src/auth/oidc.js.');
    return {
        enabled,
        displayName: config.oidc.displayName,
        login: notReady,
        callback: notReady,
        readClaim,
    };
};

module.exports.readClaim = readClaim;
