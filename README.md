# Heads up — WEMS crew board

A live daily crew board for station TVs. Crews edit it from their phones by scanning a
rotating QR code on the screen; changes show up on every screen at once. Raspberry Pis
drive the TVs and report their health back.

![The crew board on a station TV, with placeholder names](docs/board.jpg)

## What it does

- **Board screens** (`/s/<token>`): each screen has its own secret URL. It shows the units
  for the current board day with who is on each shift, open seats, units that are down,
  per-unit notes, agency-wide and station notes, and the weather. Past shifts dim and the
  current one is marked. The layout scales itself to fit the TV. Updates are pushed over a
  WebSocket. All times are 24-hour.
- **Day start per unit**: the board day starts at 06:00 by default, and a unit can have
  its own start (07:00 for units whose shifts are counted from 0700). Until a unit's day
  starts it still shows yesterday's crew, and a shift that runs past the start stays on
  the board until it ends.
- **Next shift**: under a unit's shifts for the day, a screen also shows the first shift
  of the unit's next day (everyone starting at its earliest time), named by its weekday,
  so the crew coming on after the last shift is always in view. It is left out for a day
  the unit is down or not on the board.
- **Light and dark**: a screen follows the sun by default (dark from 15 minutes before
  sunset to 15 minutes after sunrise, worked out from the weather location) or is forced
  light or dark. TVs are expected to stay on; nothing blanks them.
- **Logos**: one logo in the header of every screen, with a different logo or none on
  individual screens.
- **QR editing** (`/e/<token>` → `/edit`): the code in the corner of a screen changes every
  5 minutes. Scanning it gives that phone a 1-hour edit session for the units on that
  screen, for today and the next 7 days (configurable). Editors must give their name; the
  phone remembers it in a long-lived cookie, so they are asked again only on a new device
  or after clearing cookies. Every change is written to the audit log.
- **Standard shifts**: each unit has standard shifts per day of the week (set several days
  at once), each with a crew size. A shift can give individual crew members their own
  times, including a different number of shifts (one on two 12-hour shifts beside one on
  three 8-hour shifts). Any single day can then be changed on the board (different times
  for one person, extra people, a swapped vehicle, unit down) without touching the standard.
- **Units for one day**: "Add a unit for this day" (in the QR edit page's "More" menu,
  and under the units on the admin Board tab) puts a hidden unit (one with "Show on the
  board" off) on that day's board with its standard shifts, or
  makes up a one-off unit by name for that day only. "Take off this day" in Unit options
  removes it again. Signed-in users need the "board.add_units" permission (the Scheduler
  role has it); QR editors can do it once "QR editors can add a unit for a day" is ticked
  in Settings. A one-off unit shows on every screen; a hidden unit shows on screens that
  show all units or list it.
- **Notes from QR editors**: with "QR editors can add notes" ticked in Settings, the QR
  edit page's "More" menu gets "Add a note" and "Notes on the screens". A QR editor can
  add a note for the scanned screen's station or for every screen, for up to a month, and remove notes that
  were added this way (never notes written on the admin Notes page). Each carries the
  name of whoever added it.
- **Holiday colors**: an admin can tick holidays in Settings (New Year's, Lunar New Year,
  Valentine's Day, Mardi Gras, St. Patrick's Day, Easter, Patriots' Day, EMS Week,
  Memorial Day, Pride Month, Juneteenth, Independence Day, Halloween, Veterans Day,
  Thanksgiving, Hanukkah, Christmas, Kwanzaa). On those days every screen takes the
  holiday's colors by itself: the header, a ribbon under it, a light tint and the panel
  titles. None are on until ticked. Add `?holiday=halloween` (or use Preview in Settings)
  to a screen's address to see one any day.
- **Saved names**: every name put on the board is remembered. Typing in the Name box
  drops down the saved names that match (last or first name), so it stays usable with
  hundreds of names. Admins can add, fix and remove names.
- **Units filled from an on-call schedule**: a unit (for example Medical Director) can
  take its crew from a URL instead of standard shifts. The server asks the URL who is on
  right now every 5 minutes, sending the unit's key in an `x-api-key` header, and pushes
  any change to the screens. See [Schedule feeds](#schedule-feeds).
- **Admin** (`/admin`): units, board sections, vehicles, locations, notes, people, screens,
  drivers, roles, audit log and settings. Sign in with `ADMIN_PASSWORD`.
- **Raspberry Pi driver** (`driver/`): opens a screen full screen at boot, turns off sleep
  and screen blanking, restarts the browser if it dies, and reports IP addresses, Wi-Fi
  signal, temperature, power problems, display and browser state to the Drivers page.
  Admins can restart the browser or reboot a Pi from there, take a screenshot to see what
  a TV is really showing, and update a Pi's driver to the version on the server (the Pi
  checks the download and goes back to the old version by itself if the new one fails).

## Run it

Needs Node.js 22 or newer and a PostgreSQL database (13 or newer). Create an empty
database and a user that owns it; the tables are created at first start:

```sql
CREATE ROLE headsup LOGIN PASSWORD 'change-me';
CREATE DATABASE headsup OWNER headsup;
```

```sh
cp .env.example .env      # set DATABASE_URL, ADMIN_PASSWORD and PUBLIC_URL
npm install
npm run seed:demo         # optional: example units, vehicles, shifts and one screen
npm start
```

Or with Docker: `docker compose up -d --build` against your own Postgres server, or
`docker compose --profile with-db up -d --build` to also run a bundled Postgres (see the
notes at the top of [docker-compose.yml](docker-compose.yml)).

Then open `/admin`, and:

1. **Units**: add sections (rows of the board), vehicles and units, and give each unit its
   standard shifts.
2. **Screens**: add a screen. "URL & setup" shows its URL and the one-line install command
   for a Raspberry Pi.
3. On the Pi, run that command and reboot. It appears on the **Drivers** page.

Put the server behind HTTPS (a reverse proxy such as Caddy or nginx; set `TRUST_PROXY=1`
and `COOKIE_SECURE=true`). `PUBLIC_URL` must be an address staff phones can reach, because
it is what the QR code points to.

### Deploy to Coolify

`scripts/deploy.sh` builds the image, pushes it to GHCR as
`ghcr.io/<owner>/headsup-wems:prod` (plus a tag with the git short SHA, for rolling back)
and asks Coolify to redeploy the app, which pulls the new image.

```sh
cp scripts/.deploy.env.example scripts/.deploy.env   # Coolify URL, token and app UUID
scripts/deploy.sh               # build, push, redeploy
scripts/deploy.sh --no-deploy   # build and push only
scripts/deploy.sh --no-build    # redeploy only
scripts/deploy.sh --no-push     # build on this machine to check the image; nothing leaves it
```

In Coolify, create the app from the Docker image `ghcr.io/<owner>/headsup-wems:prod`,
port 8080, with `DATABASE_URL`, `ADMIN_PASSWORD`, `PUBLIC_URL`, `TZ`, `TRUST_PROXY=1` and
`COOKIE_SECURE=true` set. The app creates and updates its own tables when it starts.

The image has its own health check (`/healthz`, which also asks the database), and
Coolify uses it as long as the app's Healthcheck page is left disabled. To set it there
instead: type HTTP, method GET, scheme `http`, host `localhost`, port 8080, path
`/healthz`, interval 30, timeout 5, retries 3, start period 20. The image includes
`curl`, which Coolify's HTTP check needs.

All settings are described in [.env.example](.env.example). Everything, including logos
and the latest screenshot from each Pi, is stored in the Postgres database, so backing up
that database backs up the app.

## Schedule feeds

A unit with a schedule URL is read-only on the board and has no standard shifts. Every
`FEED_POLL_SECONDS` (300) the server sends `GET <url>` with the header `x-api-key: <key>`
and expects who is on at that moment:

```json
{ "groups": [ { "groupName": "Medical Director", "startTime": "2026-01-05T11:00:00.000Z",
                "endTime": "2026-01-06T10:59:59.000Z",
                "recipients": [ { "firstName": "Sam", "lastName": "Example" } ] } ] }
```

A `404` means nobody is on. Each person is shown as "Last, First" with the group's start
and end; the group name is shown as well when the answer has more than one group, and a
unit can be limited to certain groups. Phone numbers in the answer are ignored: they are
never stored or sent to a screen. The key can be set and replaced but is never shown
again. If a check fails, the last good answer stays up until its shifts end, and the Units
page shows the error.

## How access works

| Who | How they get in | What they can do |
| --- | --- | --- |
| A screen | Its secret URL | Read the board for its units |
| QR editor | Scans the code on a screen (valid 5 min, session 1 h) and gives a name | Edit the board for that screen's units, today and the next 7 days (configurable) |
| Signed-in user | `ADMIN_PASSWORD` today; Keycloak later | Whatever their roles allow |
| Pi driver | The screen URL it was installed with | Send health reports and screenshots, receive restart/reboot/screenshot/update commands |

Permissions are grouped into roles (Access page). Every admin route checks a permission,
never "is admin", so new roles need no code changes.

Updating a Pi's driver has its own permission (`drivers.update`), because it decides what
program the Pis run. Only the Administrator role has it until you add it to another role.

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
src/db.js            Postgres access, schema (migrations) and seed data
src/realtime.js      Socket.IO push and QR rotation
src/auth/            sessions, permissions, users/roles, QR tokens, OIDC seam
src/services/        board logic, schedule feeds, screens, logos, sunset times, drivers,
                     weather, settings, audit
src/routes/          public (screens, editors, drivers) and admin APIs
public/              screen, edit and admin pages (no build step)
scripts/             deploy.sh (build, push, redeploy) and the demo seed
driver/              Raspberry Pi kiosk driver and installer (see driver/README.md)
test/                node --test suites
```

## Tests

```sh
npm test
```

The tests run against an in-process Postgres (PGlite), so they need no database server.

## History

This began as RPI Ambulance's "headsup" whiteboard (MIT, © Tech in EMS, Inc.). The
`archive/sheets-prototype` branch holds that code and the Google Sheets import prototype
that preceded this rewrite.
