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
- **Keeps showing through an outage**: a screen that loses the server or the internet
  keeps the board it last had, the clock keeps running and shifts keep moving on, and it
  catches up by itself when the connection returns. The page and its files are kept in
  the browser (a service worker), so even a Pi that restarts with no network comes back
  up with the last board. That part needs the screen to be opened over HTTPS (or on
  localhost).
- **Status marks**: small amber marks in the header, beside the date, say what is wrong
  and are otherwise absent. A crossed-out *cloud*: the server could not get the weather
  or an on-call schedule (outside data). A crossed-out *server*: the screen cannot reach
  this server, but the internet works. A crossed-out *globe*: the screen has no internet
  at all. To tell the last two apart the screen asks `INTERNET_CHECK_URL` (a small
  Google address by default) only while the server is out of reach.
- **"Updated" time**: beside the marks, small, is when a person last changed something
  this screen shows: a crew member, a vehicle, a unit's status or note, a note for that
  screen, the units or the screen's own settings. Weather and on-call schedules do not
  move it, and neither does an edit to a unit or a day the screen does not show.
- **Light and dark**: a screen follows the sun by default (dark from 15 minutes before
  sunset to 15 minutes after sunrise, worked out from the weather location) or is forced
  light or dark. TVs are expected to stay on; nothing blanks them.
- **Logos**: one logo in the header of every screen, with a different logo or none on
  individual screens.
- **Editing after signing in**: people sign in at `/login` with Keycloak from any phone or
  computer and edit the crew for any unit, today and the days ahead, and add or remove
  notes, each tagged with one station or with every screen. See [Keycloak sign-in](#keycloak-sign-in).
- **QR editing** (`/e/<token>` → `/edit`), for editing without signing in. It is a switch
  in Settings ("Anyone can edit by scanning a screen's QR code"): off on a new
  installation, and screens then show no code; an installation that was already in use
  keeps it on until someone turns it off. With it on, the code in the corner of a screen
  changes every 5 minutes. Scanning it gives that phone a 1-hour edit session for the units on that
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
- **April Fools' Day**: off until an admin turns it on in Settings. On April 1 each
  screen then plays one harmless gag at a time, changing to a different one, picked at
  random, every half hour from midnight to midnight: the header date reads "Mar 32", the
  whole board hangs one degree crooked, or the board is set in comic lettering. Names,
  times, OPEN and DOWN are never touched. Screens are sent the day's schedule ahead of
  time, so they start and stop by themselves even if they are offline. Add `?fools=date`,
  `?fools=tilt` or `?fools=font` (or use Preview in Settings) to a screen's address to see
  one any day. The comic lettering is the Comic Neue font, served by this server like
  the board's usual font, so the screens need nothing installed.
- **Saved names**: every name put on the board is remembered. Typing in the Name box
  drops down the saved names that match (last or first name), so it stays usable with
  hundreds of names. Admins can add, fix and remove names.
- **Units filled from an on-call schedule**: a unit (for example Medical Director) can
  take its crew from a URL instead of standard shifts. The server asks the URL who is on
  right now every 5 minutes, sending the unit's key in an `x-api-key` header, and pushes
  any change to the screens. See [Schedule feeds](#schedule-feeds).
- **Admin** (`/admin`): units, board sections, vehicles, locations, notes, people, screens,
  drivers, roles, audit log and settings. Each person sees the pages their roles allow
  (someone with only the Editor role sees Board and Notes). Sign in with Keycloak, or
  with `ADMIN_PASSWORD` as Administrator.
- **Raspberry Pi driver** (`driver/`): opens a screen full screen at boot, turns off sleep
  and screen blanking, restarts the browser if it dies, and reports IP addresses, Wi-Fi
  signal, temperature, power problems, the TV's make, model and size, how long the Pi
  and the driver have been running, and browser state to the Drivers page.
  The page shows each Pi's address on its own network and the public address it reaches
  the server from; for a Pi that is offline these are its last known ones, and a change
  of either is noted in its history.
  Admins can restart the browser or reboot a Pi from there, take a screenshot to see what
  a TV is really showing, put a test pattern on the TV for a few minutes (geometry and
  overscan, color bars, sharpness, solid colors; each draws itself pixel for pixel at
  whatever resolution the TV has, and the board comes back by itself), and update a Pi's driver to the version on the server (the Pi
  checks the download and goes back to the old version by itself if the new one fails).
- **Displays without a driver**: a TV showing a screen in a plain browser (a smart TV's
  own browser, a stick, a PC) has no driver to report on it, so the page does what it
  can. *Displays* on the Screens page lists every browser that has a screen's address
  open, and those seen in the last 30 days, each under an id the browser makes for itself
  and keeps. For each: the public address it connects from (its last one when it is not
  connected), browser and system, device model where the browser gives it, the display's
  size in real pixels, scale, color depth and HDR, whether the page is full screen and in
  view, graphics chip, processor cores and memory, the network as the browser sees it,
  battery, language, time zone, whether its clock is right, whether it is keeping the
  display awake, whether it has a copy of the board for outages, and when it connected and
  was last seen. A browser cannot learn its own local network address, so that is only
  known for Pis with the driver. A connected display, or all of a screen's at once, can
  be sent a test pattern: it is drawn over the board in that browser at once, names the
  display (so several TVs on one address can be told apart, and then named), and goes
  away when the time is up or on *Back to the board now*. A Pi driver's own browser is
  listed too, marked with the driver's name (driver 1.5.0 or newer).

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
| QR editor (only while QR editing is on in Settings) | Scans the code on a screen (valid 5 min, session 1 h) and gives a name | Edit the board for that screen's units, today and the next 7 days (configurable) |
| Signed-in user | Keycloak, with the required role | Whatever their roles here allow. Everyone starts as an Editor: crew for any unit, today and the next 7 days, and notes |
| Administrator | Keycloak with the admin role, or `ADMIN_PASSWORD` | Everything |
| Pi driver | The screen URL it was installed with | Send health reports and screenshots, receive restart/reboot/screenshot/update commands |

Permissions are grouped into roles (Access page). Every admin route checks a permission,
never "is admin", so new roles need no code changes.

Updating a Pi's driver has its own permission (`drivers.update`), because it decides what
program the Pis run. Only the Administrator role has it until you add it to another role.

### Keycloak sign-in

Sign-in uses OpenID Connect (authorization code with PKCE), set up with environment
variables; nothing about it is stored in the database.

In Keycloak, in the realm your staff are in:

1. Create a client (for example `headsup`): OpenID Connect, *Client authentication* on,
   *Standard flow* only.
   - Valid redirect URI: `<PUBLIC_URL>/auth/oidc/callback`
   - Valid post logout redirect URI: `<PUBLIC_URL>/login`
2. Create a realm role named `headsup` and give it to everyone who may edit the board
   (directly, through a group, or as a composite of an existing role). Optionally create
   `headsup-admin` for administrators.
3. Copy the client secret from the client's Credentials tab.

Then set, and restart the server:

```sh
OIDC_ENABLED=true
OIDC_ISSUER=https://keycloak.example.org/realms/wems
OIDC_CLIENT_ID=headsup
OIDC_CLIENT_SECRET=...
OIDC_REQUIRED_ROLE=headsup          # needed to get in at all (the default)
OIDC_ADMIN_ROLE=headsup-admin       # optional: holders are Administrators here
```

How roles work from there:

- Without the required role a person is turned away at sign-in and told which role to
  ask for. No account is made for them.
- Everyone who gets in has the **Editor** role here (`OIDC_DEFAULT_ROLE`): edit crew on
  the board for today and the days ahead, for any unit, and manage notes. Change what
  Editors can do on the Access page, like any other role.
- An administrator gives a person more roles on the **Access** page (Users → Edit):
  Scheduler, IT, Administrator, or roles you create. Those stay through later sign-ins.
  "Allowed to sign in" turns one person off without touching Keycloak.
- Optionally, "Keycloak role mappings" on the same page hand out a role here to everyone
  holding a given Keycloak role or group, checked again at every sign-in.
- Roles are read from the `realm_access.roles` claim (`OIDC_ROLE_CLAIM`) of the ID token,
  the access token and, failing those, the userinfo endpoint, so Keycloak's defaults work
  without adding a mapper. For client roles use `resource_access.<client>.roles`.
- Signing out here also signs the person out of Keycloak.
- `ADMIN_PASSWORD` keeps working beside it as a way in when Keycloak is down. Leave it
  empty to turn it off once an administrator can sign in through Keycloak.

## Layout

```
server.js            entry point
src/app.js           Express app, pages, sign-in, background jobs
src/db.js            Postgres access, schema (migrations) and seed data
src/realtime.js      Socket.IO push and QR rotation
src/auth/            sessions, permissions, users/roles, QR tokens, Keycloak (OIDC) sign-in
src/services/        board logic, schedule feeds, screens, logos, sunset times, drivers,
                     weather, settings, audit
src/routes/          public (screens, editors, drivers) and admin APIs
public/              screen, edit and admin pages (no build step); screen-sw.js keeps
                     a screen's page for when the server is away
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
