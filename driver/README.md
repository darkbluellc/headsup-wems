# HeadsUp display driver (Raspberry Pi)

Turns a Raspberry Pi connected to a station TV into a dedicated crew-board screen:

- **Kiosk** – started by the desktop session; opens the screen URL fullscreen in Chromium,
  keeps the display awake, hides the cursor (X11), clears Chromium's "restore pages" crash
  prompt, and restarts the browser if it exits (with backoff if it crash-loops).
- **Agent** – a systemd service (`headsup-driver-agent`) running as the desktop user. Every
  30 s (or whatever the server asks for) it sends a heartbeat with health telemetry to the
  server and runs remote commands from admins:

  | Command | What it does |
  | --- | --- |
  | `reload` | Restart the browser |
  | `reboot` | Reboot the Pi |
  | `restart_agent` | Restart the agent service |
  | `screenshot` | Capture what the TV is showing and upload it to the server |
  | `update` | Replace the driver program with the server's version (see [Updating](#updating)) |

  Each command runs at most once, and its result (success or a specific error) is reported
  back on the next heartbeat.

Works on Raspberry Pi OS Bookworm/Trixie desktop with X11 (LXDE), Wayland/wayfire or
Wayland/labwc. Needs only Python 3.9+ (preinstalled) and Chromium (installed if missing).

## Install

1. In the admin UI, create a screen and copy its URL (`https://SERVER/s/TOKEN`).
2. On the Pi:

```sh
curl -fsSL https://SERVER/driver/install.sh | sudo bash -s -- \
  --url 'https://SERVER/s/TOKEN' --name 'Main St TV 1' --location 'Main Street Station'
sudo reboot
```

From a checkout instead: `sudo ./install.sh --url 'https://SERVER/s/TOKEN'`.

Other options: `--interval SEC`, `--browser CMD`, `--user USER`, `--skip-packages`,
`--no-remote-update` (see [Updating](#updating)).
Re-running the installer is safe and is how you upgrade or change the URL/name/location;
options you leave out keep their current values. The installer also enables desktop
autologin and disables screen blanking (via `raspi-config`), turns off Wi-Fi power saving
(NetworkManager), installs the screenshot tools (`grim` for Wayland, `scrot` for X11), and
lets the desktop user run `systemctl reboot` and the update helper without a password (for
the remote `reboot` and `update` commands).

Uninstall: `sudo /opt/headsup-driver/uninstall.sh` (add `--keep-state` to keep the driver ID).

## Configuration

`/etc/headsup-driver.conf` (mode 0640, root:<user's group>, because the URL contains the
screen's secret token). Plain `KEY=VALUE` lines:

| Key | Meaning |
| --- | --- |
| `SCREEN_URL` | Screen URL from the admin UI (required) |
| `DRIVER_NAME` | Suggested name shown to admins (default: hostname) |
| `DRIVER_LOCATION` | Suggested location tag |
| `HEARTBEAT_INTERVAL` | Seconds between heartbeats (default 30; the server can override) |
| `BROWSER` | Browser binary (default: `chromium-browser`, then `chromium`) |
| `BROWSER_FLAGS` | Optional extra Chromium flags (shell-quoted) |
| `RELOAD_AFTER_OUTAGE` | Reload the browser when the server comes back after this many seconds unreachable (default 120, `0` = never) |
| `ALLOW_UPDATE` | `no` stops admins updating this driver from the server (default `yes`) |

The kiosk notices changes to `SCREEN_URL`/`BROWSER`/`BROWSER_FLAGS` within seconds and
restarts the browser; the agent re-reads the file every heartbeat. Each value can also be
overridden with an environment variable prefixed `HEADSUP_` (e.g. `HEADSUP_SCREEN_URL`).

The driver ID (a UUID generated on first run) lives in `/var/lib/headsup-driver/driver-id`.
Keep it to keep the Pi's identity across re-installs; delete it to register as a new driver.

## Logs and status

```sh
journalctl -u headsup-driver-agent -f                 # agent (heartbeats, commands)
tail -f ~/.local/state/headsup-driver/kiosk.log       # kiosk supervisor
cat ~/.local/state/headsup-driver/chromium.log        # browser output (current run)
python3 /opt/headsup-driver/headsup_driver.py status  # last heartbeat + kiosk state
```

## CLI

```
headsup_driver.py [--config FILE] [-v] agent
headsup_driver.py [--config FILE] [-v] kiosk [--dry-run]
headsup_driver.py telemetry
headsup_driver.py heartbeat --once [--dry-run]
headsup_driver.py status [--json] [--wait SEC] [--since EPOCH]
headsup_driver.py version
```

`heartbeat --once` sends a heartbeat without executing any commands the server returns
(only the agent runs commands). `--dry-run` prints the request with the token masked.

## Screenshots

A screenshot is taken **only when an admin requests one** from the admin UI. Nothing is
captured on a schedule. The image shows exactly what the TV shows: the whole display, all
outputs. It is a JPEG (quality 80), and if it would exceed 5 MB it is retaken at lower
quality or half scale. It is uploaded once to `POST {server}/api/driver/screenshot` with the
screen token and is not kept on the Pi. The temporary file in `/run/user/<uid>` is deleted
right after upload, and any leftover file is swept within 5 minutes.

The capture is done by the kiosk process, because it runs inside the desktop session; the
agent asks it through a request file. Telemetry reports `capabilities.screenshot` so the
admin UI can disable the button when no capture tool is installed.

## Updating

An admin with the "update drivers" permission can press **Update driver** on the Drivers
page when a Pi runs a different driver than the server has. Nothing updates by itself.

1. At its next heartbeat the agent downloads `{server}/driver/headsup_driver.py` and
   compares it with the SHA-256 the server sent with the command. A mismatch, a file that
   fails a syntax check, or one that will not run on this Pi's Python stops here; nothing
   has been changed.
2. It pipes the file to `/opt/headsup-driver/headsup-update apply` through `sudo`. That
   root-owned helper keeps the running version as `headsup_driver.py.previous`, puts the
   new one in place and starts a 5-minute timer.
3. The agent exits and systemd starts it again, now as the new version. As soon as it has
   reached the server it runs `headsup-update confirm`, reports "updated from X to Y", and
   asks the kiosk to restart itself, so the TV blinks once and both halves run the new
   version.
4. If the new version has not confirmed within 5 minutes, or has been started 4 times
   without confirming (a crash loop), the helper puts the previous version back and the
   old agent reports that the update did not take.

Limits and safeguards:

- Only `headsup_driver.py` is replaced. The helper, the systemd unit, the autostart entries
  and system packages change only when the install command is run again.
- A Pi refuses to update unless the server address is HTTPS, because a download over plain
  HTTP could be tampered with on the way.
- The helper takes the new program on standard input and writes only inside its own
  root-owned directory. The driver still runs as the desktop user, never as root.
- `--no-remote-update` (or `ALLOW_UPDATE=no` in the config file) turns the command off on
  a Pi; `--remote-update` turns it back on.
- The server it reports to decides what program a Pi runs, so give the permission only to
  people you would let log in to the Pis.

`sudo /opt/headsup-driver/headsup-update status` shows whether an update is waiting to be
confirmed; `journalctl -t headsup-update` shows what the helper did.

## Test patterns

*Test pattern* on the Drivers page puts one of four patterns on this Pi's TV for 1 to 30
minutes: geometry and overscan, color bars and gray steps, sharpness and scaling, or solid
colors. The agent gets the request at its next check-in and the kiosk restarts the browser
on the server's `/test-pattern` page; when the time is up, or on *Back to the board now*,
it restarts the browser on the board again. The patterns are drawn pixel for pixel at
whatever size the display is, and say what resolution the TV is getting. If the server
cannot be reached the board is left up, and a kiosk that starts (a reboot, a crash) always
starts on the board. Open `/test-pattern` on the server in any browser to look at them.

The kiosk opens the board with `#driver=<this driver's id>` on the end of the address.
Browsers keep what follows the `#` to themselves; the page uses it to tell the server that
it is this Pi's own browser, so that *Displays* on the Screens page shows it under the
driver's name and not as an unknown browser.

## Telemetry sent

Each heartbeat (`POST {server}/api/driver/heartbeat`, `Authorization: Bearer <token>`)
contains the driver ID, version, suggested name/location, results of previous commands, and:

- **System** – hostname, Pi model and serial, OS, kernel, architecture, uptime, boot time,
  and how long the driver program itself has been running
- **Network** – IP addresses with interface and MAC (the public address is not sent: the
  server notes the address each check-in arrives from), default gateway, Wi-Fi SSID, signal
  (dBm), quality (%), bitrate and frequency, round-trip latency of the previous heartbeat
- **Health** – CPU temperature, load averages, core count, memory, root disk space,
  under-voltage/throttling flags (`vcgencmd get_throttled`)
- **Display** – HDMI connectors, connected status and supported modes, and what the
  connected TV says about itself (its EDID): maker, model name, size in cm and inches,
  native resolution and year. Some TVs report a nominal size or none, and a TV behind
  an HDMI switch or extender may report the switch instead
- **Kiosk** – whether the browser is running, its pid, browser, X11/Wayland, start time and
  restart count, and the test pattern on the display, if one is
- **Time** – NTP sync status, time zone, local time
- **Capabilities** – whether a screenshot tool is installed, and whether the driver can
  update itself (and why not)
- **Driver** – the SHA-256 of the driver program, so the server can tell when it differs

Nothing else is collected: no browsing data, and screenshots only on an admin's request. Run
`python3 /opt/headsup-driver/headsup_driver.py telemetry` to see exactly what is sent.

## Troubleshooting

- **Black screen / desktop showing, no browser** – check `kiosk.log`. The kiosk only starts
  in a graphical session: make sure desktop autologin is on (`sudo raspi-config` → System →
  Boot / Auto Login → Desktop Autologin). Is Chromium installed (`command -v chromium chromium-browser`)?
- **"screen token rejected (HTTP 401)" in the agent log** – the screen's token was rotated
  or the screen deleted. Copy the current URL from the admin UI and re-run the installer
  with `--url`.
- **Browser shows "This site can't be reached"** – only on a Pi that has never shown the
  board (after that the page is kept on the Pi and comes up without the server). The kiosk
  waits up to 30 s for the server at boot and the agent reloads the browser once
  heartbeats succeed again. To force it,
  send *Reload* from the admin UI or run `pkill -USR1 -f 'headsup_driver.py kiosk'`.
- **Screen goes blank after a while** – re-run the installer (it runs
  `raspi-config nonint do_blanking 1`); on Wayland the kiosk also stops `swayidle`. If the
  TV itself sleeps, turn off its own power-saving/auto-off setting.
- **Remote reboot fails** – the agent reports `reboot not permitted`; re-run the installer
  so `/etc/sudoers.d/headsup-driver` is recreated.
- **Under-voltage flags in telemetry** – use the official power supply; under-voltage
  causes random freezes and SD-card corruption.
- **Screenshot fails** – the result message says why: "no screenshot tool installed"
  (`sudo apt install grim` on Wayland, `scrot` on X11), "kiosk not running", or
  "kiosk is running an older driver version" (reboot after upgrading).
- **"Update driver" is greyed out, or an update fails** – the Drivers page and the command's
  result say why: the Pi is on an older driver without the helper (run the install command
  once), the server is not on HTTPS, updates are turned off on that Pi, or the download did
  not match. A failed update leaves the old version running.
- **Mouse cursor visible** – on X11 install `unclutter`; on Wayland unplug the mouse.
