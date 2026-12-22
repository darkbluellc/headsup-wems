'use strict';

const config = require('../src/config');
const dbLib = require('../src/db');
const { createApp } = require('../src/app');

// A fresh in-process PostgreSQL with the schema and built-in rows.
const freshDb = () => dbLib.prepare(dbLib.embedded());

// Starts the app on a random port with its own empty database.
async function start(overrides = {}, options = {}) {
    const cfg = { ...config, adminPassword: 'test-password', publicUrl: '', ...overrides };
    const inst = await createApp(cfg, { db: await freshDb(), startBackground: false, ...options });
    // A new database starts with QR editing off; most tests are about it, so turn it on.
    if (options.qrEditing !== false) await inst.ctx.settings.update({ qr_editing: '1' });
    await new Promise((resolve) => inst.server.listen(0, resolve));
    const base = `http://127.0.0.1:${inst.server.address().port}`;

    // A tiny cookie-keeping client. `body` may be a Buffer for raw uploads.
    function client() {
        const jar = new Map();
        const call = async (method, path, body, headers = {}) => {
            const raw = Buffer.isBuffer(body);
            const res = await fetch(base + path, {
                method,
                redirect: 'manual',
                headers: {
                    ...(raw ? {} : { 'content-type': 'application/json' }),
                    cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
                    ...headers,
                },
                body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)),
            });
            for (const sc of res.headers.getSetCookie()) {
                const [pair] = sc.split(';');
                const i = pair.indexOf('=');
                if (pair.slice(i + 1)) jar.set(pair.slice(0, i), pair.slice(i + 1));
                else jar.delete(pair.slice(0, i));
            }
            const bytes = Buffer.from(await res.arrayBuffer());
            let data = null;
            try {
                data = JSON.parse(bytes.toString('utf8'));
            } catch {
                // not JSON
            }
            return { status: res.status, data, bytes, headers: res.headers, location: res.headers.get('location') };
        };
        return {
            call, jar,
            get: (p, h) => call('GET', p, undefined, h), post: (p, b, h) => call('POST', p, b, h),
            patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p),
        };
    }

    async function admin() {
        const c = client();
        await c.post('/auth/password', { password: cfg.adminPassword });
        return c;
    }

    // One section, one vehicle, one ALS unit with three 2-person shifts, one screen.
    async function seed(c) {
        const vehicle = (await c.post('/api/admin/vehicles', { number: '26613' })).data;
        const section = (await c.post('/api/admin/sections', { name: 'Ambulances' })).data;
        const unit = (await c.post('/api/admin/units', { name: 'P1', kind: 'als', sectionId: section.id, defaultVehicleId: vehicle.id })).data;
        await c.call('PUT', `/api/admin/units/${unit.id}/templates`, {
            templates: [
                { days: 127, start: '06:00', end: '14:00', seats: 2 },
                { days: 127, start: '14:00', end: '22:00', seats: 2 },
                { days: 127, start: '22:00', end: '06:00', seats: 2 },
            ],
        });
        const screen = (await c.post('/api/admin/screens', { name: 'Main TV' })).data;
        return { vehicle, section, unit, screen, screenToken: screen.url.split('/s/')[1] };
    }

    // Scans the screen's current QR code with a client (a new "phone" by default).
    async function scan(screenId, c = client()) {
        const { token } = inst.ctx.qr.issue(await inst.ctx.screens.get(screenId));
        const r = await c.get(`/e/${token}`);
        return { client: c, status: r.status, location: r.location };
    }

    const stop = () => new Promise((resolve) => inst.server.close(() => inst.close().then(resolve)));

    return { ...inst, base, client, admin, seed, scan, stop };
}

module.exports = { start, freshDb };
