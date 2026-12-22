'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const config = require('../src/config');
const { start } = require('./helpers');

// A stand-in for Keycloak: just enough of an OpenID Connect provider, answered through the
// app's fetch. `person` is who "signs in" next; each test sets it.
const ISSUER = 'https://sso.example.test/realms/ems';
const CLIENT_ID = 'headsup';

function provider() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'key-1', use: 'sig', alg: 'RS256' };
    const sign = (payload, key = privateKey) => {
        const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'key-1' })).toString('base64url');
        const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
        return `${head}.${body}.${crypto.sign('sha256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
    };
    const p = {
        person: null,
        // What the provider remembers from the browser's visit to its sign-in page.
        attempt: null,
        tamper: null, // 'signature' | 'nonce' | 'audience'
        rolesInIdToken: false, // Keycloak's default: roles only in the access token
        sign,
        calls: [],
    };
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    p.fetch = async (url, init = {}) => {
        const u = new URL(url);
        p.calls.push(u.pathname);
        if (u.origin !== new URL(ISSUER).origin) throw new Error(`unexpected request to ${u.origin}`);
        if (u.pathname.endsWith('/.well-known/openid-configuration')) {
            return json({
                issuer: ISSUER,
                authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
                token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
                userinfo_endpoint: `${ISSUER}/protocol/openid-connect/userinfo`,
                jwks_uri: `${ISSUER}/protocol/openid-connect/certs`,
                end_session_endpoint: `${ISSUER}/protocol/openid-connect/logout`,
            });
        }
        if (u.pathname.endsWith('/certs')) return json({ keys: [jwk] });
        if (u.pathname.endsWith('/token')) {
            const form = new URLSearchParams(init.body);
            const challenge = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
            if (form.get('code') !== 'the-code' || form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== 'shh'
                || challenge !== p.attempt.code_challenge || form.get('redirect_uri') !== p.attempt.redirect_uri) {
                return json({ error: 'invalid_grant' }, 400);
            }
            const now = Math.floor(Date.now() / 1000);
            const base = { iss: ISSUER, sub: p.person.sub, iat: now, exp: now + 300 };
            const idToken = {
                ...base,
                aud: p.tamper === 'audience' ? 'another-app' : CLIENT_ID,
                nonce: p.tamper === 'nonce' ? 'not-the-nonce' : p.attempt.nonce,
                preferred_username: p.person.username, name: p.person.name, email: p.person.email,
                ...(p.rolesInIdToken ? { realm_access: { roles: p.person.roles } } : {}),
            };
            const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
            return json({
                token_type: 'Bearer',
                id_token: sign(idToken, p.tamper === 'signature' ? other : privateKey),
                access_token: sign({ ...base, aud: 'account', realm_access: { roles: p.person.roles } }),
            });
        }
        return json({ error: 'not_found' }, 404);
    };
    return p;
}

const OIDC = {
    ...config.oidc, enabled: true, issuer: ISSUER, clientId: CLIENT_ID, clientSecret: 'shh', displayName: 'Keycloak',
    requiredRole: 'headsup', defaultRole: 'Editor', adminRole: 'headsup-admin', roleClaim: 'realm_access.roles',
};

// Walks a client through the sign-in: to the provider and back with a code.
async function signIn(app, idp, person, c = app.client()) {
    idp.person = person;
    const go = await c.get('/auth/oidc/login');
    assert.equal(go.status, 302);
    const auth = new URL(go.location);
    idp.attempt = Object.fromEntries(auth.searchParams);
    const back = await c.get(`/auth/oidc/callback?code=the-code&state=${encodeURIComponent(idp.attempt.state)}`);
    return { client: c, auth, back };
}

const SAM = { sub: 'u-1', username: 'sokafor', name: 'Sam Okafor', email: 'sam@example.test', roles: ['headsup', 'offline_access'] };
const ALEX = { sub: 'u-2', username: 'arivera', name: 'Alex Rivera', email: 'alex@example.test', roles: ['offline_access'] };
const MORGAN = { sub: 'u-3', username: 'mchen', name: 'Morgan Chen', email: 'morgan@example.test', roles: ['headsup', 'headsup-admin'] };

test('Keycloak sign-in: a required role, a default role, and roles assigned by an admin', async (t) => {
    const idp = provider();
    const app = await start({ oidc: OIDC, publicUrl: 'https://board.example.test' }, { fetchImpl: idp.fetch, qrEditing: false });
    t.after(app.stop);
    const admin = await app.admin();
    const { unit, screen, screenToken } = await app.seed(admin);
    const today = app.ctx.today();

    await t.test('the sign-in page offers it, and the browser is sent to the provider with PKCE', async () => {
        const methods = (await app.client().get('/auth/methods')).data;
        assert.deepEqual(methods.oidc, { name: 'Keycloak', url: '/auth/oidc/login' });
        const { auth } = await signIn(app, idp, SAM);
        assert.equal(auth.origin + auth.pathname, `${ISSUER}/protocol/openid-connect/auth`);
        assert.equal(auth.searchParams.get('client_id'), CLIENT_ID);
        assert.equal(auth.searchParams.get('redirect_uri'), 'https://board.example.test/auth/oidc/callback');
        assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
        assert.ok(auth.searchParams.get('scope').split(' ').includes('openid'));
        assert.ok(auth.searchParams.get('state') && auth.searchParams.get('nonce') && auth.searchParams.get('code_challenge'));
    });

    await t.test('someone with the required role gets in as an Editor and can edit any unit from anywhere', async () => {
        const { client: sam, back } = await signIn(app, idp, SAM);
        assert.equal(back.status, 302);
        assert.equal(back.location, '/');
        const session = (await sam.get('/api/session')).data;
        assert.equal(session.kind, 'user');
        assert.equal(session.name, 'Sam Okafor');
        assert.deepEqual(session.permissions.sort(), ['announcements.manage', 'board.edit']);
        assert.equal(session.unitScope, null, 'not tied to one screen\'s units');
        assert.deepEqual(session.editWindow, { from: session.editWindow.from, to: require('../src/time').addDays(today, 7) });

        const slots = (await sam.get(`/api/board/${today}`)).data.units[0].slots;
        assert.equal((await sam.patch(`/api/board/${today}/units/${unit.id}/slots/${slots[0].key}`, { person: 'Hughes, Drew' })).status, 200);
        const log = (await admin.get('/api/admin/audit')).data.find((a) => a.action === 'board.slot_update');
        assert.equal(log.actor_name, 'Sam Okafor', 'the change is recorded under their own name');

        // Notes are tagged with a station or with every screen, not by what was scanned.
        const loc = (await admin.post('/api/admin/locations', { name: 'Main Street Station' })).data;
        assert.equal((await sam.post('/api/admin/announcements', { body: 'Bay 2 door is out', locationId: loc.id })).status, 200);
        assert.equal((await sam.post('/api/admin/announcements', { body: 'Staff meeting Tuesday' })).status, 200);
        const notes = (await sam.get('/api/admin/announcements')).data;
        assert.deepEqual(notes.map((n) => [n.body, n.location_name]).sort(), [['Bay 2 door is out', 'Main Street Station'], ['Staff meeting Tuesday', null]]);
        // What the default role does not include stays closed.
        assert.equal((await sam.get('/api/admin/users')).status, 403);
        assert.equal((await sam.post('/api/admin/units', { name: 'P9' })).status, 403);
    });

    await t.test('Keycloak\'s default (roles only in the access token) and roles in the ID token both work', async () => {
        assert.equal(idp.rolesInIdToken, false);
        idp.rolesInIdToken = true;
        const { back } = await signIn(app, idp, SAM);
        assert.equal(back.location, '/');
        idp.rolesInIdToken = false;
    });

    await t.test('someone without the required role is refused, and told which role to ask for', async () => {
        const { client: alex, back } = await signIn(app, idp, ALEX);
        assert.equal(back.status, 302);
        const to = new URL(back.location, app.base);
        assert.equal(to.pathname, '/login');
        assert.match(to.searchParams.get('error'), /does not have access.*"headsup" role/);
        assert.doesNotMatch(back.location, /arivera|alex/i, 'the address never names the person');
        assert.equal((await alex.get('/api/session')).status, 401);
        assert.equal((await admin.get('/api/admin/users')).data.some((u) => u.username === 'arivera'), false, 'and no account is made for them');
        assert.ok((await admin.get('/api/admin/audit')).data.some((a) => a.action === 'auth.oidc_refused'));
    });

    await t.test('a forged or mismatched token is refused', async () => {
        for (const tamper of ['signature', 'nonce', 'audience']) {
            idp.tamper = tamper;
            const { client, back } = await signIn(app, idp, SAM);
            assert.match(back.location, /^\/login\?error=/, tamper);
            assert.equal((await client.get('/api/session')).status, 401, tamper);
        }
        idp.tamper = null;
        // A callback that does not belong to an attempt started in this browser.
        const c = app.client();
        assert.match((await c.get('/auth/oidc/callback?code=the-code&state=made-up')).location, /^\/login\?error=/);
        const { client: other } = await signIn(app, idp, SAM);
        assert.equal((await other.get('/api/session')).status, 200);
        assert.match((await app.client().get(`/auth/oidc/callback?code=the-code&state=${idp.attempt.state}`)).location, /^\/login\?error=/,
            'the state alone is not enough without the browser that started it');
    });

    await t.test('the admin role makes an Administrator; an admin can give a person more roles, or turn them off', async () => {
        const { client: morgan } = await signIn(app, idp, MORGAN);
        assert.ok((await morgan.get('/api/session')).data.permissions.includes('users.manage'));

        const users = (await morgan.get('/api/admin/users')).data;
        const roles = (await morgan.get('/api/admin/roles')).data.roles;
        const role = (name) => roles.find((r) => r.name === name).id;
        const samRow = users.find((u) => u.username === 'sokafor');
        assert.deepEqual(samRow.roles, [{ roleId: role('Editor'), source: 'mapping' }]);
        assert.equal(samRow.provider, 'keycloak');

        assert.equal((await morgan.patch(`/api/admin/users/${samRow.id}`, { roleIds: [role('Scheduler')] })).status, 200);
        const { client: sam } = await signIn(app, idp, SAM);
        const perms = (await sam.get('/api/session')).data.permissions;
        assert.ok(perms.includes('board.edit_any_date') && perms.includes('people.manage'), 'the extra role survives the next sign-in');
        assert.equal((await sam.get('/api/session')).data.editWindow, null);

        // Losing the admin role in Keycloak takes Administrator away at the next sign-in.
        const { client: demoted } = await signIn(app, idp, { ...MORGAN, roles: ['headsup'] });
        assert.deepEqual((await demoted.get('/api/session')).data.permissions.sort(), ['announcements.manage', 'board.edit']);

        assert.equal((await admin.patch(`/api/admin/users/${samRow.id}`, { active: false })).status, 200);
        assert.equal((await sam.get('/api/session')).status, 401, 'turning someone off ends their session');
        const { back } = await signIn(app, idp, SAM);
        assert.match(new URL(back.location, app.base).searchParams.get('error'), /turned off/);
    });

    await t.test('signing out also signs out of Keycloak', async () => {
        const { client: morgan } = await signIn(app, idp, MORGAN);
        const out = (await morgan.post('/auth/logout')).data;
        const url = new URL(out.redirect);
        assert.equal(url.origin + url.pathname, `${ISSUER}/protocol/openid-connect/logout`);
        assert.equal(url.searchParams.get('post_logout_redirect_uri'), 'https://board.example.test/login');
        assert.ok(url.searchParams.get('id_token_hint').split('.').length === 3);
        assert.equal((await morgan.get('/api/session')).status, 401);
        assert.equal((await (await app.admin()).post('/auth/logout')).data.redirect, null, 'the password sign-in has nowhere else to sign out of');
    });

    await t.test('with QR editing off, screens show no code and a scan leads to sign-in', async () => {
        assert.equal((await admin.get('/api/admin/settings')).data.qr_editing, '0', 'a new installation starts with it off');
        assert.equal((await app.client().get(`/api/screen/${screenToken}/board`)).data.screen.showQr, false);
        const scan = await app.scan(screen.id);
        assert.equal(scan.location, '/login');
        assert.equal((await scan.client.get('/api/session')).status, 401);
        assert.equal((await app.client().get('/edit')).location, '/login');

        // Turned on, a scan works as before; turned off again, that session ends.
        await admin.patch('/api/admin/settings', { qr_editing: '1' });
        assert.equal((await app.client().get(`/api/screen/${screenToken}/board`)).data.screen.showQr, true);
        const phone = await app.scan(screen.id);
        assert.equal(phone.location, '/edit');
        assert.equal((await phone.client.get('/api/session')).data.kind, 'qr');
        await admin.patch('/api/admin/settings', { qr_editing: '0' });
        assert.equal((await phone.client.get('/api/session')).status, 401);
    });
});

test('Keycloak sign-in is off unless it is set up, and says what is missing', async (t) => {
    const app = await start();
    t.after(app.stop);
    assert.equal((await app.client().get('/auth/methods')).data.oidc, null);
    assert.equal((await app.client().get('/auth/oidc/login')).status, 404);
    await assert.rejects(() => start({ oidc: { ...OIDC, issuer: '' } }), /OIDC_ISSUER is not set/);
});
