'use strict';

const time = require('../time');

// Routes for screens, QR/board editors and Pi drivers.
module.exports = function publicRoutes(app, ctx) {
    const { board, screens, drivers, audit, settings, auth, realtime, weather, today, config } = ctx;

    // ---------- screens ----------
    app.get('/api/screen/:token/board', (req, res) => {
        const screen = screens.byToken(req.params.token);
        if (!screen || !screen.active) return res.status(404).json({ error: 'Screen not found' });
        const s = screens.getWithLocation(screen.id);
        const date = today();
        res.json({
            screen: {
                id: s.id,
                name: s.name,
                locationName: s.location_name,
                theme: s.theme,
                showQr: Boolean(s.show_qr),
                showWeather: Boolean(s.show_weather),
                showAnnouncements: Boolean(s.show_announcements),
            },
            org: { name: settings.get('org_name'), announcementsTitle: settings.get('announcements_title') },
            board: board.getBoard(date, { unitIds: screens.unitIds(s) }),
            weather: s.show_weather ? weather.current() : null,
            serverTime: Date.now(),
        });
    });

    // ---------- drivers ----------
    app.post('/api/driver/heartbeat', (req, res) => {
        const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
        const screen = m && screens.byToken(m[1]);
        if (!screen || !screen.active) return res.status(401).json({ error: 'Invalid screen token' });
        const result = drivers.heartbeat(screen, req.body || {}, req.ip);
        realtime.driversChanged(result.driver.id);
        if (result.events.includes('registered')) {
            audit.log(req, 'driver.registered', `driver:${result.driver.id}`, { screenId: screen.id, name: result.driver.name });
        }
        res.json({
            ok: true,
            driver: { id: result.driver.id, name: result.driver.name, location: result.driver.locationName },
            intervalSeconds: config.drivers.heartbeatSeconds,
            commands: result.commands,
        });
    });

    // ---------- editors (QR sessions and signed-in users) ----------
    function editWindow(principal) {
        if (principal.permissions.has('board.edit_any_date')) return null;
        const from = today();
        return { from, to: time.addDays(from, Number(settings.get('qr_edit_days_ahead')) || 0) };
    }

    function checkDate(req, res, next) {
        const { date } = req.params;
        if (!time.isDate(date)) return res.status(400).json({ error: 'Bad date' });
        const w = editWindow(req.principal);
        if (w && (date < w.from || date > w.to)) return res.status(403).json({ error: 'You can only edit today\'s board here' });
        next();
    }

    function checkUnit(req, res, next) {
        const unitId = Number(req.params.unitId);
        if (!Number.isInteger(unitId)) return res.status(400).json({ error: 'Bad unit' });
        const scope = req.principal.unitScope;
        if (scope && !scope.includes(unitId)) return res.status(403).json({ error: 'That unit is not on this screen' });
        req.unitId = unitId;
        next();
    }

    function requireName(req, res, next) {
        if (req.principal.kind === 'qr' && !req.principal.name) return res.status(428).json({ error: 'Tell us who you are first' });
        next();
    }

    const canEdit = auth.requirePerm('board.edit');

    app.get('/api/session', (req, res) => {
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
            editWindow: editWindow(p),
            orgName: settings.get('org_name'),
            serverTime: Date.now(),
        });
    });

    app.post('/api/session/name', canEdit, (req, res) => {
        if (req.principal.kind !== 'qr') return res.status(400).json({ error: 'Only for QR sessions' });
        const name = String((req.body && req.body.name) || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        if (name.length < 2) return res.status(400).json({ error: 'Enter your name' });
        ctx.sessions.setData(req.principal.session, { ...req.principal.session.data, name });
        req.principal.name = name;
        audit.log(req, 'qr.identify', `screen:${req.principal.screenId}`, { name });
        res.json({ ok: true, name });
    });

    app.get('/api/editor/meta', canEdit, (req, res) => {
        res.json({
            vehicles: ctx.db.prepare('SELECT id, number, description FROM vehicles WHERE active = 1 ORDER BY number').all(),
            people: board.roster(),
        });
    });

    app.get('/api/board/:date', canEdit, checkDate, (req, res) => {
        res.json(board.getBoard(req.params.date, { unitIds: req.principal.unitScope }));
    });

    const mutate = [canEdit, requireName, checkDate, checkUnit];
    const done = (req, res, action, details) => {
        audit.log(req, action, `unit:${req.unitId}@${req.params.date}`, details);
        realtime.boardChanged(req.params.date);
        res.json({ ok: true });
    };

    app.patch('/api/board/:date/units/:unitId', ...mutate, (req, res) => {
        const r = board.updateUnitDay(req.params.date, req.unitId, req.body || {});
        done(req, res, 'board.unit_update', r);
    });

    app.post('/api/board/:date/units/:unitId/slots', ...mutate, (req, res) => {
        const r = board.addSlot(req.params.date, req.unitId, req.body || {});
        done(req, res, 'board.slot_add', r);
    });

    app.patch('/api/board/:date/units/:unitId/slots/:key', ...mutate, (req, res) => {
        const body = req.body || {};
        const patch = {};
        for (const k of ['start', 'end', 'person']) if (k in body) patch[k] = body[k];
        const r = board.updateSlot(req.params.date, req.unitId, req.params.key, patch);
        done(req, res, 'board.slot_update', r);
    });

    app.delete('/api/board/:date/units/:unitId/slots/:key', ...mutate, (req, res) => {
        const r = board.removeSlot(req.params.date, req.unitId, req.params.key);
        done(req, res, 'board.slot_remove', r);
    });

    app.post('/api/board/:date/units/:unitId/reset', ...mutate, auth.requirePerm('board.reset'), (req, res) => {
        board.resetUnitDay(req.params.date, req.unitId);
        done(req, res, 'board.unit_reset', null);
    });
};
