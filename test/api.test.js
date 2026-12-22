'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');
const time = require('../src/time');

// The smallest files that pass for each image type.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>');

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
        assert.ok(ok.data.board.units[0].slots.length >= 6);
        assert.equal(ok.data.board.units[0].vehicle.number, '26613');
        assert.equal(ok.data.screen.theme, 'auto', 'new screens follow sunset');
        assert.equal(typeof ok.data.screen.dark.dark, 'boolean');
        assert.ok(ok.data.screen.dark.changes.length >= 2);
        assert.equal((await anon.get('/api/screen/not-a-token/board')).status, 404);
    });

    const today = app.ctx.today();
    const scan = async (c) => {
        const r = await app.scan(screen.id, c);
        assert.equal(r.status, 302);
        assert.equal(r.location, '/edit');
        return r.client;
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
        assert.equal((await editor.patch(url, { person: 'Rivera, Alex' })).status, 428, 'must give a name first');
        assert.equal((await editor.post('/api/session/name', { name: 'Dan' })).status, 200);
        assert.equal((await editor.patch(url, { person: 'Rivera, Alex' })).status, 200);
        assert.equal((await editor.get(`/api/board/${today}`)).data.units[0].slots[0].person, 'Rivera, Alex');

        assert.equal((await editor.post(`/api/board/${today}/units/${unit.id}/reset`)).status, 403, 'QR editors cannot reset');
        assert.equal((await editor.get('/api/admin/catalog')).status, 401, 'QR editors are not admins');

        const log = (await admin.get('/api/admin/audit')).data.find((a) => a.action === 'board.slot_update');
        assert.match(log.actor_name, /^Dan \(QR via Main TV\)$/);
        assert.equal(log.details.after.person, 'Rivera, Alex');
    });

    await t.test('QR editors can work up to seven days ahead, and no further', async () => {
        const editor = await scan();
        await editor.post('/api/session/name', { name: 'Dan' });
        const w = (await editor.get('/api/session')).data.editWindow;
        assert.equal(w.to, time.addDays(today, 7));
        const week = time.addDays(today, 7);
        const key = (await editor.get(`/api/board/${week}`)).data.units[0].slots[0].key;
        assert.equal((await editor.patch(`/api/board/${week}/units/${unit.id}/slots/${key}`, { person: 'Chen, Morgan' })).status, 200);
        assert.equal((await editor.get(`/api/board/${time.addDays(today, 8)}`)).status, 403);
        assert.equal((await editor.get(`/api/board/${time.addDays(w.from, -1)}`)).status, 403, 'not the past either');
        assert.equal((await editor.get('/api/board/2031-01-01')).status, 403);
    });

    await t.test('a phone is asked for a name once, then remembered', async () => {
        const phone = await scan();
        assert.equal((await phone.get('/api/session')).data.name, null, 'a new device has no name');
        await phone.post('/api/session/name', { name: '  Sam   Okafor ' });
        assert.ok(phone.jar.has('hs_editor'), 'the name is kept in its own cookie');

        // Later: the one-hour session is long gone, but the phone still has the name cookie.
        phone.jar.delete('hs_session');
        await scan(phone);
        const s = (await phone.get('/api/session')).data;
        assert.equal(s.name, 'Sam Okafor');
        const key = (await phone.get(`/api/board/${today}`)).data.units[0].slots[1].key;
        assert.equal((await phone.patch(`/api/board/${today}/units/${unit.id}/slots/${key}`, { person: 'Novak, Jordan' })).status, 200,
            'no name prompt the second time');

        // If the cookie is gone (cleared, or another device), they are asked again.
        phone.jar.clear();
        await scan(phone);
        assert.equal((await phone.get('/api/session')).data.name, null);
        assert.equal((await phone.post('/api/session/name', { name: 'x' })).status, 400, 'a name needs at least two characters');
    });

    await t.test('an expired or junk QR token is refused', async () => {
        const c = app.client();
        const old = app.ctx.qr.issue(await app.ctx.screens.get(screen.id), Date.now() - 20 * 60000).token;
        assert.equal((await c.get(`/e/${old}`)).status, 410);
        assert.equal((await c.get('/e/1.abc.0123456789abcdef')).status, 410);
    });

    await t.test('an edit session stops working when it expires', async () => {
        const editor = await scan();
        await editor.post('/api/session/name', { name: 'Dan' });
        await app.ctx.db.run("UPDATE sessions SET expires_at = ? WHERE kind = 'qr'", Date.now() - 1);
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

    await t.test('cross-site writes are blocked and duplicate names are refused', async () => {
        const r = await admin.call('POST', '/api/admin/vehicles', { number: 'X1' }, { origin: 'https://evil.example' });
        assert.equal(r.status, 403);
        const dup = await admin.post('/api/admin/units', { name: 'P1' });
        assert.equal(dup.status, 409);
        assert.match(dup.data.error, /already in use/);
    });
});

test('roles decide what a user can do', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { db, users, sessions } = app.ctx;
    const roleId = async (name) => (await db.get('SELECT id FROM roles WHERE name = ?', name)).id;

    // What a Keycloak login will do: map the token's roles onto local roles.
    await admin.post('/api/admin/role-mappings', { provider: 'keycloak', claimValue: 'headsup-it', roleId: await roleId('IT') });
    const user = await users.syncExternalUser('keycloak', { subject: 'kc-123', username: 'pat', displayName: 'Pat Example' }, ['headsup-it', 'unrelated']);
    const { token } = await sessions.create({ kind: 'user', userId: user.id, ttlMs: 60000 });
    const pat = app.client();
    const asPat = (method, path, body) => pat.call(method, path, body, { cookie: `${sessions.COOKIE}=${token}` });

    assert.equal((await asPat('GET', '/api/admin/screens')).status, 200, 'IT can see screens');
    assert.equal((await asPat('GET', '/api/admin/drivers')).status, 200, 'IT can see drivers');
    assert.equal((await asPat('POST', '/api/admin/units', { name: 'X' })).status, 403, 'IT cannot manage units');
    assert.equal((await asPat('GET', '/api/admin/roles')).status, 403, 'IT cannot manage access');
    assert.equal((await asPat('GET', '/api/board/2026-12-18')).status, 403, 'IT cannot edit the board');

    // Losing the Keycloak role removes the mapped role at the next login; manual roles stay.
    await admin.patch(`/api/admin/users/${user.id}`, { roleIds: [await roleId('Scheduler')] });
    await users.syncExternalUser('keycloak', { subject: 'kc-123', username: 'pat' }, []);
    assert.equal((await asPat('GET', '/api/admin/drivers')).status, 403);
    assert.equal((await asPat('GET', '/api/board/2031-01-01')).status, 200, 'Scheduler can edit any date');

    await admin.patch(`/api/admin/users/${user.id}`, { active: false });
    assert.equal((await asPat('GET', '/api/session')).status, 401, 'deactivated users are signed out');

    assert.equal((await admin.patch(`/api/admin/roles/${await roleId('Administrator')}`, { permissions: [] })).status, 400, 'Administrator is fixed');
});

test('drivers register by heartbeat, receive commands, send screenshots and go offline', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { screenToken } = await app.seed(admin);
    await admin.post('/api/admin/locations', { name: 'Main Street Station' });
    const id = '123e4567-e89b-42d3-a456-426614174000';
    const beat = (body, token = screenToken) => app.client().call('POST', '/api/driver/heartbeat',
        {
            driverId: id,
            version: '1.1.0',
            telemetry: { hostname: 'pi-main', ips: [{ iface: 'wlan0', address: '10.0.0.5', family: 'ipv4' }], capabilities: { screenshot: true } },
            ...body,
        },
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
    assert.equal(list[0].canScreenshot, true);
    assert.equal(list[0].screenshot, null);

    await admin.patch(`/api/admin/drivers/${id}`, { name: 'Day room Pi' });
    const cmd = (await admin.post(`/api/admin/drivers/${id}/commands`, { type: 'reload' })).data;
    assert.equal((await admin.post(`/api/admin/drivers/${id}/commands`, { type: 'rm -rf' })).status, 400);
    const second = await beat({ suggestedName: 'ignored after registration' });
    assert.equal(second.data.driver.name, 'Day room Pi', 'the admin-set name wins');
    assert.deepEqual(second.data.commands, [{ id: cmd.id, type: 'reload' }]);
    const third = await beat({ commandResults: [{ id: cmd.id, ok: true, message: 'browser restarted' }] });
    assert.deepEqual(third.data.commands, [], 'commands are delivered once');
    let detail = (await admin.get(`/api/admin/drivers/${id}`)).data;
    assert.equal(detail.commands[0].message, 'browser restarted');
    assert.equal(detail.commands[0].ok, true);

    await t.test('an admin asks for a screenshot and the driver sends it', async () => {
        const shot = (await admin.post(`/api/admin/drivers/${id}/commands`, { type: 'screenshot' })).data;
        assert.deepEqual((await beat({})).data.commands, [{ id: shot.id, type: 'screenshot' }]);
        assert.equal((await admin.get(`/api/admin/drivers/${id}/screenshot`)).status, 404, 'nothing until it arrives');

        const upload = (body, headers = {}) => app.client().call('POST', '/api/driver/screenshot', body, {
            authorization: `Bearer ${screenToken}`, 'content-type': 'image/jpeg', 'x-driver-id': id, 'x-command-id': String(shot.id), ...headers,
        });
        assert.equal((await upload(JPEG, { authorization: 'Bearer wrong' })).status, 401);
        assert.equal((await upload(JPEG, { 'x-driver-id': '00000000-0000-4000-8000-000000000000' })).status, 404);
        assert.equal((await upload(Buffer.from('<html>not an image</html>'))).status, 415);
        assert.equal((await upload(JPEG, { 'content-type': 'text/html' })).status, 415);
        assert.equal((await upload(Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]))).status, 413);
        assert.equal((await upload(JPEG)).status, 200);

        const got = await admin.get(`/api/admin/drivers/${id}/screenshot`);
        assert.equal(got.status, 200);
        assert.equal(got.headers.get('content-type'), 'image/jpeg');
        assert.ok(got.bytes.equals(JPEG), 'the admin sees exactly what the driver sent');
        detail = (await admin.get(`/api/admin/drivers/${id}`)).data;
        assert.equal(detail.driver.screenshot.size, JPEG.length);

        // Screenshots have their own permission.
        const { db, users, sessions } = app.ctx;
        const role = (await admin.post('/api/admin/roles', { name: 'Driver viewer', permissions: ['drivers.view', 'drivers.manage'] })).data;
        const user = await users.syncExternalUser('keycloak', { subject: 'kc-9', username: 'lee' }, []);
        await db.run("INSERT INTO user_roles (user_id, role_id, source) VALUES (?, ?, 'manual')", user.id, role.id);
        const { token } = await sessions.create({ kind: 'user', userId: user.id, ttlMs: 60000 });
        const asLee = (method, path, body) => app.client().call(method, path, body, { cookie: `${sessions.COOKIE}=${token}` });
        assert.equal((await asLee('GET', `/api/admin/drivers/${id}/screenshot`)).status, 403);
        assert.equal((await asLee('POST', `/api/admin/drivers/${id}/commands`, { type: 'screenshot' })).status, 403);
        assert.equal((await asLee('POST', `/api/admin/drivers/${id}/commands`, { type: 'reload' })).status, 200);
    });

    await app.ctx.db.run('UPDATE drivers SET last_seen_at = unixepoch() - 600');
    assert.deepEqual(await app.ctx.drivers.sweepOffline(95), [id]);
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
    await admin.patch(`/api/board/${today}/units/${unit.id}/slots/${key}`, { person: 'Kowalsky, Ada' });
    await admin.post('/api/admin/people', { names: 'Yamada, Ken\nFischer, Lena\nyamada, ken\n\n' });
    let people = (await admin.get('/api/admin/people')).data;
    assert.deepEqual(people.map((p) => p.name), ['Fischer, Lena', 'Kowalsky, Ada', 'Yamada, Ken']);
    assert.equal(people[1].useCount, 1);
    assert.equal((await admin.get('/api/editor/meta')).data.people[0], 'Kowalsky, Ada', 'most used first');

    const typo = people.find((p) => p.name.startsWith('Kowal'));
    await admin.patch(`/api/admin/people/${typo.id}`, { name: 'Kowalski, Ada' });
    assert.equal((await admin.get(`/api/board/${today}`)).data.units[0].slots[0].person, 'Kowalski, Ada');
    assert.equal((await admin.patch(`/api/admin/people/${typo.id}`, { name: 'yamada, ken' })).status, 409, 'two people cannot share a name');
    await admin.del(`/api/admin/people/${typo.id}`);
    people = (await admin.get('/api/admin/people')).data;
    assert.equal(people.length, 2);
    assert.equal((await admin.get(`/api/board/${today}`)).data.units[0].slots[0].person, 'Kowalski, Ada', 'removing from the roster leaves the board alone');
});

test('standard shifts: a crew member can have several shifts of their own', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { unit } = await app.seed(admin);
    const put = (templates) => admin.call('PUT', `/api/admin/units/${unit.id}/templates`, { templates });
    const twelves = [{ start: '07:00', end: '19:00' }, { start: '19:00', end: '07:00' }];
    const eights = [{ start: '07:00', end: '15:00' }, { start: '15:00', end: '23:00' }, { start: '23:00', end: '07:00' }];

    assert.equal((await put([{ days: 127, start: '07:00', end: '19:00', seats: 3, seatTimes: [twelves, eights, [{ start: '07:00', end: '19:00' }]] }])).status, 200);
    const [saved] = (await admin.get(`/api/admin/units/${unit.id}/templates`)).data;
    assert.deepEqual(saved.seatTimes, [twelves, eights, null], 'a member on the shift\'s own times is stored as nothing');
    const board = (await admin.get(`/api/board/${app.ctx.today()}`)).data.units[0];
    assert.deepEqual(board.slots.map((s) => `${s.start}-${s.end}`),
        ['07:00-15:00', '07:00-19:00', '07:00-19:00', '15:00-23:00', '19:00-07:00', '23:00-07:00']);

    const bad = await put([{ days: 127, start: '07:00', end: '19:00', seats: 2, seatTimes: [twelves, [{ start: '07:00', end: '' }]] }]);
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /crew member 2 needs a start and end time/);
    const many = await put([{ days: 127, start: '07:00', end: '19:00', seats: 1, seatTimes: [Array.from({ length: 7 }, () => twelves[0])] }]);
    assert.equal(many.status, 400);
    assert.match(many.data.error, /at most 6 shifts/);
});

test('a hidden unit or a one-off unit can be put on the board for one day', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { unit, section, screenToken } = await app.seed(admin);
    const today = app.ctx.today();
    const tomorrow = time.addDays(today, 1);
    const names = async (c, date) => (await c.get(`/api/board/${date}`)).data.units.map((u) => u.name);
    const onScreen = async () => (await admin.get(`/api/screen/${screenToken}/board`)).data.board.units.map((u) => u.name);

    // A hidden unit: in the Units list, not on the board.
    const spare = (await admin.post('/api/admin/units', { name: 'P9', kind: 'als', sectionId: section.id, active: false })).data;
    await admin.call('PUT', `/api/admin/units/${spare.id}/templates`, { templates: [{ days: 127, start: '08:00', end: '20:00', seats: 2 }] });
    assert.deepEqual(await names(admin, today), ['P1']);
    assert.deepEqual((await admin.get(`/api/board/${today}`)).data.hiddenUnits.map((u) => u.name), ['P9']);
    assert.equal((await admin.patch(`/api/board/${today}/units/${spare.id}`, { note: 'x' })).status, 404, 'not on the board yet');

    // Put it up for today: it brings its standard shifts and can be edited like any unit.
    assert.equal((await admin.post(`/api/board/${today}/units`, { unitId: spare.id })).status, 200);
    let board = (await admin.get(`/api/board/${today}`)).data;
    const p9 = board.units.find((u) => u.name === 'P9');
    assert.equal(p9.dayOnly, 'hidden');
    assert.deepEqual(p9.slots.map((s) => `${s.start}-${s.end}`), ['08:00-20:00', '08:00-20:00']);
    assert.deepEqual(board.hiddenUnits, []);
    await admin.patch(`/api/board/${today}/units/${spare.id}/slots/${p9.slots[0].key}`, { person: 'Chen, Morgan' });
    assert.deepEqual(await names(admin, tomorrow), ['P1'], 'other days are untouched');
    assert.deepEqual(await onScreen(), ['P1', 'P9']);
    assert.equal((await admin.post(`/api/board/${today}/units`, { unitId: unit.id })).status, 409, 'P1 is always on the board');

    // Resetting its day keeps it on the board; taking it off keeps what was entered.
    await admin.post(`/api/board/${today}/units/${spare.id}/reset`);
    assert.deepEqual(await names(admin, today), ['P1', 'P9']);
    await admin.patch(`/api/board/${today}/units/${spare.id}`, { note: 'Marathon detail' });
    assert.equal((await admin.del(`/api/board/${today}/units/${spare.id}`)).status, 200);
    assert.deepEqual(await names(admin, today), ['P1']);
    assert.deepEqual(await onScreen(), ['P1']);
    await admin.post(`/api/board/${today}/units`, { unitId: spare.id });
    assert.equal((await admin.get(`/api/board/${today}`)).data.units.find((u) => u.name === 'P9').note, 'Marathon detail');
    assert.equal((await admin.del(`/api/board/${today}/units/${unit.id}`)).status, 409, 'a unit that is always shown cannot be taken off a day');

    // A one-off unit: named on the spot, for one day, not in the Units list.
    const added = await admin.post(`/api/board/${tomorrow}/units`, { name: '  Bike   team ', kind: 'bls', sectionId: section.id });
    assert.equal(added.status, 200);
    board = (await admin.get(`/api/board/${tomorrow}`)).data;
    const bike = board.units.find((u) => u.name === 'Bike team');
    assert.equal(bike.dayOnly, 'one_off');
    assert.equal(bike.kind, 'bls');
    assert.deepEqual(bike.slots, []);
    await admin.post(`/api/board/${tomorrow}/units/${bike.id}/slots`, { start: '09:00', end: '17:00', person: 'Rivera, Alex' });
    assert.deepEqual(await names(admin, today), ['P1', 'P9']);
    assert.ok(!(await admin.get('/api/admin/catalog')).data.units.some((u) => u.name === 'Bike team'), 'not in the Units list');
    assert.equal((await admin.post(`/api/board/${tomorrow}/units`, { name: 'bike team' })).status, 409, 'not twice on one day');
    assert.equal((await admin.post(`/api/board/${tomorrow}/units`, { name: 'p1' })).status, 409);
    assert.match((await admin.post(`/api/board/${tomorrow}/units`, { name: 'P9' })).data.error, /hidden unit/);
    assert.equal((await admin.post(`/api/board/${tomorrow}/units`, { name: '   ' })).status, 400);
    assert.equal((await admin.post(`/api/board/${time.addDays(today, 2)}/units`, { name: 'Bike team' })).status, 200, 'the same name on another day');
    // Resetting a one-off clears its crew and keeps the unit; taking it off deletes it.
    await admin.post(`/api/board/${tomorrow}/units/${bike.id}/reset`);
    assert.deepEqual((await admin.get(`/api/board/${tomorrow}`)).data.units.find((u) => u.id === bike.id).slots, []);
    assert.equal((await admin.del(`/api/board/${tomorrow}/units/${bike.id}`)).status, 200);
    assert.deepEqual(await names(admin, tomorrow), ['P1']);
    assert.equal((await admin.get('/api/admin/audit')).data.filter((r) => /^board\.unit_(show|add|hide)$/.test(r.action)).length, 6);

    // QR editors can do this only when the setting is on; a one-off shows on a screen limited to chosen units.
    const limited = (await admin.post('/api/admin/screens', { name: 'Bay TV', unitIds: [unit.id] })).data;
    const phone = (await app.scan(limited.id)).client;
    await phone.post('/api/session/name', { name: 'Okafor, Sam' });
    assert.equal((await phone.post(`/api/board/${today}/units`, { name: 'Detail 1' })).status, 403);
    await admin.patch('/api/admin/settings', { qr_add_units: '1' });
    assert.ok((await phone.get('/api/session')).data.permissions.includes('board.add_units'));
    assert.equal((await phone.post(`/api/board/${today}/units`, { unitId: spare.id })).status, 403, 'P9 is not one of this screen\'s units');
    const detail = await phone.post(`/api/board/${today}/units`, { name: 'Detail 1' });
    assert.equal(detail.status, 200);
    assert.deepEqual(await names(phone, today), ['P1', 'Detail 1']);
    assert.equal((await phone.post(`/api/board/${today}/units/${detail.data.id}/slots`, { start: '10:00', end: '14:00', person: 'Okafor, Sam' })).status, 200);
    const limitedToken = limited.url.split('/s/')[1];
    assert.deepEqual((await admin.get(`/api/screen/${limitedToken}/board`)).data.board.units.map((u) => u.name), ['P1', 'Detail 1']);
    assert.equal((await phone.del(`/api/board/${today}/units/${detail.data.id}`)).status, 200);
});

test('logos: one for the whole agency, with per-screen overrides', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { screen, screenToken } = await app.seed(admin);
    const other = (await admin.post('/api/admin/screens', { name: 'Wells St TV' })).data;
    const logoOn = async (token) => (await app.client().get(`/api/screen/${token}/board`)).data.screen.logoUrl;
    const upload = (name, body, type) => admin.call('POST', `/api/admin/logos?name=${encodeURIComponent(name)}`, body, { 'content-type': type });

    assert.equal(await logoOn(screenToken), null, 'no logo to begin with');
    assert.equal((await upload('Bad', Buffer.from('hello'), 'image/png')).status, 415, 'the file must really be an image');
    assert.equal((await upload('Bad', PNG, 'application/pdf')).status, 415);
    assert.equal((await upload('Big', Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]), 'image/png')).status, 413);
    const agency = (await upload('Agency patch', PNG, 'image/png')).data;
    const station = (await upload('Wells St', SVG, 'image/svg+xml')).data;

    await admin.patch('/api/admin/settings', { logo_id: String(agency.id) });
    assert.equal(await logoOn(screenToken), agency.url, 'every screen gets the agency logo');
    assert.equal(await logoOn(other.url.split('/s/')[1]), agency.url);

    await admin.patch(`/api/admin/screens/${other.id}`, { logoMode: 'custom', logoId: station.id });
    await admin.patch(`/api/admin/screens/${screen.id}`, { logoMode: 'none' });
    assert.equal(await logoOn(other.url.split('/s/')[1]), station.url, 'one screen overrides it');
    assert.equal(await logoOn(screenToken), null, 'another shows none');
    assert.equal((await admin.patch(`/api/admin/screens/${screen.id}`, { logoMode: 'custom' })).status, 400, 'custom needs a logo');

    const file = await app.client().get(station.url);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'image/svg+xml');
    assert.match(file.headers.get('content-security-policy'), /sandbox/, 'an SVG cannot run script');
    assert.ok(file.bytes.equals(SVG));

    // Deleting the agency logo clears the setting; screens fall back to no logo.
    await admin.patch(`/api/admin/screens/${screen.id}`, { logoMode: 'default' });
    await admin.del(`/api/admin/logos/${agency.id}`);
    assert.equal(await logoOn(screenToken), null);
    assert.equal((await admin.get('/api/admin/settings')).data.logo_id, '');
    assert.equal((await admin.patch('/api/admin/settings', { logo_id: '9999' })).status, 400);
});

test('screens can be forced light or dark, and get their station\'s notes', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { screen, screenToken } = await app.seed(admin);
    const main = (await admin.post('/api/admin/locations', { name: 'Main St' })).data;
    const wells = (await admin.post('/api/admin/locations', { name: 'Wells St' })).data;
    await admin.post('/api/admin/announcements', { body: 'Agency-wide note' });
    await admin.post('/api/admin/announcements', { body: 'Main St only', locationId: main.id });
    await admin.post('/api/admin/announcements', { body: 'Wells St only', locationId: wells.id });
    const view = async () => (await app.client().get(`/api/screen/${screenToken}/board`)).data;

    assert.deepEqual((await view()).board.announcements.map((a) => a.body), ['Agency-wide note']);
    await admin.patch(`/api/admin/screens/${screen.id}`, { locationId: main.id, theme: 'dark' });
    let v = await view();
    assert.equal(v.screen.theme, 'dark');
    assert.deepEqual(v.board.announcements.map((a) => a.body), ['Agency-wide note', 'Main St only']);
    await admin.patch(`/api/admin/screens/${screen.id}`, { locationId: wells.id, theme: 'light' });
    v = await view();
    assert.equal(v.screen.theme, 'light');
    assert.deepEqual(v.board.announcements.map((a) => a.body), ['Agency-wide note', 'Wells St only']);
    assert.equal((await admin.patch(`/api/admin/screens/${screen.id}`, { theme: 'sepia' })).status, 400);
});

test('QR editors can add notes when the option is on, and remove only notes added that way', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { screen, screenToken } = await app.seed(admin);
    const main = (await admin.post('/api/admin/locations', { name: 'Main St' })).data;
    const wells = (await admin.post('/api/admin/locations', { name: 'Wells St' })).data;
    await admin.patch(`/api/admin/screens/${screen.id}`, { locationId: main.id });
    const adminNote = (await admin.post('/api/admin/announcements', { body: 'Agency-wide note' })).data;
    await admin.post('/api/admin/announcements', { body: 'Wells St only', locationId: wells.id });
    const onScreen = async () => (await app.client().get(`/api/screen/${screenToken}/board`)).data.board.announcements.map((a) => `${a.scope}: ${a.body}`);
    const today = time.formatDate(new Date());

    const phone = (await app.scan(screen.id)).client;
    assert.equal((await phone.get('/api/session')).data.qrNotes, false);
    assert.equal((await phone.get('/api/notes')).status, 403, 'off until an admin turns it on');
    await admin.patch('/api/admin/settings', { qr_add_notes: '1' });
    assert.equal((await phone.get('/api/session')).data.qrNotes, true);
    assert.equal((await admin.get('/api/session')).data.qrNotes, false, 'the option is for QR editors');
    assert.equal((await admin.get('/api/notes')).status, 403);

    // They see what the scanned screen shows: agency-wide notes and its own station's.
    let seen = (await phone.get('/api/notes')).data;
    assert.deepEqual(seen.station, { id: main.id, name: 'Main St' });
    assert.deepEqual(seen.notes.map((n) => [n.body, n.scope, n.removable]), [['Agency-wide note', 'agency', false]]);

    assert.equal((await phone.post('/api/notes', { body: 'Oxygen delivery at 14:00' })).status, 428, 'a name is needed first');
    await phone.post('/api/session/name', { name: 'Okafor, Sam' });
    assert.equal((await phone.post('/api/notes', { body: '   ' })).status, 400);
    assert.equal((await phone.post('/api/notes', { body: 'x', lastDay: time.addDays(today, 40) })).status, 400, 'at most a month');
    assert.equal((await phone.post('/api/notes', { body: 'x', lastDay: time.addDays(today, -1) })).status, 400);
    assert.equal((await phone.post('/api/notes', { body: '  Oxygen   delivery at 14:00 ' })).status, 200);
    assert.equal((await phone.post('/api/notes', { body: 'Road race Sunday', scope: 'agency', lastDay: time.addDays(today, 6) })).status, 200);
    assert.deepEqual(await onScreen(), ['agency: Agency-wide note', 'agency: Road race Sunday', 'station: Oxygen delivery at 14:00']);

    // The admin Notes page shows who added them, and the audit log has the editor's name.
    const stored = (await admin.get('/api/admin/announcements')).data;
    const oxygen = stored.find((a) => a.body === 'Oxygen delivery at 14:00');
    assert.deepEqual([oxygen.qr_author, oxygen.location_id, oxygen.end_date], ['Okafor, Sam', main.id, today]);
    assert.equal(stored.find((a) => a.body === 'Road race Sunday').location_id, null);
    assert.ok((await admin.get('/api/admin/audit')).data.some((r) => r.action === 'announcement.create' && r.actor_name.startsWith('Okafor, Sam (QR')));

    // Another phone can remove a note added from a phone, but not the admin's.
    const other = (await app.scan(screen.id)).client;
    await other.post('/api/session/name', { name: 'Chen, Morgan' });
    seen = (await other.get('/api/notes')).data;
    assert.deepEqual(seen.notes.map((n) => [n.body, n.removable, n.author]), [
        ['Agency-wide note', false, null], ['Road race Sunday', true, 'Okafor, Sam'], ['Oxygen delivery at 14:00', true, 'Okafor, Sam']]);
    assert.equal((await other.del(`/api/notes/${adminNote.id}`)).status, 403);
    assert.equal((await other.del(`/api/notes/${oxygen.id}`)).status, 200);
    assert.equal((await other.del(`/api/notes/${oxygen.id}`)).status, 404);
    assert.deepEqual(await onScreen(), ['agency: Agency-wide note', 'agency: Road race Sunday']);

    // A screen with no station can only add agency-wide notes; there is a cap on phone notes.
    await admin.patch(`/api/admin/screens/${screen.id}`, { locationId: null });
    await other.post('/api/notes', { body: 'No station here', scope: 'station' });
    assert.equal((await admin.get('/api/admin/announcements')).data.find((a) => a.body === 'No station here').location_id, null);
    for (let i = 0; i < 6; i++) assert.equal((await other.post('/api/notes', { body: `Filler ${i}` })).status, 200);
    assert.equal((await other.post('/api/notes', { body: 'One too many' })).status, 409);

    await admin.patch('/api/admin/settings', { qr_add_notes: '0' });
    assert.equal((await other.post('/api/notes', { body: 'Too late' })).status, 403);
});

test('a unit can be filled from an external schedule (medical director)', async (t) => {
    // A stand-in for the schedule service.
    const calls = [];
    let answer = null;
    const fetchImpl = async (url, opts) => {
        calls.push({ url: String(url), key: opts.headers['x-api-key'] });
        if (opts.headers['x-api-key'] !== 'sekrit-key') return new Response('{"error":"Unauthorized"}', { status: 401 });
        if (!answer) return new Response('{"error":"No shift currently active"}', { status: 404 });
        return Response.json(answer);
    };
    const app = await start({}, { fetchImpl });
    t.after(app.stop);
    const admin = await app.admin();
    const { screenToken } = await app.seed(admin);
    const now = Date.now();
    answer = {
        groups: [{
            groupName: 'Medical Director', priority: 1,
            startTime: new Date(now - 3600000).toISOString(), endTime: new Date(now + 3600000).toISOString(),
            recipients: [{ firstName: 'Noor', lastName: 'Ibrahim', number: '+15085550101' }],
        }],
        lastUpdated: new Date(now).toISOString(), timezone: 'America/New_York', hash: 'h1',
    };

    assert.equal((await admin.post('/api/admin/units', { name: 'Bad', feedUrl: 'ftp://example.test/x' })).status, 400);
    const md = (await admin.post('/api/admin/units', {
        name: 'Medical Director', kind: 'command', feedUrl: 'https://schedule.example.test/api/shifts/current', feedApiKey: 'sekrit-key',
    })).data;
    assert.deepEqual(calls.at(-1), { url: 'https://schedule.example.test/api/shifts/current', key: 'sekrit-key' });

    const onScreen = async () => {
        const res = await app.client().get(`/api/screen/${screenToken}/board`);
        return { text: res.bytes.toString('utf8'), unit: res.data.board.units.find((u) => u.id === md.id), data: res.data };
    };
    let s = await onScreen();
    assert.deepEqual(s.unit.slots.map((x) => x.person), ['Ibrahim, Noor']);
    assert.equal(s.unit.feed, true);
    assert.ok(!s.text.includes('5085550101') && !s.text.includes('sekrit-key'), 'no phone number or key reaches a screen');

    const catalog = await admin.get('/api/admin/catalog');
    const row = catalog.data.units.find((u) => u.id === md.id);
    assert.equal(row.feed_key_set, true);
    assert.ok(!catalog.bytes.toString('utf8').includes('sekrit-key'), 'the key is write-only');
    assert.equal(catalog.data.feeds[md.id].ok, true);

    // It cannot be edited by hand.
    const today = app.ctx.today();
    assert.equal((await admin.post(`/api/board/${today}/units/${md.id}/slots`, { start: '06:00', end: '18:00', person: 'X' })).status, 409);

    // A failed poll keeps the last answer; "nobody on" clears it; a wrong key is reported.
    answer = { nonsense: true };
    const changedBefore = (await onScreen()).data.changedAt;
    assert.deepEqual((await onScreen()).data.status.external, []);
    assert.equal((await admin.post('/api/admin/feeds/refresh')).data[md.id].ok, false);
    assert.deepEqual((await onScreen()).unit.slots.map((x) => x.person), ['Ibrahim, Noor']);
    assert.deepEqual((await onScreen()).data.status.external, ['schedule'], 'the screen is told the schedule could not be fetched');
    answer = null;
    assert.equal((await admin.post('/api/admin/feeds/refresh')).data[md.id].ok, true);
    assert.deepEqual((await onScreen()).unit.slots, []);
    assert.deepEqual((await onScreen()).data.status.external, []);
    assert.equal((await onScreen()).data.changedAt, changedBefore, 'a schedule feed changing does not count as the board being updated');
    await admin.patch(`/api/admin/units/${md.id}`, { feedApiKey: 'wrong' });
    assert.match((await admin.get('/api/admin/catalog')).data.feeds[md.id].error, /refused the API key/);

    // Editing other fields keeps the key; clearing the URL turns the feed off and forgets it.
    await admin.patch(`/api/admin/units/${md.id}`, { feedApiKey: 'sekrit-key' });
    await admin.patch(`/api/admin/units/${md.id}`, { name: 'Med Director' });
    assert.equal(calls.at(-1).key, 'sekrit-key');
    await admin.patch(`/api/admin/units/${md.id}`, { feedUrl: '' });
    assert.equal((await app.ctx.db.get('SELECT feed_api_key FROM units WHERE id = ?', md.id)).feed_api_key, null);
    s = await onScreen();
    assert.equal(s.unit.feed, false);
});

test('a screen knows when its board was last changed, and what is the server\'s own answer', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { unit, screen, screenToken } = await app.seed(admin);
    const other = (await admin.post('/api/admin/units', { name: 'P2', kind: 'als' })).data;
    const mine = (await admin.post('/api/admin/screens', { name: 'Bay TV', unitIds: [unit.id] })).data;
    const mineToken = mine.url.split('/s/')[1];
    const today = app.ctx.today();
    const changedAt = async (token = mineToken) => (await app.client().get(`/api/screen/${token}/board`)).data.changedAt;
    const tick = () => new Promise((r) => setTimeout(r, 5));

    // Setting things up counted as changes.
    const start0 = await changedAt();
    assert.ok(start0 > Date.now() - 60000 && start0 <= Date.now());

    // An edit to a unit this screen shows moves the time; one to a unit it does not show
    // leaves it alone; so does an edit to a day that is not on the screen.
    await tick();
    const slots = (await admin.get(`/api/board/${today}`)).data.units.find((u) => u.id === unit.id).slots;
    await admin.patch(`/api/board/${today}/units/${unit.id}/slots/${slots[0].key}`, { person: 'Chen, Morgan' });
    const afterEdit = await changedAt();
    assert.ok(afterEdit > start0);
    await tick();
    await admin.post(`/api/board/${today}/units/${other.id}/slots`, { start: '06:00', end: '18:00', person: 'Rivera, Alex' });
    const far = time.addDays(today, 5);
    const farSlots = (await admin.get(`/api/board/${far}`)).data.units.find((u) => u.id === unit.id).slots;
    await admin.patch(`/api/board/${far}/units/${unit.id}/slots/${farSlots[0].key}`, { person: 'Hughes, Drew' });
    assert.equal(await changedAt(), afterEdit);
    assert.ok(await changedAt(screenToken) > afterEdit, 'the screen that shows every unit did change');

    // Notes: every screen for an agency-wide one, only that station's screens otherwise.
    const loc = (await admin.post('/api/admin/locations', { name: 'North Station' })).data;
    const afterSetup = await changedAt();
    await tick();
    const note = (await admin.post('/api/admin/announcements', { body: 'For North only', locationId: loc.id })).data;
    assert.equal(await changedAt(), afterSetup, 'a note for another station');
    await admin.patch(`/api/admin/screens/${mine.id}`, { locationId: loc.id });
    const moved = await changedAt();
    assert.ok(moved > afterSetup, 'changing the screen itself counts');
    await tick();
    await admin.del(`/api/admin/announcements/${note.id}`);
    assert.ok(await changedAt() > moved, 'removing its station\'s note counts');

    // The screen page's own files, for showing the board with the server away.
    const sw = await app.client().get('/screen-sw.js');
    assert.equal(sw.status, 200);
    assert.equal(sw.headers.get('service-worker-allowed'), '/s/');
    const page = await app.client().get(`/s/${mineToken}`);
    assert.equal(page.headers.get('x-headsup'), '1');
    assert.match(page.headers.get('content-security-policy'), /connect-src 'self' https:\/\/www\.gstatic\.com;/);
    assert.doesNotMatch((await app.client().get('/login')).headers.get('content-security-policy'), /gstatic/, 'only screens may ask the outside address');
    assert.equal((await app.client().get(`/api/screen/${mineToken}/board`)).data.internetCheckUrl, 'https://www.gstatic.com/generate_204');

    // Only the server's own "gone" clears a screen.
    const gone = await app.client().get('/api/screen/not-a-token/board');
    assert.equal(gone.status, 404);
    assert.equal(gone.data.revoked, true);
    assert.equal(gone.headers.get('x-headsup'), '1');
    assert.equal(screen.id > 0, true);
});

test('drivers: local and public addresses are kept, and a test pattern can be sent', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { screenToken } = await app.seed(admin);
    const id = '123e4567-e89b-42d3-a456-426614174111';
    const beat = (telemetry, version = '1.4.0') => app.client().call('POST', '/api/driver/heartbeat',
        { driverId: id, version, suggestedName: 'Bay TV', telemetry: { hostname: 'pi-bay', ...telemetry } },
        { authorization: `Bearer ${screenToken}` });
    const ips = (address) => [{ iface: 'lo', address: 'fe80::1', family: 'ipv6' }, { iface: 'wlan0', address, family: 'ipv4' }];
    const one = async () => (await admin.get(`/api/admin/drivers/${id}`)).data;

    await t.test('the address on its own network and the one the server sees', async () => {
        assert.equal((await beat({ ips: ips('10.0.0.5') })).status, 200);
        const d = (await one()).driver;
        assert.deepEqual(d.localIps, [{ address: '10.0.0.5', iface: 'wlan0', family: 'ipv4' }, { address: 'fe80::1', iface: 'lo', family: 'ipv6' }]);
        assert.equal(d.publicIp, '127.0.0.1', 'without the ::ffff: an IPv4 caller gets on an IPv6 socket');
        assert.equal(d.publicIpIsPrivate, true);
    });

    await t.test('a change of address goes into the driver\'s history', async () => {
        await beat({ ips: ips('10.0.0.5') });
        assert.equal((await one()).events.some((e) => e.type === 'address_changed'), false, 'not when nothing changed');
        await beat({ ips: ips('192.168.1.40') });
        const change = (await one()).events.find((e) => e.type === 'address_changed');
        assert.deepEqual(change.details, { local: { from: '10.0.0.5', to: '192.168.1.40' } });
    });

    await t.test('an offline driver still has its last addresses', async () => {
        await app.ctx.db.run('UPDATE drivers SET last_seen_at = unixepoch() - 3600 WHERE id = ?', id);
        await app.ctx.drivers.sweepOffline(95);
        const d = (await one()).driver;
        assert.equal(d.online, false);
        assert.equal(d.localIps[0].address, '192.168.1.40');
        assert.equal(d.publicIp, '127.0.0.1');
    });

    await t.test('a test pattern needs a driver that knows them, and goes out with the next check-in', async () => {
        const send = (body) => admin.post(`/api/admin/drivers/${id}/commands`, { type: 'pattern', ...body });
        await beat({ ips: ips('192.168.1.40') }, '1.3.0');
        const old = await send({ pattern: 'bars' });
        assert.equal(old.status, 409);
        assert.match(old.data.error, /too old/);

        await beat({ ips: ips('192.168.1.40'), capabilities: { pattern: true } });
        assert.equal((await one()).driver.canPattern, true);
        assert.equal((await send({ pattern: 'plasma' })).status, 400);
        assert.equal((await send({ pattern: 'bars', seconds: 60 })).status, 200);
        // A second request before the Pi checks in replaces the first; times are kept in bounds.
        const second = (await send({ pattern: 'alignment', seconds: 999999 })).data.id;
        const got = (await beat({ ips: ips('192.168.1.40'), capabilities: { pattern: true } })).data.commands;
        assert.deepEqual(got, [{ id: second, type: 'pattern', pattern: 'alignment', seconds: 1800 }]);

        // What the Pi says it is showing reaches the Drivers page, until its time is up.
        const until = Math.round(Date.now() / 1000) + 600;
        await beat({ capabilities: { pattern: true }, kiosk: { running: true, pattern: { id: String(second), pattern: 'alignment', until } } });
        assert.deepEqual((await one()).driver.pattern, { pattern: 'alignment', until });
        await beat({ capabilities: { pattern: true }, kiosk: { running: true, pattern: { pattern: 'alignment', until: 5 } } });
        assert.equal((await one()).driver.pattern, null);

        const off = (await send({ pattern: 'off' })).data.id;
        assert.deepEqual((await beat({ capabilities: { pattern: true } })).data.commands, [{ id: off, type: 'pattern', pattern: 'off' }]);
        assert.ok((await admin.get('/api/admin/audit')).data.some((a) => a.action === 'driver.command' && a.details && a.details.pattern === 'bars'));
    });

    await t.test('the pattern page is public and describes common displays correctly', async () => {
        const page = await app.client().get('/test-pattern?p=bars');
        assert.equal(page.status, 200);
        assert.match(page.bytes.toString('utf8'), /test-pattern\.mjs/);
        const { describe, bands, PATTERNS } = await import('../public/js/test-pattern.mjs');
        assert.deepEqual(Object.keys(PATTERNS), app.ctx.drivers.PATTERNS);
        const said = (w, h) => { const d = describe(w, h); return [d.name, d.shape, d.portrait]; };
        assert.deepEqual(said(1920, 1080), ['Full HD 1080p', '16:9', false]);
        assert.deepEqual(said(3840, 2160), ['4K UHD', '16:9', false]);
        assert.deepEqual(said(1280, 720), ['HD 720p', '16:9', false]);
        assert.deepEqual(said(1366, 768), ['HD-ready TV', '16:9', false]);
        assert.deepEqual(said(1360, 768), ['HD-ready TV', 'about 16:9', false]);
        assert.deepEqual(said(1024, 768), ['XGA', '4:3', false]);
        assert.deepEqual(said(1280, 1024), ['SXGA', '5:4', false]);
        assert.deepEqual(said(1920, 1200), ['WUXGA', '16:10', false]);
        assert.deepEqual(said(3440, 1440), ['Ultrawide QHD', '21:9', false]);
        assert.deepEqual(said(1080, 1920), [null, '9:16', true]);
        // Bars always cover the whole width in whole pixels, with no gaps, at any size.
        for (const [w, n] of [[1366, 7], [1920, 8], [3840, 11], [1024, 7], [1279, 11]]) {
            const b = bands(w, n);
            assert.equal(b[0][0], 0);
            assert.equal(b.at(-1)[1], w);
            b.forEach(([x0, x1], i) => { assert.ok(Number.isInteger(x0) && x1 > x0); if (i) assert.equal(x0, b[i - 1][1]); });
        }
    });
});
