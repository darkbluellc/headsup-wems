'use strict';

function bool(v, def = false) {
    if (v === undefined || v === '') return def;
    return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

function int(v, def) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : def;
}

const env = process.env;

const config = {
    port: int(env.PORT, 8080),
    // Public base URL that phones and Pis use to reach the server. Used in QR codes and
    // screen URLs. If unset, it is derived from each request's Host header.
    publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
    // PostgreSQL connection string, e.g. postgres://user:password@host:5432/headsup
    databaseUrl: env.DATABASE_URL || '',
    // Set when running behind a reverse proxy (nginx, Caddy, Traefik) so req.ip and
    // req.protocol come from X-Forwarded-* headers.
    trustProxy: env.TRUST_PROXY === undefined ? false : (/^\d+$/.test(env.TRUST_PROXY) ? int(env.TRUST_PROXY) : env.TRUST_PROXY),
    cookieSecure: bool(env.COOKIE_SECURE, false),

    adminPassword: env.ADMIN_PASSWORD || '',
    adminSessionHours: int(env.ADMIN_SESSION_HOURS, 12),

    qr: {
        rotateSeconds: int(env.QR_ROTATE_SECONDS, 300),
        graceSeconds: int(env.QR_GRACE_SECONDS, 60),
        sessionMinutes: int(env.QR_SESSION_MINUTES, 60),
    },

    drivers: {
        heartbeatSeconds: int(env.DRIVER_HEARTBEAT_SECONDS, 30),
        offlineAfterSeconds: int(env.DRIVER_OFFLINE_AFTER_SECONDS, 95),
    },

    // Screens on the automatic theme go dark this long before sunset and light again this
    // long after sunrise (sun times come from the weather location in Settings).
    darkMode: {
        beforeSunsetMinutes: int(env.DARK_BEFORE_SUNSET_MINUTES, 15),
        afterSunriseMinutes: int(env.DARK_AFTER_SUNRISE_MINUTES, 15),
    },

    // How often units fed from an external schedule (e.g. Medical Director) are refreshed.
    feedPollSeconds: Math.max(30, int(env.FEED_POLL_SECONDS, 300)),

    // Sign-in with Keycloak (or any OpenID Connect provider). See src/auth/oidc.js.
    oidc: {
        enabled: bool(env.OIDC_ENABLED, false),
        providerName: env.OIDC_PROVIDER_NAME || 'keycloak',
        displayName: env.OIDC_DISPLAY_NAME || 'Keycloak',
        // The realm's address, e.g. https://sso.example.org/realms/ems
        issuer: (env.OIDC_ISSUER || '').replace(/\/+$/, ''),
        clientId: env.OIDC_CLIENT_ID || '',
        clientSecret: env.OIDC_CLIENT_SECRET || '',
        scopes: env.OIDC_SCOPES || 'openid profile email',
        // Claim holding the person's Keycloak roles (or groups). Realm roles are
        // "realm_access.roles"; roles of this client are "resource_access.<client id>.roles".
        roleClaim: env.OIDC_ROLE_CLAIM || 'realm_access.roles',
        // The Keycloak role a person must have to sign in at all. Empty lets in anyone the
        // realm lets in.
        requiredRole: env.OIDC_REQUIRED_ROLE === undefined ? 'headsup' : env.OIDC_REQUIRED_ROLE.trim(),
        // The role here (Access page) that everyone who signs in gets.
        defaultRole: env.OIDC_DEFAULT_ROLE === undefined ? 'Editor' : env.OIDC_DEFAULT_ROLE.trim(),
        // Optional: a Keycloak role whose holders are Administrators here.
        adminRole: (env.OIDC_ADMIN_ROLE || '').trim(),
    },

    // When a screen cannot reach this server it asks this address (nothing is sent but the
    // request itself) to tell "the server is down" from "the internet is down". It must
    // answer over the same scheme screens use. Empty turns the check off.
    internetCheckUrl: env.INTERNET_CHECK_URL === undefined ? 'https://www.gstatic.com/generate_204' : env.INTERNET_CHECK_URL.trim(),

    weatherUserAgent: env.WEATHER_USER_AGENT || 'headsup-wems crew board',
};

module.exports = config;
