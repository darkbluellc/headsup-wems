'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

test('admin sign-in, QR editing, scopes and expiry', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { unit, screen, screenToken } = await app.seed(admin);

    await t.test('the admin API needs a signed-in user', async () => {
        const anon = app.client();
        assert.equal((await anon.get('/api/admin/catalog')).status, 401);
        assert.equal((await anon.post('/auth/password', { password: 'nope' })).status, 401);
        assert.equal((await anon.get('/api/board/2026-12-18')).status, 401);
    });

    await t.test('a screen reads its board with its token only', async () => {
        const anon = app.client();
        const ok = await anon.get(`/api/screen/${screenToken}/board`);
        assert.equal(ok.status, 200);
        assert.equal(ok.data.board.units[0].slots.length, 6);
        assert.equal(ok.data.board.units[0].vehicle.number, '26613');
        assert.equal((await anon.get('/api/screen/not-a-token/board')).status, 404);
    });

    const today = app.ctx.today();
    const scan = async () => {
        const c = app.client();
        const { token } = app.ctx.qr.issue(app.ctx.screens.get(screen.id));
        const r = await c.get(`/e/${token}`);
        assert.equal(r.status, 302);
        assert.equal(r.location, '/edit');
        return c;
    };

    await t.test('scanning the QR code gives a one-hour edit session', async () => {
        const editor = await scan();
        const s = (await editor.get('/api/session')).data;
        assert.equal(s.kind, 'qr');
        assert.deepEqual(s.permissions, ['board.edit']);
        const minutes = (s.expiresAt - Date.now()) / 60000;
        assert.ok(minutes > 59 && minutes <= 60, `expires in ~60 minutes (got ${minutes})`);

        const key = (await editor.get(`/api/board/${today}`)).data.units[0].slots[0].key;
        const url = `/api/board/${today}/units/${unit.id}/slots/${key}`;
        assert.equal((await editor.patch(url, { person: 'Smith, Jim' })).status, 428, 'must give a name first');
        assert.equal((await editor.post('/api/session/name', { name: 'Dan' })).status, 200);
        assert.equal((await editor.patch(url, { person: 'Smith, Jim' })).status, 200);
        assert.equal((await editor.get(`/api/board/${today}`)).data.units[0].slots[0].person, 'Smith, Jim');

        assert.equal((await editor.get('/api/board/2031-01-01')).status, 403, 'outside the edit window');
        assert.equal((await editor.post(`/api/board/${today}/units/${unit.id}/reset`)).status, 403, 'QR editors cannot reset');
        assert.equal((await editor.get('/api/admin/catalog')).status, 401, 'QR editors are not admins');

        const log = (await admin.get('/api/admin/audit')).data.find((a) => a.action === 'board.slot_update');
        assert.match(log.actor_name, /^Dan \(QR via Main TV\)$/);
    });

    await t.test('an expired or junk QR token is refused', async () => {
        const c = app.client();
        const old = app.ctx.qr.issue(app.ctx.screens.get(screen.id), Date.now() - 20 * 60000).token;
        assert.equal((await c.get(`/e/${old}`)).status, 410);
        assert.equal((await c.get('/e/1.abc.0123456789abcdef')).status, 410);
    });

    await t.test('an edit session stops working when it expires', async () => {
        const editor = await scan();
        await editor.post('/api/session/name', { name: 'Dan' });
        app.ctx.db.prepare("UPDATE sessions SET expires_at = ? WHERE kind = 'qr'").run(Date.now() - 1);
        assert.equal((await editor.get(`/api/board/${today}`)).status, 401);
    });

    await t.test('a screen limited to some units limits its QR editors too', async () => {
        const other = (await admin.post('/api/admin/units', { name: 'P2', kind: 'als' })).data;
        await admin.patch(`/api/admin/screens/${screen.id}`, { unitIds: [other.id] });
        const editor = await scan();
        await editor.post('/api/session/name', { name: 'Dan' });
        const b = (await editor.get(`/api/board/${today}`)).data;
        assert.deepEqual(b.units.map((u) => u.name), ['P2']);
        assert.equal((await editor.post(`/api/board/${today}/units/${unit.id}/slots`, { start: '06:00', end: '14:00' })).status, 403);
        await admin.patch(`/api/admin/screens/${screen.id}`, { unitIds: [] });
    });

    await t.test('giving a screen a new URL kills the old URL and its edit sessions', async () => {
        const editor = await scan();
        const fresh = (await admin.post(`/api/admin/screens/${screen.id}/regenerate`)).data;
        assert.notEqual(fresh.url, screen.url);
        assert.equal((await app.client().get(`/api/screen/${screenToken}/board`)).status, 404);
        assert.equal((await editor.get('/api/session')).status, 401);
    });

    await t.test('cross-site writes are blocked', async () => {
        const r = await admin.call('POST', '/api/admin/vehicles', { number: 'X1' }, { origin: 'https://evil.example' });
        assert.equal(r.status, 403);
    });
});

test('roles decide what a user can do', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { db, users, sessions } = app.ctx;

    // What a Keycloak login will do: map the token's roles onto local roles.
    const it = db.prepare("SELECT id FROM roles WHERE name = 'IT'").get();
    await admin.post('/api/admin/role-mappings', { provider: 'keycloak', claimValue: 'headsup-it', roleId: it.id });
    const user = users.syncExternalUser('keycloak', { subject: 'kc-123', username: 'pat', displayName: 'Pat Example' }, ['headsup-it', 'unrelated']);
    const { token } = sessions.create({ kind: 'user', userId: user.id, ttlMs: 60000 });
    const pat = app.client();
    const asPat = (method, path, body) => pat.call(method, path, body, { cookie: `${sessions.COOKIE}=${token}` });

    assert.equal((await asPat('GET', '/api/admin/screens')).status, 200, 'IT can see screens');
    assert.equal((await asPat('GET', '/api/admin/drivers')).status, 200, 'IT can see drivers');
    assert.equal((await asPat('POST', '/api/admin/units', { name: 'X' })).status, 403, 'IT cannot manage units');
    assert.equal((await asPat('GET', '/api/admin/roles')).status, 403, 'IT cannot manage access');
    assert.equal((await asPat('GET', '/api/board/2026-12-18')).status, 403, 'IT cannot edit the board');

    // Losing the Keycloak role removes the mapped role at the next login; manual roles stay.
    const scheduler = db.prepare("SELECT id FROM roles WHERE name = 'Scheduler'").get();
    await admin.patch(`/api/admin/users/${user.id}`, { roleIds: [scheduler.id] });
    users.syncExternalUser('keycloak', { subject: 'kc-123', username: 'pat' }, []);
    assert.equal((await asPat('GET', '/api/admin/drivers')).status, 403);
    assert.equal((await asPat('GET', '/api/board/2031-01-01')).status, 200, 'Scheduler can edit any date');

    await admin.patch(`/api/admin/users/${user.id}`, { active: false });
    assert.equal((await asPat('GET', '/api/session')).status, 401, 'deactivated users are signed out');

    const builtin = db.prepare("SELECT id FROM roles WHERE name = 'Administrator'").get();
    assert.equal((await admin.patch(`/api/admin/roles/${builtin.id}`, { permissions: [] })).status, 400, 'Administrator is fixed');
});

test('drivers register by heartbeat, receive commands and go offline', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { screenToken } = await app.seed(admin);
    await admin.post('/api/admin/locations', { name: 'Main Street Station' });
    const id = '123e4567-e89b-42d3-a456-426614174000';
    const beat = (body, token = screenToken) => app.client().call('POST', '/api/driver/heartbeat',
        { driverId: id, version: '1.0.0', telemetry: { hostname: 'pi-main', ips: [{ iface: 'wlan0', address: '10.0.0.5', family: 'ipv4' }] }, ...body },
        { authorization: `Bearer ${token}` });

    assert.equal((await beat({}, 'wrong')).status, 401);
    const first = await beat({ suggestedName: 'Main St TV 1', suggestedLocation: 'main street station' });
    assert.equal(first.status, 200);
    assert.deepEqual(first.data.driver, { id, name: 'Main St TV 1', location: 'Main Street Station' });
    assert.deepEqual(first.data.commands, []);

    let list = (await admin.get('/api/admin/drivers')).data.drivers;
    assert.equal(list.length, 1);
    assert.equal(list[0].online, true);
    assert.equal(list[0].telemetry.ips[0].address, '10.0.0.5');

    await admin.patch(`/api/admin/drivers/${id}`, { name: 'Day room Pi' });
    const cmd = (await admin.post(`/api/admin/drivers/${id}/commands`, { type: 'reload' })).data;
    assert.equal((await admin.post(`/api/admin/drivers/${id}/commands`, { type: 'rm -rf' })).status, 400);
    const second = await beat({ suggestedName: 'ignored after registration' });
    assert.equal(second.data.driver.name, 'Day room Pi', 'the admin-set name wins');
    assert.deepEqual(second.data.commands, [{ id: cmd.id, type: 'reload' }]);
    const third = await beat({ commandResults: [{ id: cmd.id, ok: true, message: 'browser restarted' }] });
    assert.deepEqual(third.data.commands, [], 'commands are delivered once');
    const detail = (await admin.get(`/api/admin/drivers/${id}`)).data;
    assert.equal(detail.commands[0].message, 'browser restarted');

    app.ctx.db.prepare('UPDATE drivers SET last_seen_at = unixepoch() - 600').run();
    assert.deepEqual(app.ctx.drivers.sweepOffline(95), [id]);
    list = (await admin.get('/api/admin/drivers')).data.drivers;
    assert.equal(list[0].online, false);
});

test('the saved roster can be edited and a fix reaches the board', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { unit } = await app.seed(admin);
    const today = app.ctx.today();
    const key = (await admin.get(`/api/board/${today}`)).data.units[0].slots[0].key;
    await admin.patch(`/api/board/${today}/units/${unit.id}/slots/${key}`, { person: 'Prendergst, Brian' });
    await admin.post('/api/admin/people', { names: 'Shim, Joseph\nHelms, Jackie\nshim, joseph\n\n' });
    let people = (await admin.get('/api/admin/people')).data;
    assert.deepEqual(people.map((p) => p.name), ['Helms, Jackie', 'Prendergst, Brian', 'Shim, Joseph']);
    assert.equal((await admin.get('/api/editor/meta')).data.people[0], 'Prendergst, Brian', 'most used first');

    const typo = people.find((p) => p.name.startsWith('Prend'));
    await admin.patch(`/api/admin/people/${typo.id}`, { name: 'Prendergast, Brian' });
    assert.equal((await admin.get(`/api/board/${today}`)).data.units[0].slots[0].person, 'Prendergast, Brian');
    await admin.del(`/api/admin/people/${typo.id}`);
    people = (await admin.get('/api/admin/people')).data;
    assert.equal(people.length, 2);
    assert.equal((await admin.get(`/api/board/${today}`)).data.units[0].slots[0].person, 'Prendergast, Brian', 'removing from the roster leaves the board alone');
});
