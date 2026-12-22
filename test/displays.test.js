'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
// The client that socket.io ships for browsers (the one screens load); with Node's own
// WebSocket it works here too. It is not among the package's exports, so it is loaded by
// its place on disk.
const { io } = require(path.join(path.dirname(require.resolve('socket.io/package.json')), 'client-dist/socket.io.js'));
const displayService = require('../src/services/displays');
const { start } = require('./helpers');

const { cleanId, cleanInfo, describeAgent } = displayService;

// Waits until fn() gives something (it is asked every 25 ms).
async function until(fn, what = 'the expected state', ms = 5000) {
    const end = Date.now() + ms;
    for (;;) {
        const got = await fn();
        if (got) return got;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 25));
    }
}

test('what a browser reports is tidied before it is kept', () => {
    assert.equal(cleanId('a1b2c3d4e5f6a7b8'), 'a1b2c3d4e5f6a7b8');
    for (const no of ['short', 'has spaces in it', 'x'.repeat(41), '../../etc/passwd', 12345678, null]) assert.equal(cleanId(no), null);

    assert.deepEqual(cleanInfo({
        pixels: { width: 3840, height: 2160, depth: 'no such thing' },
        pixelRatio: 1.50049,
        fullscreen: true,
        timeZone: 'America/New_York',
        gpu: 'x'.repeat(500),
        cores: 'four',
        connection: { effectiveType: '4g', rttMs: 50, secret: 'x' },
        battery: 'full',
        cookies: 'never asked for',
        screen: { width: Infinity },
    }), {
        pixels: { width: 3840, height: 2160 },
        pixelRatio: 1.5,
        fullscreen: true,
        timeZone: 'America/New_York',
        gpu: 'x'.repeat(200),
        connection: { effectiveType: '4g', rttMs: 50 },
    });
    assert.deepEqual(cleanInfo('nonsense'), {});
    assert.deepEqual(cleanInfo(null), {});
});

test('a browser and its system are named from the User-Agent', () => {
    const named = (ua) => describeAgent(ua).text;
    assert.equal(named('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), 'Chrome 131 on Windows 10 or 11');
    assert.equal(named('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'), 'Edge 131 on Windows 10 or 11');
    assert.equal(named('Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'), 'Chrome 126 on Linux (ARM)');
    assert.equal(named('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15'), 'Safari 17 on macOS');
    assert.equal(named('Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'), 'Safari 17 on iPad iOS 17.4');
    assert.equal(named('Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.5 TV Safari/537.36'), 'Unknown browser on Samsung Tizen 6.5');
    assert.equal(named('Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.5359.211 Safari/537.36 WebAppManager'), 'Chrome 108 on LG webOS');
    assert.equal(named('Mozilla/5.0 (Linux; Android 9; AFTKA) AppleWebKit/537.36 (KHTML, like Gecko) Silk/120.3.1 like Chrome/120.0.6099.230 Safari/537.36'), 'Amazon Silk 120 on Amazon Fire TV (Android 9)');
    assert.equal(named('Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0'), 'Firefox 128 on Linux');
    assert.equal(named(''), 'Unknown browser');
    assert.equal(named('curl/8.6.0'), 'Unknown browser');
});

test('browsers showing a screen are listed with what they report, and can be sent test patterns', async (t) => {
    const app = await start();
    // The pretend browsers go first: the server waits for open connections before it stops.
    t.after(async () => {
        sockets.forEach((s) => s.close());
        await app.stop();
    });
    const admin = await app.admin();
    const { screen, screenToken } = await app.seed(admin);
    const api = `/api/admin/screens/${screen.id}/displays`;
    const list = async () => (await admin.get(api)).data.displays;
    const one = async (id) => (await list()).find((d) => d.id === id);

    // A pretend browser: connects as a display and writes down the patterns it is sent.
    const sockets = [];
    function browser(display, { answers = true } = {}) {
        const s = io(app.base, { transports: ['websocket'], auth: { screenToken, display }, reconnection: false });
        s.patterns = [];
        s.on('pattern', (p, answer) => {
            s.patterns.push(p);
            if (answers && typeof answer === 'function') answer(true);
        });
        sockets.push(s);
        return new Promise((resolve, reject) => {
            s.on('connect', () => resolve(s));
            s.on('connect_error', reject);
        });
    }
    const A = 'aaaa1111aaaa1111';
    const B = 'bbbb2222bbbb2222';

    assert.deepEqual(await list(), [], 'nothing has opened the screen yet');
    assert.equal((await app.client().get(api)).status, 401);
    assert.equal((await admin.get('/api/admin/screens/9999/displays')).status, 404);

    let a = await browser({ id: A, persistent: true });

    await t.test('a display is listed as soon as it connects, with the address it comes from', async () => {
        const d = await until(() => one(A), 'the display to be listed');
        assert.equal(d.name, 'Display aaaa');
        assert.equal(d.named, false);
        assert.equal(d.connected, true);
        assert.equal(d.tabs, 1);
        assert.equal(d.transport, 'websocket');
        assert.equal(d.ip, '127.0.0.1');
        assert.equal(d.ipIsPrivate, true);
        assert.equal(d.driver, null);
        assert.equal(d.pattern, null);
        assert.ok(d.connectedAt > Date.now() / 1000 - 30 && d.firstSeenAt > Date.now() / 1000 - 30);
        assert.deepEqual(d.info, {});
    });

    await t.test('what the page reports about its display is kept, and only that', async () => {
        a.emit('display:info', {
            pixels: { width: 3840, height: 2160 }, pixelRatio: 2, window: { width: 1920, height: 1080 }, fullscreen: true,
            timeZone: 'America/New_York', cores: 4, model: 'Stick 4K', visible: true, somethingElse: { a: 1 }, pattern: 12,
        });
        const d = await until(async () => {
            const x = await one(A);
            return x.info.pixels ? x : null;
        }, 'the report to arrive');
        assert.deepEqual(d.info, {
            pixels: { width: 3840, height: 2160 }, pixelRatio: 2, window: { width: 1920, height: 1080 }, fullscreen: true,
            timeZone: 'America/New_York', cores: 4, model: 'Stick 4K', visible: true,
        });
    });

    const b = await browser({ id: B, persistent: true });
    await until(() => one(B), 'the second display');

    await t.test('a test pattern goes to one display only, and the display says it is showing', async () => {
        const before = Math.floor(Date.now() / 1000);
        const r = await admin.post(`${api}/${A}/pattern`, { pattern: 'bars', seconds: 120 });
        assert.equal(r.status, 200);
        assert.equal(r.data.displays, 1);
        assert.equal(r.data.confirmed, 1);
        assert.ok(r.data.until >= before + 120 && r.data.until <= before + 122);
        assert.deepEqual(a.patterns, [{ pattern: 'bars', until: r.data.until, label: 'Main TV · Display aaaa' }]);
        assert.deepEqual(b.patterns, [], 'the other display is left alone');
        assert.deepEqual((await one(A)).pattern, a.patterns[0]);
        assert.equal((await one(B)).pattern, null);
    });

    await t.test('a display that reloads while a pattern is on gets it back', async () => {
        const [sent] = a.patterns;
        a.close();
        await until(async () => !(await one(A)).connected, 'the display to be seen leaving');
        a = await browser({ id: A, persistent: true });
        await until(() => a.patterns.length, 'the pattern to be sent again');
        assert.deepEqual(a.patterns, [sent]);
    });

    await t.test('every connected display at once, and back to the board', async () => {
        let r = await admin.post(`${api}/all/pattern`, { pattern: 'alignment', seconds: 5 });
        assert.deepEqual([r.data.displays, r.data.confirmed], [2, 2]);
        assert.ok(r.data.until >= Date.now() / 1000 + 28, 'never shorter than half a minute');
        assert.equal(b.patterns.at(-1).pattern, 'alignment');
        assert.equal(b.patterns.at(-1).label, 'Main TV · Display bbbb');
        r = await admin.post(`${api}/all/pattern`, { pattern: 'off' });
        assert.deepEqual([r.data.displays, r.data.confirmed, r.data.until], [2, 2, null]);
        assert.equal(a.patterns.at(-1), null);
        assert.equal(b.patterns.at(-1), null);
        assert.equal((await one(A)).pattern, null);
    });

    await t.test('bad requests are refused', async () => {
        assert.equal((await admin.post(`${api}/${A}/pattern`, { pattern: 'plasma' })).status, 400);
        assert.equal((await admin.post(`${api}/cccc3333cccc3333/pattern`, { pattern: 'bars' })).status, 409, 'not connected');
        assert.equal((await admin.post(`${api}/..%2F..%2Fx/pattern`, { pattern: 'bars' })).status, 404);
        assert.equal((await app.client().post(`${api}/${A}/pattern`, { pattern: 'bars' })).status, 401);
    });

    await t.test('a display can be named, and its pattern carries the name', async () => {
        assert.equal((await admin.patch(`${api}/${B}`, { name: '  Kitchen TV  ' })).status, 200);
        const d = await one(B);
        assert.equal(d.name, 'Kitchen TV');
        assert.equal(d.named, true);
        await admin.post(`${api}/${B}/pattern`, { pattern: 'colors', seconds: 60 });
        assert.equal(b.patterns.at(-1).label, 'Main TV · Kitchen TV');
        await admin.post(`${api}/${B}/pattern`, { pattern: 'off' });
        assert.equal((await admin.patch(`${api}/${B}`, { name: '' })).status, 200);
        assert.equal((await one(B)).name, 'Display bbbb');
        assert.equal((await admin.patch(`${api}/cccc3333cccc3333`, { name: 'x' })).status, 404);
    });

    await t.test('one browser with two tabs open is one display', async () => {
        const second = await browser({ id: B, persistent: true });
        await until(async () => (await one(B)).tabs === 2, 'the second tab');
        assert.equal((await list()).length, 2);
        second.close();
        await until(async () => (await one(B)).tabs === 1, 'the tab to close');
    });

    await t.test('a display that has left is remembered until it is forgotten', async () => {
        assert.equal((await admin.del(`${api}/${A}`)).status, 409, 'not while it is connected');
        a.close();
        const d = await until(async () => {
            const x = await one(A);
            return x.connected ? null : x;
        }, 'the display to be seen leaving');
        assert.equal(d.tabs, 0);
        assert.ok(d.lastSeenAt > Date.now() / 1000 - 30);
        assert.equal(d.info.model, 'Stick 4K', 'what it last reported is kept');
        assert.equal(d.ip, '127.0.0.1');
        assert.deepEqual((await list()).map((x) => x.id), [B, A], 'connected ones first');
        assert.equal((await admin.del(`${api}/${A}`)).status, 200);
        assert.equal(await one(A), undefined);
        assert.equal((await admin.del(`${api}/${A}`)).status, 404);
    });

    await t.test('a browser that cannot keep its id is a display only while it is connected', async () => {
        const c = await browser({ id: 'dddd4444dddd4444', persistent: false });
        assert.equal((await until(() => one('dddd4444dddd4444'), 'the display')).connected, true);
        c.close();
        await until(async () => !(await one('dddd4444dddd4444')), 'it to be dropped');
        // An older copy of the page says nothing about itself: it is listed all the same.
        const old = await browser(undefined);
        const d = await until(async () => (await list()).find((x) => x.id.startsWith('t-')), 'the unnamed display');
        assert.equal(d.connected, true);
        old.close();
        await until(async () => !(await list()).some((x) => x.id.startsWith('t-')), 'it to be dropped');
    });

    await t.test('a Pi driver\'s own browser is marked as such; an older driver\'s is only guessed at', async () => {
        const pi = '123e4567-e89b-42d3-a456-426614174222';
        const beat = await app.client().call('POST', '/api/driver/heartbeat',
            { driverId: pi, version: '1.4.0', suggestedName: 'Bay Pi', telemetry: { hostname: 'pi-bay' } }, { authorization: `Bearer ${screenToken}` });
        assert.equal(beat.status, 200);
        // Its driver cannot say which browser is its own, so the one from its address is a guess.
        assert.deepEqual((await one(B)).maybeDriver, { id: pi, name: 'Bay Pi' });
        const own = await browser({ id: `d-${pi.replace(/-/g, '')}`, persistent: true, driver: pi });
        const d = await until(() => one(`d-${pi.replace(/-/g, '')}`), 'the Pi\'s browser');
        assert.deepEqual(d.driver, { id: pi, name: 'Bay Pi' });
        assert.equal(d.maybeDriver, null);
        assert.equal((await one(B)).maybeDriver, null, 'no guessing once the Pi\'s browser is known');
        // Naming a driver that is not on this screen marks nothing.
        const liar = await browser({ id: 'eeee5555eeee5555', persistent: true, driver: '123e4567-e89b-42d3-a456-426614174999' });
        assert.equal((await until(() => one('eeee5555eeee5555'), 'the display')).driver, null);
        own.close();
        liar.close();
    });

    await t.test('a page too old to show patterns does not answer, and that is reported', async () => {
        const old = await browser({ id: 'ffff6666ffff6666', persistent: true }, { answers: false });
        await until(() => one('ffff6666ffff6666'), 'the display');
        const r = await admin.post(`${api}/ffff6666ffff6666/pattern`, { pattern: 'bars' });
        assert.deepEqual([r.data.displays, r.data.confirmed], [1, 0]);
        old.close();
    });

    await t.test('what was done is in the audit log', async () => {
        const actions = (await admin.get('/api/admin/audit')).data.map((e) => e.action);
        for (const action of ['display.pattern', 'display.rename', 'display.forget']) assert.ok(actions.includes(action), action);
    });
});

test('behind a trusted proxy a display\'s address is the one the proxy passes on', async (t) => {
    const app = await start({ trustProxy: 1 });
    t.after(app.stop);
    const admin = await app.admin();
    const { screen, screenToken } = await app.seed(admin);
    // Connects by long polling, by hand, so that the request can carry a proxy's headers.
    const headers = {
        'x-forwarded-for': '203.0.113.9',
        'user-agent': 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.5 TV Safari/537.36',
    };
    const open = await (await fetch(`${app.base}/socket.io/?EIO=4&transport=polling`, { headers })).text();
    const { sid } = JSON.parse(open.slice(1));
    const join = await fetch(`${app.base}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
        method: 'POST', headers: { ...headers, 'content-type': 'text/plain;charset=UTF-8' },
        body: `40${JSON.stringify({ screenToken, display: { id: 'abab1212abab1212', persistent: true } })}`,
    });
    assert.equal(await join.text(), 'ok');
    const d = await until(async () => (await admin.get(`/api/admin/screens/${screen.id}/displays`)).data.displays[0], 'the display');
    assert.equal(d.ip, '203.0.113.9');
    assert.equal(d.ipIsPrivate, false);
    assert.equal(d.transport, 'polling');
    assert.equal(d.agent.os, 'Samsung Tizen 6.5');
    assert.equal(d.userAgent, headers['user-agent']);
});

test('displays long gone are forgotten, and a screen keeps only so many', async (t) => {
    const app = await start();
    t.after(app.stop);
    const admin = await app.admin();
    const { screen } = await app.seed(admin);
    const { db, displays } = app.ctx;
    const now = Math.floor(Date.now() / 1000);
    const add = (id, daysAgo) => db.run('INSERT INTO screen_displays (screen_id, id, last_seen_at) VALUES (?, ?, ?)', screen.id, id, now - daysAgo * 86400);
    await add('recent00recent00', 1);
    await add('ancient0ancient0', displayService.KEEP_DAYS + 1);
    await add('online00online00', displayService.KEEP_DAYS + 5);
    for (let i = 0; i < displayService.KEEP_PER_SCREEN; i++) await add(`filler${String(i).padStart(4, '0')}`, 2);
    await displays.prune(new Map([[screen.id, new Set(['online00online00'])]]));
    const left = (await db.all('SELECT id FROM screen_displays')).map((r) => r.id);
    assert.ok(left.includes('recent00recent00'));
    assert.ok(left.includes('online00online00'), 'a connected display is never forgotten');
    assert.ok(!left.includes('ancient0ancient0'));
    assert.equal(left.length, displayService.KEEP_PER_SCREEN + 1, 'the oldest beyond the limit go');

    // Deleting the screen takes its displays with it.
    await admin.del(`/api/admin/screens/${screen.id}`);
    assert.equal((await db.get('SELECT count(*)::int AS n FROM screen_displays')).n, 0);
});
