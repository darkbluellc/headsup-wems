'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { ALL_PERMISSIONS } = require('./auth/permissions');

// Each migration runs once, in order, inside a transaction. Never edit a migration that has
// shipped; add a new one instead.
const MIGRATIONS = [
    `
    CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    CREATE TABLE locations (
        id         INTEGER PRIMARY KEY,
        name       TEXT NOT NULL UNIQUE,
        address    TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    -- Rows on the board (e.g. "Command" above "Ambulances").
    CREATE TABLE sections (
        id    INTEGER PRIMARY KEY,
        name  TEXT NOT NULL,
        sort  INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE vehicles (
        id          INTEGER PRIMARY KEY,
        number      TEXT NOT NULL UNIQUE,
        description TEXT,
        active      INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE units (
        id                 INTEGER PRIMARY KEY,
        name               TEXT NOT NULL UNIQUE,
        kind               TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('als', 'bls', 'command', 'other')),
        section_id         INTEGER REFERENCES sections(id) ON DELETE SET NULL,
        sort               INTEGER NOT NULL DEFAULT 0,
        default_vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
        active             INTEGER NOT NULL DEFAULT 1
    );

    -- Standard shifts. days is a bitmask: Sunday = 1, Monday = 2, ... Saturday = 64.
    -- seat_times optionally gives each seat its own start/end (staggered crews):
    -- JSON array, one entry per seat, each null or {"start":"HH:MM","end":"HH:MM"}.
    CREATE TABLE shift_templates (
        id         INTEGER PRIMARY KEY,
        unit_id    INTEGER NOT NULL REFERENCES units(id) ON DELETE CASCADE,
        days       INTEGER NOT NULL CHECK (days BETWEEN 1 AND 127),
        start_time TEXT NOT NULL,
        end_time   TEXT NOT NULL,
        seats      INTEGER NOT NULL DEFAULT 2 CHECK (seats BETWEEN 1 AND 12),
        seat_times TEXT,
        sort       INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX shift_templates_unit ON shift_templates(unit_id);

    -- Per-day state of a unit. A row exists once anyone edits the unit for that day.
    -- materialized = 1 means the day's slots live in day_slots (copied from the
    -- templates on first edit); otherwise slots come from the templates.
    CREATE TABLE day_units (
        date         TEXT NOT NULL,
        unit_id      INTEGER NOT NULL REFERENCES units(id) ON DELETE CASCADE,
        status       TEXT NOT NULL DEFAULT 'in_service' CHECK (status IN ('in_service', 'down')),
        vehicle_id   INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
        note         TEXT NOT NULL DEFAULT '',
        materialized INTEGER NOT NULL DEFAULT 0,
        updated_at   INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (date, unit_id)
    );

    CREATE TABLE day_slots (
        id         INTEGER PRIMARY KEY,
        date       TEXT NOT NULL,
        unit_id    INTEGER NOT NULL REFERENCES units(id) ON DELETE CASCADE,
        start_time TEXT NOT NULL,
        end_time   TEXT NOT NULL,
        person     TEXT,
        sort       INTEGER NOT NULL DEFAULT 0,
        origin_key TEXT,              -- the template slot this row was copied from, if any
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX day_slots_date_unit ON day_slots(date, unit_id);

    CREATE TABLE announcements (
        id         INTEGER PRIMARY KEY,
        body       TEXT NOT NULL,
        start_date TEXT,
        end_date   TEXT,
        sort       INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE screens (
        id                 INTEGER PRIMARY KEY,
        name               TEXT NOT NULL,
        location_id        INTEGER REFERENCES locations(id) ON DELETE SET NULL,
        token              TEXT NOT NULL UNIQUE,
        qr_epoch           INTEGER NOT NULL DEFAULT 0,
        unit_ids           TEXT,              -- JSON array of unit ids; NULL = all active units
        show_qr            INTEGER NOT NULL DEFAULT 1,
        show_weather       INTEGER NOT NULL DEFAULT 1,
        show_announcements INTEGER NOT NULL DEFAULT 1,
        theme              TEXT NOT NULL DEFAULT 'light' CHECK (theme IN ('light', 'dark')),
        active             INTEGER NOT NULL DEFAULT 1,
        last_connected_at  INTEGER,
        created_at         INTEGER NOT NULL DEFAULT (unixepoch())
    );

    -- Raspberry Pi (or other) kiosk drivers. id is generated on the device.
    CREATE TABLE drivers (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        location_id   INTEGER REFERENCES locations(id) ON DELETE SET NULL,
        screen_id     INTEGER REFERENCES screens(id) ON DELETE SET NULL,
        notes         TEXT NOT NULL DEFAULT '',
        hostname      TEXT,
        version       TEXT,
        remote_ip     TEXT,
        online        INTEGER NOT NULL DEFAULT 0,
        telemetry     TEXT,
        first_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
        last_seen_at  INTEGER
    );

    CREATE TABLE driver_commands (
        id           INTEGER PRIMARY KEY,
        driver_id    TEXT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
        type         TEXT NOT NULL,
        created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
        created_by   TEXT,
        delivered_at INTEGER,
        completed_at INTEGER,
        ok           INTEGER,
        message      TEXT
    );
    CREATE INDEX driver_commands_driver ON driver_commands(driver_id);

    CREATE TABLE driver_events (
        id        INTEGER PRIMARY KEY,
        driver_id TEXT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
        at        INTEGER NOT NULL DEFAULT (unixepoch()),
        type      TEXT NOT NULL,
        details   TEXT
    );
    CREATE INDEX driver_events_driver ON driver_events(driver_id, at);

    -- Identity and access. Users come from an auth provider: "local" (the ADMIN_PASSWORD
    -- login) today, an OIDC provider such as Keycloak later.
    CREATE TABLE roles (
        id          INTEGER PRIMARY KEY,
        name        TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        permissions TEXT NOT NULL DEFAULT '[]',   -- JSON array of permission keys
        builtin     INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE users (
        id            INTEGER PRIMARY KEY,
        provider      TEXT NOT NULL,
        subject       TEXT NOT NULL,
        username      TEXT,
        display_name  TEXT,
        email         TEXT,
        active        INTEGER NOT NULL DEFAULT 1,
        created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
        last_login_at INTEGER,
        UNIQUE (provider, subject)
    );

    -- source = 'manual' (assigned on the Users page) or 'mapping' (derived from the
    -- identity provider's claims at each login).
    CREATE TABLE user_roles (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
        source  TEXT NOT NULL DEFAULT 'manual',
        PRIMARY KEY (user_id, role_id, source)
    );

    -- Maps a value in the identity provider's role/group claim to a local role.
    CREATE TABLE role_mappings (
        id          INTEGER PRIMARY KEY,
        provider    TEXT NOT NULL,
        claim_value TEXT NOT NULL,
        role_id     INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
        UNIQUE (provider, claim_value, role_id)
    );

    CREATE TABLE sessions (
        id           TEXT PRIMARY KEY,      -- sha256 of the cookie value
        kind         TEXT NOT NULL,         -- 'user' or 'qr'
        user_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
        screen_id    INTEGER REFERENCES screens(id) ON DELETE CASCADE,
        data         TEXT NOT NULL DEFAULT '{}',
        created_at   INTEGER NOT NULL,
        expires_at   INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        ip           TEXT,
        user_agent   TEXT
    );
    CREATE INDEX sessions_expires ON sessions(expires_at);

    CREATE TABLE audit_log (
        id         INTEGER PRIMARY KEY,
        at         INTEGER NOT NULL DEFAULT (unixepoch()),
        actor_type TEXT NOT NULL,
        actor_id   TEXT,
        actor_name TEXT,
        action     TEXT NOT NULL,
        target     TEXT,
        details    TEXT,
        ip         TEXT
    );
    CREATE INDEX audit_log_at ON audit_log(at);
    `,
    `
    -- Saved crew roster. A name typed on the board is remembered here and offered as a
    -- quick-tap suggestion next time. Admins can edit and remove entries.
    CREATE TABLE people (
        id           INTEGER PRIMARY KEY,
        name         TEXT NOT NULL UNIQUE COLLATE NOCASE,
        use_count    INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER,
        created_at   INTEGER NOT NULL DEFAULT (unixepoch())
    );
    `,
];

const DEFAULT_SETTINGS = {
    org_name: 'Worcester EMS',
    board_rollover: '06:00',
    qr_edit_days_ahead: '1',
    announcements_title: 'Notes',
    weather_lat: '42.2626',
    weather_lon: '-71.8023',
};

const BUILTIN_ROLES = [
    { name: 'Administrator', description: 'Everything, including users and roles.', permissions: ['*'] },
    {
        name: 'Scheduler',
        description: 'Edits the board for any date and manages notes and the crew roster.',
        permissions: ['board.edit', 'board.edit_any_date', 'board.reset', 'announcements.manage', 'people.manage', 'audit.view'],
    },
    {
        name: 'IT',
        description: 'Manages screens and Raspberry Pi drivers.',
        permissions: ['screens.view', 'screens.manage', 'drivers.view', 'drivers.manage', 'locations.manage'],
    },
];

function migrate(db) {
    db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    let row = db.prepare('SELECT version FROM schema_version').get();
    if (!row) {
        db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
        row = { version: 0 };
    }
    for (let v = row.version; v < MIGRATIONS.length; v++) {
        db.transaction(() => {
            db.exec(MIGRATIONS[v]);
            db.prepare('UPDATE schema_version SET version = ?').run(v + 1);
        })();
    }
}

function seed(db) {
    const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insertSetting.run(k, v);
    insertSetting.run('app_secret', crypto.randomBytes(32).toString('base64url'));

    const insertRole = db.prepare('INSERT OR IGNORE INTO roles (name, description, permissions, builtin) VALUES (?, ?, ?, ?)');
    for (const r of BUILTIN_ROLES) {
        insertRole.run(r.name, r.description, JSON.stringify(r.permissions), r.name === 'Administrator' ? 1 : 0);
    }

    // The ADMIN_PASSWORD login signs in as this user.
    db.prepare(`INSERT OR IGNORE INTO users (provider, subject, username, display_name)
                VALUES ('local', 'admin', 'admin', 'Administrator')`).run();
    const admin = db.prepare("SELECT id FROM users WHERE provider = 'local' AND subject = 'admin'").get();
    const adminRole = db.prepare("SELECT id FROM roles WHERE name = 'Administrator'").get();
    db.prepare("INSERT OR IGNORE INTO user_roles (user_id, role_id, source) VALUES (?, ?, 'manual')").run(admin.id, adminRole.id);
}

function open(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    migrate(db);
    seed(db);
    return db;
}

module.exports = { open, ALL_PERMISSIONS };
