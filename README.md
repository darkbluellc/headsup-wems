# Heads up — WEMS crew board

A live daily crew board for station TVs. Crews edit it from their phones by scanning a
rotating QR code on the screen; changes show up on every screen at once. Raspberry Pis
drive the TVs and report their health back.

![The crew board on a station TV, with placeholder names](docs/board.jpg)

## What it does

- **Board screens** (`/s/<token>`): each screen has its own secret URL. It shows the units
  for the current board day with who is on each shift, open seats, units that are down,
  per-unit notes, station notes and the weather. Past shifts dim and the current one is
  marked. The layout scales itself to fit the TV. Updates are pushed over a WebSocket.
- **QR editing** (`/e/<token>` → `/edit`): the code in the corner of a screen changes every
  5 minutes. Scanning it gives that phone a 1-hour edit session for the units on that
  screen. Editors give their name once; every change is written to the audit log.
- **Standard shifts**: each unit has standard shifts per day of the week (set several days
  at once), each with a crew size. A shift can give individual crew members their own
  start and end times. Any single day can then be changed on the board (different times
  for one person, extra people, a swapped vehicle, unit down) without touching the standard.
- **Saved names**: every name put on the board is remembered and offered as a one-tap
  suggestion. Admins can add, fix and remove names.
- **Admin** (`/admin`): units, board sections, vehicles, locations, notes, people, screens,
  drivers, roles, audit log and settings. Sign in with `ADMIN_PASSWORD`.
- **Raspberry Pi driver** (`driver/`): opens a screen full screen at boot, turns off sleep
  and screen blanking, restarts the browser if it dies, and reports IP addresses, Wi-Fi
  signal, temperature, power problems, display and browser state to the Drivers page.
  Admins can restart the browser or reboot a Pi from there.

## Run it

Needs Node.js 22 or newer.

```sh
cp .env.example .env      # set ADMIN_PASSWORD and PUBLIC_URL
npm install
npm run seed:demo         # optional: example units, vehicles, shifts and one screen
npm start
```

Or with Docker: `docker compose up -d --build` (data is kept in the `headsup-data` volume).

Then open `/admin`, and:

1. **Units**: add sections (rows of the board), vehicles and units, and give each unit its
   standard shifts.
2. **Screens**: add a screen. "URL & setup" shows its URL and the one-line install command
   for a Raspberry Pi.
3. On the Pi, run that command and reboot. It appears on the **Drivers** page.

Put the server behind HTTPS (a reverse proxy such as Caddy or nginx; set `TRUST_PROXY=1`
and `COOKIE_SECURE=true`). `PUBLIC_URL` must be an address staff phones can reach, because
it is what the QR code points to.

All settings are described in [.env.example](.env.example). The database is a single
SQLite file in `DATA_DIR`; back that folder up.

## How access works

| Who | How they get in | What they can do |
| --- | --- | --- |
| A screen | Its secret URL | Read the board for its units |
| QR editor | Scans the code on a screen (valid 5 min, session 1 h) | Edit today's board (and a configurable number of days ahead) for that screen's units |
| Signed-in user | `ADMIN_PASSWORD` today; Keycloak later | Whatever their roles allow |
| Pi driver | The screen URL it was installed with | Send health reports, receive restart/reboot commands |

Permissions are grouped into roles (Access page). Every admin route checks a permission,
never "is admin", so new roles need no code changes.

### Keycloak (planned)

Not built yet, but the pieces it needs are in place: users are stored per identity
provider, roles are sets of permissions, the Access page maps Keycloak roles or groups to
local roles, and `users.syncExternalUser()` applies those mappings at sign-in. What is
left is the OIDC redirect and callback; the steps are written out in
[src/auth/oidc.js](src/auth/oidc.js).

## Layout

```
server.js            entry point
src/app.js           Express app, pages, sign-in, background jobs
src/db.js            SQLite schema (migrations) and seed data
src/realtime.js      Socket.IO push and QR rotation
src/auth/            sessions, permissions, users/roles, QR tokens, OIDC seam
src/services/        board logic, screens, drivers, weather, settings, audit
src/routes/          public (screens, editors, drivers) and admin APIs
public/              screen, edit and admin pages (no build step)
driver/              Raspberry Pi kiosk driver and installer (see driver/README.md)
test/                node --test suites
```

## Tests

```sh
npm test
```

## History

This began as RPI Ambulance's "headsup" whiteboard (MIT, © Tech in EMS, Inc.). The
`archive/sheets-prototype` branch holds that code and the Google Sheets import prototype
that preceded this rewrite.
