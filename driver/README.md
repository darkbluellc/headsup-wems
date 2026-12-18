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

Other options: `--interval SEC`, `--browser CMD`, `--user USER`, `--skip-packages`.
Re-running the installer is safe and is how you upgrade or change the URL/name/location;
options you leave out keep their current values. The installer also enables desktop
autologin and disables screen blanking (via `raspi-config`), turns off Wi-Fi power saving
(NetworkManager), installs the screenshot tools (`grim` for Wayland, `scrot` for X11), and
lets the desktop user run `systemctl reboot` without a password (for the remote `reboot`
command).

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

## Telemetry sent

Each heartbeat (`POST {server}/api/driver/heartbeat`, `Authorization: Bearer <token>`)
contains the driver ID, version, suggested name/location, results of previous commands, and:

- **System** – hostname, Pi model and serial, OS, kernel, architecture, uptime, boot time
- **Network** – IP addresses with interface and MAC, default gateway, Wi-Fi SSID, signal
  (dBm), quality (%), bitrate and frequency, round-trip latency of the previous heartbeat
- **Health** – CPU temperature, load averages, core count, memory, root disk space,
  under-voltage/throttling flags (`vcgencmd get_throttled`)
- **Display** – HDMI connectors, connected status and supported modes
- **Kiosk** – whether the browser is running, its pid, browser, X11/Wayland, start time and
  restart count
- **Time** – NTP sync status, time zone, local time
- **Capabilities** – whether a screenshot tool is installed

Nothing else is collected: no browsing data, and screenshots only on an admin's request. Run
`python3 /opt/headsup-driver/headsup_driver.py telemetry` to see exactly what is sent.

## Troubleshooting

- **Black screen / desktop showing, no browser** – check `kiosk.log`. The kiosk only starts
  in a graphical session: make sure desktop autologin is on (`sudo raspi-config` → System →
  Boot / Auto Login → Desktop Autologin). Is Chromium installed (`command -v chromium chromium-browser`)?
- **"screen token rejected (HTTP 401)" in the agent log** – the screen's token was rotated
  or the screen deleted. Copy the current URL from the admin UI and re-run the installer
  with `--url`.
- **Browser shows "This site can't be reached"** – the kiosk waits up to 90 s for the server
  at boot and the agent reloads the browser once heartbeats succeed again. To force it,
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
- **Mouse cursor visible** – on X11 install `unclutter`; on Wayland unplug the mouse.
