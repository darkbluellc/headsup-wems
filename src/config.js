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

    // Keycloak / OIDC. Not implemented yet; see src/auth/oidc.js.
    oidc: {
        enabled: bool(env.OIDC_ENABLED, false),
        providerName: env.OIDC_PROVIDER_NAME || 'keycloak',
        displayName: env.OIDC_DISPLAY_NAME || 'Keycloak',
        issuer: env.OIDC_ISSUER || '',
        clientId: env.OIDC_CLIENT_ID || '',
        clientSecret: env.OIDC_CLIENT_SECRET || '',
        // Claim holding the groups/roles that are mapped to local roles on the Roles page.
        // For Keycloak realm roles this is usually "realm_access.roles"; for groups, "groups".
        roleClaim: env.OIDC_ROLE_CLAIM || 'realm_access.roles',
    },

    weatherUserAgent: env.WEATHER_USER_AGENT || 'headsup-wems crew board',
};

module.exports = config;
