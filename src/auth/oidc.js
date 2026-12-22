'use strict';

const crypto = require('crypto');

// Sign-in with Keycloak, or any OpenID Connect provider: the authorization-code flow with
// PKCE, set up from the OIDC_* environment variables (src/config.js).
//
//   /auth/oidc/login      sends the browser to the provider
//   /auth/oidc/callback   the provider sends it back with a code; the code is swapped for
//                         tokens, the ID token is checked, and the person is signed in
//
// Who gets in and as what:
//   - The person's Keycloak roles are read from the claim named by OIDC_ROLE_CLAIM. Keycloak
//     puts realm roles in the access token and, unless its mapper is changed, not in the ID
//     token, so the claim is looked for in the ID token, the access token and the userinfo
//     answer.
//   - OIDC_REQUIRED_ROLE must be among them, or the sign-in is refused.
//   - Everyone who gets in has the local role named by OIDC_DEFAULT_ROLE. Holders of
//     OIDC_ADMIN_ROLE are Administrators. The Access page maps other Keycloak roles to
//     local roles, and an admin can give a person more roles by hand there.
//
// No library is used: discovery, the token exchange and the signature check are a few
// plain HTTPS requests and node:crypto.

const STATE_COOKIE = 'hs_oidc';
const STATE_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_S = 120;
const FETCH_TIMEOUT_MS = 10000;
// Signature algorithms accepted on tokens: alg -> [hash, extra options for crypto.verify].
const ALGS = {
    RS256: ['sha256', {}],
    RS384: ['sha384', {}],
    RS512: ['sha512', {}],
    PS256: ['sha256', { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }],
    PS384: ['sha384', { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }],
    PS512: ['sha512', { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }],
    ES256: ['sha256', { dsaEncoding: 'ieee-p1363' }],
    ES384: ['sha384', { dsaEncoding: 'ieee-p1363' }],
    ES512: ['sha512', { dsaEncoding: 'ieee-p1363' }],
};

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const random = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

// Reads a dotted claim path such as "realm_access.roles" or "resource_access.headsup.roles".
function readClaim(claims, path) {
    let v = claims;
    for (const part of String(path).split('.')) v = v == null ? undefined : v[part];
    if (Array.isArray(v)) return v.map(String);
    if (typeof v === 'string') return [v];
    return [];
}

class OidcError extends Error {
    constructor(message, { status = 502, publicMessage = null } = {}) {
        super(message);
        this.status = status;
        // What the person is told; the full message only goes to the server log.
        this.publicMessage = publicMessage;
    }
}

function decodeJwt(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) throw new OidcError('token is not a signed JWT');
    try {
        return {
            header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')),
            payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')),
            signed: `${parts[0]}.${parts[1]}`,
            signature: Buffer.from(parts[2], 'base64url'),
        };
    } catch {
        throw new OidcError('token could not be decoded');
    }
}

module.exports = function oidc(config, { fetchImpl = fetch } = {}) {
    const c = config.oidc;
    const enabled = Boolean(c.enabled);
    if (enabled) {
        const missing = [['OIDC_ISSUER', c.issuer], ['OIDC_CLIENT_ID', c.clientId]].filter(([, v]) => !v).map(([k]) => k);
        if (missing.length) throw new Error(`OIDC_ENABLED is on but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set`);
    }

    async function getJson(url, init = {}) {
        const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'error' });
        const text = await res.text();
        let body = null;
        try {
            body = JSON.parse(text);
        } catch {
            // not JSON
        }
        if (!res.ok) {
            const why = body && (body.error_description || body.error);
            throw new OidcError(`${new URL(url).pathname} answered HTTP ${res.status}${why ? `: ${why}` : ''}`);
        }
        if (!body || typeof body !== 'object') throw new OidcError(`${new URL(url).pathname} did not answer with JSON`);
        return body;
    }

    // The provider's endpoints, read once and kept for an hour.
    let meta = null;
    let metaAt = 0;
    async function discover() {
        if (meta && Date.now() - metaAt < 3600000) return meta;
        const found = await getJson(`${c.issuer}/.well-known/openid-configuration`);
        if (String(found.issuer || '').replace(/\/+$/, '') !== c.issuer) {
            throw new OidcError(`the provider says its issuer is ${found.issuer}, not ${c.issuer}; set OIDC_ISSUER to exactly that`);
        }
        for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
            if (!found[k]) throw new OidcError(`the provider's configuration has no ${k}`);
        }
        meta = found;
        metaAt = Date.now();
        return meta;
    }

    // The provider's signing keys, re-read when a token names one we have not seen (Keycloak
    // rotates them), but not more than once a minute.
    let keys = [];
    let keysAt = 0;
    async function signingKey(header) {
        const pick = () => keys.find((k) => (header.kid ? k.kid === header.kid : true) && (!k.use || k.use === 'sig')
            && (header.alg.startsWith('ES') ? k.kty === 'EC' : k.kty === 'RSA'));
        let key = pick();
        if (!key && Date.now() - keysAt > 60000) {
            keys = (await getJson((await discover()).jwks_uri)).keys || [];
            keysAt = Date.now();
            key = pick();
        }
        if (!key) throw new OidcError('the token was signed with a key the provider does not list');
        return crypto.createPublicKey({ key, format: 'jwk' });
    }

    // Checks a token's signature and issuer and returns its claims.
    async function verified(token) {
        const jwt = decodeJwt(token);
        const alg = ALGS[jwt.header.alg];
        if (!alg) throw new OidcError(`tokens signed with ${jwt.header.alg} are not accepted`);
        const key = await signingKey(jwt.header);
        if (!crypto.verify(alg[0], Buffer.from(jwt.signed), { key, ...alg[1] }, jwt.signature)) {
            throw new OidcError('the token signature is not valid');
        }
        if (String(jwt.payload.iss || '').replace(/\/+$/, '') !== c.issuer) throw new OidcError('the token is from a different issuer');
        const now = Date.now() / 1000;
        if (typeof jwt.payload.exp !== 'number' || jwt.payload.exp < now - CLOCK_SKEW_S) throw new OidcError('the token has expired');
        if (typeof jwt.payload.nbf === 'number' && jwt.payload.nbf > now + CLOCK_SKEW_S) throw new OidcError('the token is not valid yet');
        return jwt.payload;
    }

    // ---- the sign-in attempt, kept in a short-lived signed cookie ----
    const secure = () => Boolean(config.cookieSecure);
    const cookie = (value, maxAgeMs) => [`${STATE_COOKIE}=${value}`, 'Path=/auth/oidc', 'HttpOnly', 'SameSite=Lax',
        `Max-Age=${Math.floor(maxAgeMs / 1000)}`, ...(secure() ? ['Secure'] : [])].join('; ');
    const mac = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('base64url');
    function sealAttempt(secret, attempt) {
        const body = b64url(JSON.stringify(attempt));
        return `${body}.${mac(secret, body)}`;
    }
    function openAttempt(secret, value) {
        const [body, sig] = String(value || '').split('.');
        if (!body || !sig) return null;
        const want = Buffer.from(mac(secret, body));
        const got = Buffer.from(sig);
        if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
        try {
            const attempt = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
            return attempt.exp > Date.now() ? attempt : null;
        } catch {
            return null;
        }
    }

    const redirectUri = (ctx, req) => `${ctx.baseUrl(req)}/auth/oidc/callback`;
    // Back to the sign-in page, which shows the message. It never names the person.
    const fail = (res, message) => res.redirect(`/login?error=${encodeURIComponent(message)}`);

    async function login(req, res, ctx) {
        try {
            const m = await discover();
            const attempt = { state: random(16), nonce: random(16), verifier: random(32), exp: Date.now() + STATE_TTL_MS };
            res.append('Set-Cookie', cookie(sealAttempt(ctx.settings.get('app_secret'), attempt), STATE_TTL_MS));
            const url = new URL(m.authorization_endpoint);
            for (const [k, v] of Object.entries({
                response_type: 'code',
                client_id: c.clientId,
                redirect_uri: redirectUri(ctx, req),
                scope: c.scopes,
                state: attempt.state,
                nonce: attempt.nonce,
                code_challenge: b64url(crypto.createHash('sha256').update(attempt.verifier).digest()),
                code_challenge_method: 'S256',
            })) url.searchParams.set(k, v);
            res.set('Cache-Control', 'no-store');
            res.redirect(url.toString());
        } catch (err) {
            console.error('[oidc] login:', err.message);
            fail(res, `Could not reach ${c.displayName}. Try again in a moment.`);
        }
    }

    async function callback(req, res, ctx) {
        res.set('Cache-Control', 'no-store');
        const attempt = openAttempt(ctx.settings.get('app_secret'), ctx.sessions.parseCookies(req.headers.cookie)[STATE_COOKIE]);
        res.append('Set-Cookie', cookie('', 0));
        try {
            if (typeof req.query.error === 'string') {
                throw new OidcError(`the provider answered ${req.query.error}: ${req.query.error_description || ''}`,
                    { status: 403, publicMessage: req.query.error === 'access_denied' ? 'Sign-in was cancelled.' : null });
            }
            if (!attempt || typeof req.query.state !== 'string' || req.query.state !== attempt.state || typeof req.query.code !== 'string') {
                throw new OidcError('the sign-in attempt was not found or does not match',
                    { status: 400, publicMessage: 'That sign-in took too long or was started somewhere else. Try again.' });
            }
            const m = await discover();
            const form = new URLSearchParams({
                grant_type: 'authorization_code',
                code: req.query.code,
                redirect_uri: redirectUri(ctx, req),
                client_id: c.clientId,
                code_verifier: attempt.verifier,
            });
            if (c.clientSecret) form.set('client_secret', c.clientSecret);
            const tokens = await getJson(m.token_endpoint, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
                body: form.toString(),
            });

            const id = await verified(tokens.id_token);
            const aud = Array.isArray(id.aud) ? id.aud : [id.aud];
            if (!aud.includes(c.clientId)) throw new OidcError('the ID token was issued for a different client');
            if (aud.length > 1 && id.azp !== c.clientId) throw new OidcError('the ID token was issued to a different client');
            if (id.nonce !== attempt.nonce) throw new OidcError('the ID token does not belong to this sign-in attempt');
            if (!id.sub) throw new OidcError('the ID token names no user');

            // The person's roles, from wherever the provider put them.
            const roles = new Set(readClaim(id, c.roleClaim));
            let profile = id;
            if (tokens.access_token) {
                try {
                    const access = await verified(tokens.access_token);
                    if (!access.sub || access.sub === id.sub) readClaim(access, c.roleClaim).forEach((r) => roles.add(r));
                } catch {
                    // an access token that is not a JWT of this issuer carries no roles for us
                }
                if (!roles.size && m.userinfo_endpoint) {
                    try {
                        const info = await getJson(m.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}` } });
                        if (info.sub === id.sub) {
                            readClaim(info, c.roleClaim).forEach((r) => roles.add(r));
                            profile = { ...info, ...id };
                        }
                    } catch (err) {
                        console.warn('[oidc] userinfo:', err.message);
                    }
                }
            }

            const who = profile.preferred_username || profile.email || id.sub;
            if (c.requiredRole && !roles.has(c.requiredRole)) {
                await ctx.audit.log({ ip: req.ip }, 'auth.oidc_refused', null, { username: who, reason: 'missing role', role: c.requiredRole });
                throw new OidcError(`${who} does not have the ${c.requiredRole} role`, {
                    status: 403,
                    publicMessage: `Your ${c.displayName} account does not have access to the crew board. Ask an administrator for the "${c.requiredRole}" role.`,
                });
            }

            const user = await ctx.users.syncExternalUser(c.providerName, {
                subject: id.sub,
                username: profile.preferred_username,
                displayName: profile.name || [profile.given_name, profile.family_name].filter(Boolean).join(' '),
                email: profile.email,
            }, [...roles], {
                alwaysRoles: [c.defaultRole, c.adminRole && roles.has(c.adminRole) ? 'Administrator' : null].filter(Boolean),
            });
            if (!user.active) {
                await ctx.audit.log({ ip: req.ip }, 'auth.oidc_refused', `user:${user.id}`, { username: who, reason: 'turned off' });
                throw new OidcError(`${who} is turned off on the Access page`,
                    { status: 403, publicMessage: 'Your access to the crew board has been turned off. Ask an administrator.' });
            }
            // The ID token is kept with the session so signing out can end the Keycloak session too.
            await ctx.createUserSession(req, res, user, { idToken: tokens.id_token });
            res.redirect('/');
        } catch (err) {
            console.error('[oidc] callback:', err.message);
            fail(res, err.publicMessage || `Sign-in with ${c.displayName} did not work. Try again, or ask an administrator.`);
        }
    }

    // Where to send the browser to end the provider's own session, or null.
    async function logoutUrl(sessionData, returnTo) {
        const idToken = sessionData && sessionData.idToken;
        if (!enabled || !idToken) return null;
        const m = await discover();
        if (!m.end_session_endpoint) return null;
        const url = new URL(m.end_session_endpoint);
        url.searchParams.set('id_token_hint', idToken);
        url.searchParams.set('post_logout_redirect_uri', returnTo);
        url.searchParams.set('client_id', c.clientId);
        return url.toString();
    }

    return { enabled, displayName: c.displayName, login, callback, logoutUrl, readClaim };
};

module.exports.readClaim = readClaim;
