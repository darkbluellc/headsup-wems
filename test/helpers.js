'use strict';

const config = require('../src/config');
const { createApp } = require('../src/app');

// Starts the app on a random port with an in-memory database.
async function start(overrides = {}) {
    const cfg = { ...config, adminPassword: 'test-password', publicUrl: '', ...overrides };
    const inst = createApp(cfg, { dbFile: ':memory:', startBackground: false });
    await new Promise((resolve) => inst.server.listen(0, resolve));
    const base = `http://127.0.0.1:${inst.server.address().port}`;

    // A tiny cookie-keeping client.
    function client() {
        let cookie = '';
        const call = async (method, path, body, headers = {}) => {
            const res = await fetch(base + path, {
                method,
                redirect: 'manual',
                headers: { 'content-type': 'application/json', cookie, ...headers },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            for (const sc of res.headers.getSetCookie()) cookie = sc.split(';')[0];
            let data = null;
            try {
                data = await res.json();
            } catch {
                // not JSON
            }
            return { status: res.status, data, location: res.headers.get('location') };
        };
        return { call, get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p) };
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

    const stop = () => new Promise((resolve) => inst.server.close(() => {
        inst.close();
        resolve();
    }));

    return { ...inst, base, client, admin, seed, stop };
}

module.exports = { start };
