'use strict';

const express = require('express');
const time = require('../time');

// Routes for screens, QR/board editors and Pi drivers.
module.exports = function publicRoutes(app, ctx) {
    const { db, board, screens, drivers, audit, changes, settings, auth, realtime, weather, feeds, logos, sun, holidays, aprilFools, sessions, today, config, qrEditing } = ctx;

    const screenFromBearer = async (req) => {
        const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
        const screen = m && await screens.byToken(m[1]);
        return screen && screen.active ? screen : null;
    };

    // ---------- screens ----------
    app.get('/api/screen/:token/board', async (req, res) => {
        const screen = await screens.byToken(req.params.token);
        // `revoked` tells the page this is the server's own answer: the link is gone for
        // good. Any other failure (a proxy's error page included) leaves the board up.
        if (!screen || !screen.active) return res.status(404).json({ error: 'Screen not found', revoked: true });
        const s = await screens.getWithLocation(screen.id);
        const now = Date.now();
        const live = await board.getLiveBoard({ unitIds: screens.unitIds(s), locationId: s.location_id, now });
        // When someone last changed anything this screen shows. Weather and schedule feeds
        // are left out: the server does not control those.
        const scopes = ['config', `screen:${s.id}`, changes.noteScope(null), s.location_id && changes.noteScope(s.location_id)];
        for (const u of live.units) {
            for (const d of [-1, 0, 1]) scopes.push(changes.unitScope(u.id, time.addDays(u.date, d)));
        }
        // Data from outside that could not be fetched: the weather, or a unit's schedule feed.
        const external = [];
        if (s.show_weather && settings.get('weather_lat') && settings.get('weather_lon') && !weather.ok()) external.push('weather');
        if (live.units.some((u) => u.feed && u.feedStatus && !u.feedStatus.ok)) external.push('schedule');
        res.json({
            screen: {
                id: s.id,
                name: s.name,
                locationName: s.location_name,
                // 'light' or 'dark' is forced; 'auto' follows the dark schedule below.
                theme: s.theme,
                dark: sun.schedule(now),
                // Holiday colors, when one an admin ticked is on. ?holiday=<key> on the
                // screen's address shows any of them, to try one out.
                holiday: holidays.forScreen(now, typeof req.query.holiday === 'string' ? req.query.holiday : null),
                // April Fools' Day gags, when an admin has turned them on. ?fools=<gag> on
                // the screen's address shows one now, to try it out.
                aprilFools: aprilFools.forScreen(now, s.id, typeof req.query.fools === 'string' ? req.query.fools : null),
                logoUrl: await logos.forScreen(s),
                showQr: s.show_qr && qrEditing(),
                showWeather: s.show_weather,
                showAnnouncements: s.show_announcements,
            },
            org: { name: settings.get('org_name'), announcementsTitle: settings.get('announcements_title') },
            board: live,
            weather: s.show_weather ? weather.current() : null,
            changedAt: await changes.latest(scopes.filter(Boolean)),
            status: { external },
            internetCheckUrl: config.internetCheckUrl || null,
            serverTime: now,
        });
    });

    // ---------- drivers ----------
    app.post('/api/driver/heartbeat', async (req, res) => {
        const screen = await screenFromBearer(req);
        if (!screen) return res.status(401).json({ error: 'Invalid screen token' });
        const result = await drivers.heartbeat(screen, req.body || {}, req.ip);
        realtime.driversChanged(result.driver.id);
        if (result.events.includes('registered')) {
            await audit.log(req, 'driver.registered', `driver:${result.driver.id}`, { screenId: screen.id, name: result.driver.name });
        }
        res.json({
            ok: true,
            driver: { id: result.driver.id, name: result.driver.name, location: result.driver.locationName },
            intervalSeconds: config.drivers.heartbeatSeconds,
            commands: result.commands,
        });
    });

    // A driver sends the picture of its display here after a "screenshot" command: the raw
    // image as the request body.
    app.post('/api/driver/screenshot',
        express.raw({ type: () => true, limit: drivers.MAX_SCREENSHOT }),
        async (req, res) => {
            const screen = await screenFromBearer(req);
            if (!screen) return res.status(401).json({ error: 'Invalid screen token' });
            const commandId = Number(req.headers['x-command-id']);
            const id = await drivers.saveScreenshot(screen, req.headers['x-driver-id'], commandId, req.headers['content-type'],
                Buffer.isBuffer(req.body) ? req.body : null);
            realtime.driversChanged(id);
            res.json({ ok: true });
        });

    // ---------- editors (QR sessions and signed-in users) ----------
    // The dates someone may edit: any date with the right permission; otherwise from the
    // earliest day still on the board through the next few days.
    async function editWindow(principal) {
        if (principal.permissions.has('board.edit_any_date')) return null;
        const from = await board.earliestLiveDate(principal.unitScope);
        return { from, to: time.addDays(today(), Number(settings.get('qr_edit_days_ahead')) || 0) };
    }

    async function checkDate(req, res, next) {
        const { date } = req.params;
        if (!time.isDate(date)) return res.status(400).json({ error: 'Bad date' });
        const w = await editWindow(req.principal);
        if (w && (date < w.from || date > w.to)) {
            return res.status(403).json({ error: 'That date is outside the days you can edit here' });
        }
        next();
    }

    async function checkUnit(req, res, next) {
        const unitId = Number(req.params.unitId);
        if (!Number.isInteger(unitId)) return res.status(400).json({ error: 'Bad unit' });
        const scope = req.principal.unitScope;
        // A one-off unit is on every screen, so anyone who can edit can edit it.
        if (scope && !scope.includes(unitId) && !await board.isOneOff(unitId)) {
            return res.status(403).json({ error: 'That unit is not on this screen' });
        }
        req.unitId = unitId;
        next();
    }

    function requireName(req, res, next) {
        if (req.principal.kind === 'qr' && !req.principal.name) return res.status(428).json({ error: 'Tell us who you are first' });
        next();
    }

    const canEdit = auth.requirePerm('board.edit');

    // ---------- notes from QR editors ----------
    // With "QR editors can add notes" on in Settings, someone who scanned a screen's code
    // can add a note to the notes panel: for that screen's station or for every screen,
    // for up to a month. They can remove notes added this way, never an admin's.
    const QR_NOTE_MAX_DAYS = 31;
    const QR_NOTE_LIMIT = 8;
    const qrNotesOn = (p) => Boolean(p && p.kind === 'qr' && settings.get('qr_add_notes') === '1');
    const qrNotes = (req, res, next) => (qrNotesOn(req.principal) ? next() : res.status(403).json({ error: 'Adding notes here is turned off' }));
    const calendarToday = () => time.formatDate(new Date());
    // The notes the scanned screen shows today or will show later, with its station.
    async function notesFor(principal) {
        const screen = await screens.getWithLocation(principal.screenId);
        const rows = await db.all(`SELECT id, body, location_id, start_date, end_date, qr_author FROM announcements
                                   WHERE (end_date IS NULL OR end_date >= ?) AND (location_id IS NULL OR location_id = ?)
                                   ORDER BY (location_id IS NOT NULL), sort, id`, calendarToday(), screen.location_id);
        return {
            station: screen.location_id ? { id: screen.location_id, name: screen.location_name } : null,
            notes: rows.map((a) => ({
                id: a.id, body: a.body, scope: a.location_id ? 'station' : 'agency', locationId: a.location_id,
                startDate: a.start_date, endDate: a.end_date, author: a.qr_author, removable: Boolean(a.qr_author),
            })),
        };
    }

    app.get('/api/notes', canEdit, qrNotes, async (req, res) => {
        res.json({ ...await notesFor(req.principal), today: calendarToday(), maxDays: QR_NOTE_MAX_DAYS });
    });

    app.post('/api/notes', canEdit, qrNotes, requireName, async (req, res) => {
        const body = req.body || {};
        const text = String(body.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
        if (!text) return res.status(400).json({ error: 'Write the note first' });
        const first = calendarToday();
        const last = body.lastDay || first;
        if (!time.isDate(last) || last < first || last > time.addDays(first, QR_NOTE_MAX_DAYS)) {
            return res.status(400).json({ error: `A note added here can stay up to ${QR_NOTE_MAX_DAYS} days` });
        }
        const current = await notesFor(req.principal);
        if (current.notes.filter((n) => n.removable).length >= QR_NOTE_LIMIT) {
            return res.status(409).json({ error: `There are already ${QR_NOTE_LIMIT} notes added from phones. Remove one first.` });
        }
        const locationId = body.scope === 'agency' || !current.station ? null : current.station.id;
        const { s } = await db.get('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM announcements');
        const { id } = (await db.run(`INSERT INTO announcements (body, start_date, end_date, location_id, sort, qr_author)
                                      VALUES (?, NULL, ?, ?, ?, ?) RETURNING id`, text, last, locationId, s, req.principal.name)).rows[0];
        await audit.log(req, 'announcement.create', `announcement:${id}`, { text, end: last, locationId, via: 'qr' });
        await changes.mark(changes.noteScope(locationId));
        realtime.boardChanged(null);
        res.json({ ok: true, id });
    });

    app.delete('/api/notes/:id', canEdit, qrNotes, requireName, async (req, res) => {
        const note = (await notesFor(req.principal)).notes.find((n) => n.id === Number(req.params.id));
        if (!note) return res.status(404).json({ error: 'Note not found' });
        if (!note.removable) return res.status(403).json({ error: 'Only an admin can remove that note' });
        await db.run('DELETE FROM announcements WHERE id = ?', note.id);
        await audit.log(req, 'announcement.delete', `announcement:${note.id}`, { text: note.body, via: 'qr' });
        await changes.mark(changes.noteScope(note.locationId));
        realtime.boardChanged(null);
        res.json({ ok: true });
    });

    app.get('/api/session', async (req, res) => {
        const p = req.principal;
        if (!p) return res.status(401).json({ error: 'Not signed in' });
        res.json({
            kind: p.kind,
            name: p.name,
            screenName: p.screenName || null,
            expiresAt: p.expiresAt,
            permissions: [...p.permissions],
            unitScope: p.unitScope,
            today: today(),
            editWindow: await editWindow(p),
            // QR editors may add notes to the screens when the setting for it is on.
            qrNotes: qrNotesOn(p),
            orgName: settings.get('org_name'),
            serverTime: Date.now(),
        });
    });

    // QR editors say who they are once; the name is kept on their phone for next time.
    app.post('/api/session/name', canEdit, async (req, res) => {
        if (req.principal.kind !== 'qr') return res.status(400).json({ error: 'Only for QR sessions' });
        const name = sessions.cleanEditorName(req.body && req.body.name);
        if (!name) return res.status(400).json({ error: 'Enter your name' });
        await sessions.setData(req.principal.session, { ...req.principal.session.data, name });
        sessions.rememberName(res, name);
        req.principal.name = name;
        await audit.log(req, 'qr.identify', `screen:${req.principal.screenId}`, { name });
        res.json({ ok: true, name });
    });

    app.get('/api/editor/meta', canEdit, async (req, res) => {
        res.json({
            vehicles: await db.all('SELECT id, number, description FROM vehicles WHERE active ORDER BY number'),
            people: await board.roster(),
        });
    });

    app.get('/api/board/:date', canEdit, checkDate, async (req, res) => {
        res.json(await board.getBoard(req.params.date, { unitIds: req.principal.unitScope }));
    });

    const mutate = [canEdit, requireName, checkDate, checkUnit];
    const done = async (req, res, action, details) => {
        await audit.log(req, action, `unit:${req.unitId}@${req.params.date}`, details);
        await changes.mark(changes.unitScope(req.unitId, req.params.date));
        realtime.boardChanged(req.params.date);
        res.json({ ok: true });
    };

    app.patch('/api/board/:date/units/:unitId', ...mutate, async (req, res) => {
        const r = await board.updateUnitDay(req.params.date, req.unitId, req.body || {});
        await done(req, res, 'board.unit_update', r);
    });

    app.post('/api/board/:date/units/:unitId/slots', ...mutate, async (req, res) => {
        const r = await board.addSlot(req.params.date, req.unitId, req.body || {});
        await done(req, res, 'board.slot_add', r);
    });

    app.patch('/api/board/:date/units/:unitId/slots/:key', ...mutate, async (req, res) => {
        const body = req.body || {};
        const patch = {};
        for (const k of ['start', 'end', 'person']) if (k in body) patch[k] = body[k];
        const r = await board.updateSlot(req.params.date, req.unitId, req.params.key, patch);
        await done(req, res, 'board.slot_update', r);
    });

    app.delete('/api/board/:date/units/:unitId/slots/:key', ...mutate, async (req, res) => {
        const r = await board.removeSlot(req.params.date, req.unitId, req.params.key);
        await done(req, res, 'board.slot_remove', r);
    });

    // Units for single days: put a hidden unit on this day's board ({ unitId }), or make
    // up a one-off unit for it ({ name, kind, sectionId }); DELETE takes it off again.
    const canAddUnits = auth.requirePerm('board.add_units');
    app.post('/api/board/:date/units', canEdit, canAddUnits, requireName, checkDate, async (req, res) => {
        const body = req.body || {};
        const { date } = req.params;
        if (body.unitId !== undefined) {
            const unitId = Number(body.unitId);
            const scope = req.principal.unitScope;
            if (!Number.isInteger(unitId)) return res.status(400).json({ error: 'Bad unit' });
            if (scope && !scope.includes(unitId)) return res.status(403).json({ error: 'That unit is not on this screen' });
            const r = await board.showUnit(date, unitId);
            await audit.log(req, 'board.unit_show', `unit:${r.id}@${date}`, { name: r.name });
            await changes.mark(changes.unitScope(r.id, date));
            realtime.boardChanged(date);
            return res.json({ ok: true, id: r.id });
        }
        const r = await board.addOneOffUnit(date, body);
        await audit.log(req, 'board.unit_add', `unit:${r.id}@${date}`, { name: r.name });
        await changes.mark(changes.unitScope(r.id, date));
        realtime.boardChanged(date);
        res.json({ ok: true, id: r.id });
    });

    app.delete('/api/board/:date/units/:unitId', ...mutate, canAddUnits, async (req, res) => {
        const r = await board.hideUnit(req.params.date, req.unitId);
        await done(req, res, 'board.unit_hide', r);
    });

    app.post('/api/board/:date/units/:unitId/reset', ...mutate, auth.requirePerm('board.reset'), async (req, res) => {
        await board.resetUnitDay(req.params.date, req.unitId);
        await done(req, res, 'board.unit_reset', null);
    });
};
