'use strict';

// The driver's self-update, end to end: the real Python agent and the real root helper
// (headsup-update.sh) run against the app. Two things stand in for the Pi: a "sudo" that
// simply runs the command, and this test restarting the agent the way systemd would.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { start } = require('./helpers');

const DRIVER_DIR = path.join(__dirname, '..', 'driver');
const NEW = fs.readFileSync(path.join(DRIVER_DIR, 'headsup_driver.py'));
const NEW_VERSION = /^VERSION = "(.+)"$/m.exec(NEW.toString())[1];
const OLD_VERSION = '1.0.0-test';
const OLD = Buffer.from(NEW.toString().replace(/^VERSION = ".+"$/m, `VERSION = "${OLD_VERSION}"`));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const DRIVER_ID = '123e4567-e89b-42d3-a456-426614174000';

const python = spawnSync('python3', ['--version']).status === 0 && process.platform !== 'win32';
const skip = python ? false : 'needs python3';

// A pretend Pi: an install directory holding an old driver and the helper, a home
// directory with a known driver ID, and a sudo that asks no questions.
function pi(t, serverBase, token, extraEnv = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headsup-pi-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, 'opt');
    const bin = path.join(root, 'bin');
    const state = path.join(root, 'home', '.local', 'state', 'headsup-driver');
    for (const d of [dir, bin, state]) fs.mkdirSync(d, { recursive: true });
    const driver = path.join(dir, 'headsup_driver.py');
    const helper = path.join(dir, 'headsup-update');
    fs.writeFileSync(driver, OLD, { mode: 0o755 });
    fs.copyFileSync(path.join(DRIVER_DIR, 'headsup-update.sh'), helper);
    fs.chmodSync(helper, 0o755);
    fs.writeFileSync(path.join(state, 'driver-id'), `${DRIVER_ID}\n`);
    fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = -n ] && shift\n[ "$1" = -l ] && exit 0\nexec "$@"\n', { mode: 0o755 });
    const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: path.join(root, 'home'),
        HEADSUP_CONFIG: path.join(root, 'no-such.conf'),
        HEADSUP_SCREEN_URL: `${serverBase}/s/${token}`,
        ...extraEnv,
    };
    delete env.XDG_RUNTIME_DIR;

    // Runs the agent until it exits by itself or `until(output)` is true (then stops it).
    function agent(until, timeoutMs = 30000) {
        return new Promise((resolve, reject) => {
            const child = spawn('python3', [driver, 'agent'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
            let output = '';
            let poll = null;
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                reject(new Error(`the agent did not finish in time:\n${output}`));
            }, timeoutMs);
            const done = (code) => {
                clearTimeout(timer);
                clearInterval(poll);
                resolve({ code, output });
            };
            child.stdout.on('data', (d) => { output += d; });
            child.stderr.on('data', (d) => { output += d; });
            child.on('exit', done);
            if (until) {
                poll = setInterval(async () => {
                    if (await until(output)) {
                        clearInterval(poll);
                        child.kill('SIGTERM');
                    }
                }, 100);
            }
        });
    }
    const run = (...args) => spawnSync(helper, args, { env, encoding: 'utf8' });
    return { dir, driver, helper, marker: path.join(dir, '.update-pending'), previous: `${driver}.previous`, env, agent, run };
}

// Registers the pretend Pi with the app and returns helpers to queue and read commands.
async function registered(app) {
    const admin = await app.admin();
    const { screenToken } = await app.seed(admin);
    const beat = (body = {}) => app.client().call('POST', '/api/driver/heartbeat',
        { driverId: DRIVER_ID, version: OLD_VERSION, telemetry: { hostname: 'pi-test', capabilities: { update: true }, driverSha256: sha(OLD) }, ...body },
        { authorization: `Bearer ${screenToken}` });
    assert.equal((await beat()).status, 200);
    const queue = async () => (await admin.post(`/api/admin/drivers/${DRIVER_ID}/commands`, { type: 'update' })).data.id;
    const command = async (id) => (await admin.get(`/api/admin/drivers/${DRIVER_ID}`)).data.commands.find((c) => c.id === id);
    return { admin, screenToken, beat, queue, command };
}

test('the server says which driver to install, and who may ask for it', async (t) => {
    const app = await start();
    t.after(app.stop);
    const { admin, beat } = await registered(app);

    let list = (await admin.get('/api/admin/drivers')).data;
    assert.deepEqual(list.release, { version: NEW_VERSION, sha256: sha(NEW), size: NEW.length });
    assert.equal(list.drivers[0].updateAvailable, true);
    assert.equal(list.drivers[0].canUpdate, true);
    assert.equal(list.drivers[0].lastUpdate, null);

    // Updating has its own permission; managing drivers is not enough.
    const { db, users, sessions } = app.ctx;
    const role = (await admin.post('/api/admin/roles', { name: 'Driver manager', permissions: ['drivers.view', 'drivers.manage'] })).data;
    const user = await users.syncExternalUser('keycloak', { subject: 'kc-7', username: 'lee' }, []);
    await db.run("INSERT INTO user_roles (user_id, role_id, source) VALUES (?, ?, 'manual')", user.id, role.id);
    const { token } = await sessions.create({ kind: 'user', userId: user.id, ttlMs: 60000 });
    const asLee = (method, p, body) => app.client().call(method, p, body, { cookie: `${sessions.COOKIE}=${token}` });
    assert.equal((await asLee('POST', `/api/admin/drivers/${DRIVER_ID}/commands`, { type: 'update' })).status, 403);

    const id = (await admin.post(`/api/admin/drivers/${DRIVER_ID}/commands`, { type: 'update' })).data.id;
    assert.equal((await admin.post(`/api/admin/drivers/${DRIVER_ID}/commands`, { type: 'update' })).status, 409, 'one update at a time');
    assert.deepEqual((await beat()).data.commands, [{ id, type: 'update', version: NEW_VERSION, sha256: sha(NEW), size: NEW.length }]);

    // A driver that reports the server's own checksum has nothing to update.
    await beat({ version: NEW_VERSION, telemetry: { capabilities: { update: true }, driverSha256: sha(NEW) }, commandResults: [{ id, ok: true, message: 'updated' }] });
    list = (await admin.get('/api/admin/drivers')).data;
    assert.equal(list.drivers[0].updateAvailable, false);
    assert.equal(list.drivers[0].lastUpdate.ok, true);

    // And one that cannot update says why.
    await beat({ telemetry: { capabilities: { update: false, updateBlocked: 'remote updates are turned off on this Pi (ALLOW_UPDATE=no)' } } });
    list = (await admin.get('/api/admin/drivers')).data;
    assert.equal(list.drivers[0].canUpdate, false);
    assert.match(list.drivers[0].updateBlocked, /turned off/);
});

test('a Pi updates itself, restarts, and reports the new version', { skip }, async (t) => {
    const app = await start();
    t.after(app.stop);
    const { admin, screenToken, queue, command } = await registered(app);
    const box = pi(t, app.base, screenToken);
    const id = await queue();

    // The old agent downloads, checks and installs the new program, then exits to be restarted.
    const first = await box.agent();
    assert.equal(first.code, 3, first.output);
    assert.equal(sha(fs.readFileSync(box.driver)), sha(NEW), 'the new program is in place');
    assert.equal(sha(fs.readFileSync(box.previous)), sha(OLD), 'the old one is kept');
    assert.ok(fs.existsSync(box.marker), 'and the update is waiting to be confirmed');
    assert.equal((await command(id)).completed_at, null, 'nothing is reported until the new version checks in');

    // "systemd" starts it again: now the new version, which confirms once it reaches the server.
    const second = await box.agent(async () => Boolean((await command(id)).completed_at));
    const done = await command(id);
    assert.equal(done.ok, true, second.output);
    assert.equal(done.message, `updated from ${OLD_VERSION} to ${NEW_VERSION}`);
    assert.ok(!fs.existsSync(box.marker), 'confirmed');

    const d = (await admin.get(`/api/admin/drivers/${DRIVER_ID}`)).data.driver;
    assert.equal(d.version, NEW_VERSION);
    assert.equal(d.updateAvailable, false);
    assert.equal(d.canUpdate, true, 'the real driver reports that it can update itself');

    // Asking again changes nothing.
    await app.ctx.db.run("UPDATE driver_commands SET created_at = created_at - 3600 WHERE type = 'update'");
    const again = await queue();
    const third = await box.agent(async (out) => /already up to date/.test(out));
    assert.match(third.output, /already up to date/);
    assert.ok(again > id && !fs.existsSync(box.marker));
});

test('a new version that never checks in is put back, and the old one says so', { skip }, async (t) => {
    const app = await start();
    t.after(app.stop);
    const { screenToken, queue, command } = await registered(app);
    const box = pi(t, app.base, screenToken);
    const id = await queue();
    assert.equal((await box.agent()).code, 3);
    assert.equal(sha(fs.readFileSync(box.driver)), sha(NEW));

    // Before the deadline the check leaves it alone.
    assert.equal(box.run('check').status, 0);
    assert.equal(sha(fs.readFileSync(box.driver)), sha(NEW));

    // Five minutes later it still has not been confirmed.
    fs.writeFileSync(box.marker, `${Math.floor(Date.now() / 1000) - 301}\n0\n`);
    const check = box.run('check');
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, new RegExp(`driver ${NEW_VERSION.replace(/\./g, '\\.')} was rolled back to ${OLD_VERSION}`));
    assert.equal(sha(fs.readFileSync(box.driver)), sha(OLD), 'the previous program is back');
    assert.ok(!fs.existsSync(box.marker));

    const back = await box.agent(async () => Boolean((await command(id)).completed_at));
    const done = await command(id);
    assert.equal(done.ok, false, back.output);
    assert.match(done.message, /did not reach the server within 5 minutes.*previous version \(1\.0\.0-test\) was put back/);
});

test('a download that does not match the checksum is refused', { skip }, async (t) => {
    // A stand-in server that names one file and serves another.
    const server = http.createServer((req, res) => {
        if (req.url === '/driver/headsup_driver.py') return res.end(NEW);
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({
            ok: true, driver: { id: DRIVER_ID, name: 'Pi', location: null }, intervalSeconds: 30,
            commands: [{ id: 7, type: 'update', version: '9.9.9', sha256: 'a'.repeat(64) }],
        }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const box = pi(t, `http://127.0.0.1:${server.address().port}`, 'token');
    const { output } = await box.agent(async (out) => /Command 7 ->/.test(out));
    assert.match(output, /Command 7 -> FAILED: the downloaded file does not match the checksum/);
    assert.equal(sha(fs.readFileSync(box.driver)), sha(OLD), 'nothing was changed');
    assert.ok(!fs.existsSync(box.marker) && !fs.existsSync(box.previous));
});

test('the root helper refuses bad input and stops a crash loop', { skip }, async (t) => {
    const box = pi(t, 'http://127.0.0.1:1', 'token');
    const apply = (input) => spawnSync(box.helper, ['apply'], { env: box.env, input, encoding: 'utf8' });

    assert.match(apply('').stderr, /no update was given/);
    assert.match(apply('echo "not the driver"\n').stderr, /not the driver program/);
    assert.match(apply('VERSION = "2.0.0"\ndef broken(:\n').stderr, /syntax check/);
    assert.match(apply(Buffer.concat([NEW, Buffer.alloc(2 * 1024 * 1024, 0x23)])).stderr, /too large/);
    assert.equal(sha(fs.readFileSync(box.driver)), sha(OLD), 'none of those touched the driver');
    assert.match(box.run('frobnicate').stderr, /usage/);

    assert.equal(apply(NEW).status, 0);
    assert.match(apply(NEW).stderr, /earlier update is still waiting/);
    assert.match(box.run('status').stdout, /waiting to be confirmed/);

    // The agent service runs "check --starting" before every start: four starts are allowed.
    for (let i = 0; i < 4; i += 1) assert.equal(box.run('check', '--starting').status, 0);
    assert.equal(sha(fs.readFileSync(box.driver)), sha(NEW));
    assert.match(box.run('check', '--starting').stdout, /rolled back.*started 4 times without reaching the server/);
    assert.equal(sha(fs.readFileSync(box.driver)), sha(OLD));

    // Confirming keeps the new version for good.
    assert.equal(apply(NEW).status, 0);
    assert.match(box.run('confirm').stdout, /update confirmed/);
    assert.equal(box.run('check').status, 0);
    assert.equal(sha(fs.readFileSync(box.driver)), sha(NEW));
    assert.match(box.run('confirm').stdout, /nothing to confirm/);
});

test('a Pi refuses to update over plain HTTP or when updates are turned off', { skip }, () => {
    const ask = (env) => spawnSync('python3', ['-c', [
        'import sys', `sys.path.insert(0, ${JSON.stringify(DRIVER_DIR)})`, 'import headsup_driver as d',
        'print(d.update_blocker(d.Config("/no/such/file")))',
    ].join('\n')], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...env }, encoding: 'utf8' }).stdout.trim();
    assert.match(ask({ HEADSUP_SCREEN_URL: 'http://board.example.org/s/abc' }), /not HTTPS/);
    assert.match(ask({ HEADSUP_SCREEN_URL: 'https://board.example.org/s/abc', HEADSUP_ALLOW_UPDATE: 'no' }), /turned off/);
    assert.match(ask({ HEADSUP_SCREEN_URL: 'https://board.example.org/s/abc' }), /helper is not installed/);
});

test('the driver reads a display\'s make, model and size, and reports its own uptime', { skip }, () => {
    // A made-up display: maker code SAM, 121 x 68 cm, 3840x2160, named "QN55 TEST".
    const out = spawnSync('python3', ['-c', [
        'import sys, json, time', `sys.path.insert(0, ${JSON.stringify(DRIVER_DIR)})`, 'import headsup_driver as d',
        'e = bytearray(128)',
        'e[0:8] = d.EDID_HEADER',
        'w = 0',
        'for ch in "SAM": w = (w << 5) | (ord(ch) - 64)',
        'e[8], e[9], e[10], e[11], e[17], e[21], e[22] = w >> 8, w & 255, 0x34, 0x12, 33, 121, 68',
        't = bytearray(18)',
        't[0], t[1], t[2], t[4], t[5], t[7] = 1, 1, 3840 & 255, (3840 >> 8) << 4, 2160 & 255, (2160 >> 8) << 4',
        'e[54:72] = t',
        'n = bytearray(18)',
        'n[3] = 0xFC',
        'n[5:18] = b"QN55 TEST\\n   "',
        'e[72:90] = n',
        'full = d.parse_edid(bytes(e))',
        'e[21] = e[22] = 0',
        'nosize = d.parse_edid(bytes(e))',
        'd.AGENT_STARTED = (time.monotonic() - 90, "2026-12-21T12:00:00Z")',
        'print(json.dumps({"full": full, "nosize": nosize, "junk": d.parse_edid(b"not a display"), "driver": d.collect_telemetry().get("driver")}))',
    ].join('\n')], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    const got = JSON.parse(out.stdout);
    assert.deepEqual(got.full, {
        makerId: 'SAM', maker: 'Samsung', model: 'QN55 TEST', productCode: '1234', serial: null, year: 2023,
        widthCm: 121, heightCm: 68, diagonalIn: 55, native: '3840x2160',
    });
    assert.equal(got.nosize.diagonalIn, null, 'a display that gives no size is reported without one');
    assert.equal(got.nosize.model, 'QN55 TEST');
    assert.equal(got.junk, null);
    assert.ok(got.driver.uptimeSec >= 90 && got.driver.uptimeSec < 100);
    assert.equal(got.driver.startedAt, '2026-12-21T12:00:00Z');
});

test('a Pi puts a test pattern on its display and goes back to the board', { skip }, async (t) => {
    const app = await start();
    t.after(app.stop);
    const { screenToken } = await app.seed(await app.admin());
    const screenUrl = `${app.base}/s/${screenToken}`;

    // A pretend Pi whose "browser" writes down the address it was opened with and waits.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headsup-kiosk-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const launches = path.join(root, 'launches');
    const browser = path.join(root, 'browser');
    fs.mkdirSync(path.join(root, 'run'));
    fs.writeFileSync(browser, '#!/bin/sh\nfor last; do :; done\necho "$last" >> "$LAUNCHES"\nexec sleep 300\n', { mode: 0o755 });
    const env = {
        ...process.env, HOME: path.join(root, 'home'), XDG_RUNTIME_DIR: path.join(root, 'run'), DISPLAY: ':987', LAUNCHES: launches,
        PYTHONDONTWRITEBYTECODE: '1', HEADSUP_CONFIG: path.join(root, 'no-such.conf'), HEADSUP_SCREEN_URL: screenUrl,
        HEADSUP_BROWSER: browser, HEADSUP_DRIVER_NAME: 'Bay TV',
    };
    delete env.WAYLAND_DISPLAY;
    delete env.XDG_SESSION_TYPE;
    // The board's address carries the driver's id after the '#', so the page can tell the
    // server that it is this Pi's own browser.
    const driverId = spawnSync('python3', ['-c', `import sys\nsys.path.insert(0, ${JSON.stringify(DRIVER_DIR)})\nimport headsup_driver as d\nprint(d.get_driver_id())`],
        { env, encoding: 'utf8' }).stdout.trim();
    assert.match(driverId, /^[0-9a-f-]{36}$/);
    const boardUrl = `${screenUrl}#driver=${driverId}`;
    const kiosk = spawn('python3', [path.join(DRIVER_DIR, 'headsup_driver.py'), 'kiosk'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    kiosk.stdout.on('data', (d) => { log += d; });
    kiosk.stderr.on('data', (d) => { log += d; });
    t.after(() => kiosk.kill('SIGTERM'));

    const opened = () => (fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n') : []);
    const waitFor = async (n, ms = 20000) => {
        const end = Date.now() + ms;
        while (opened().length < n) {
            if (Date.now() > end) throw new Error(`the browser was opened ${opened().length} times, expected ${n}:\n${log}`);
            await new Promise((r) => setTimeout(r, 100));
        }
        return opened()[n - 1];
    };
    // Not spawnSync: the server in this process has to keep answering the kiosk meanwhile.
    const py = (code) => new Promise((resolve, reject) => {
        const child = spawn('python3', ['-c', ['import sys, json, time, os', `sys.path.insert(0, ${JSON.stringify(DRIVER_DIR)})`, 'import headsup_driver as d', code].join('\n')], { env });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('exit', (status) => (status === 0 ? resolve(JSON.parse(out.trim().split('\n').pop())) : reject(new Error(err))));
    });

    assert.equal(await waitFor(1), boardUrl, 'it starts on the board');
    assert.equal((await py('print(json.dumps(d.t_capabilities()))')).pattern, true);

    // Asked for a pattern: the browser comes back on the server's pattern page.
    assert.deepEqual(await py('print(json.dumps(d.set_kiosk_pattern("bars", 60, 41)))'), [true, 'showing the bars pattern for 1 min']);
    const shown = new URL(await waitFor(2));
    assert.equal(shown.origin + shown.pathname, `${app.base}/test-pattern`);
    assert.equal(shown.searchParams.get('p'), 'bars');
    assert.equal(shown.searchParams.get('name'), 'Bay TV');
    const until = Number(shown.searchParams.get('until'));
    assert.ok(until > Date.now() / 1000 + 50 && until < Date.now() / 1000 + 70);
    assert.equal(shown.hash, `#back=${encodeURIComponent(screenUrl)}`, 'the way back is not sent to the server');
    assert.equal((await fetch(shown)).status, 200);
    const told = await py('print(json.dumps(d.t_kiosk()))');
    assert.deepEqual(told.pattern, { id: '41', pattern: 'bars', until });
    assert.equal(told.running, true);

    // Asked to stop: back to the board. Asking again changes nothing.
    assert.deepEqual(await py('print(json.dumps(d.set_kiosk_pattern("off", None, 42)))'), [true, 'back to the board']);
    assert.equal(await waitFor(3), boardUrl);
    assert.equal((await py('print(json.dumps(d.t_kiosk()))')).pattern, null);
    assert.deepEqual(await py('print(json.dumps(d.set_kiosk_pattern("off", None, 43)))'), [true, 'no test pattern was showing']);
    assert.deepEqual(await py('print(json.dumps(d.set_kiosk_pattern("plasma", 60, 44)))'), [false, 'unknown test pattern: plasma (update the driver)']);

    // Left alone, a pattern ends by itself when its time is up.
    await py([
        'st, path = d.find_kiosk_state()',
        'd.atomic_write_json(os.path.join(os.path.dirname(path), d.KIOSK_PATTERN_NAME), {"id": "45", "pattern": "colors", "until": time.time() + 3})',
        'print(json.dumps(d.request_kiosk_reload("test")))',
    ].join('\n'));
    assert.match(await waitFor(4), /\/test-pattern\?p=colors&/);
    assert.equal(await waitFor(5), boardUrl, 'back on the board by itself');
    assert.equal(opened().length, 5);
});
