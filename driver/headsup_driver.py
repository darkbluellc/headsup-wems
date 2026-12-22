#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
headsup-driver - Raspberry Pi display driver for the HeadsUp WEMS crew board.

Subcommands
  agent                 Long-running health agent (systemd service, runs as the
                        desktop user). Sends heartbeats + telemetry to the server
                        and executes the commands the server returns
                        (reload, reboot, restart_agent, screenshot, update).
  kiosk                 Launched from the desktop session's autostart. Keeps the
                        screen awake and supervises Chromium in kiosk mode.
  telemetry             Print the telemetry JSON once (debugging).
  heartbeat --once      Send one heartbeat (or print it with --dry-run).
  status                Show the agent's last heartbeat result and kiosk state.
  version               Print the version.

Python 3.9+ standard library only.
"""

import argparse
import datetime
import hashlib
import json
import logging
import logging.handlers
import os
import platform
import random
import re
import shlex
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

try:
    import fcntl  # not available on Windows; the driver only targets Linux/macOS
except ImportError:  # pragma: no cover
    fcntl = None

VERSION = "1.5.0"

DEFAULT_CONFIG_PATH = "/etc/headsup-driver.conf"
SYSTEM_STATE_DIR = "/var/lib/headsup-driver"
KIOSK_STATE_NAME = "headsup-kiosk.json"
KIOSK_RELOAD_NAME = "headsup-kiosk.reload"
KIOSK_LOCK_NAME = "headsup-kiosk.lock"
KIOSK_PATTERN_NAME = "headsup-kiosk.pattern"
# Test patterns the server's /test-pattern page draws, and how long one may stay up.
TEST_PATTERNS = ("alignment", "bars", "sharpness", "colors")
PATTERN_MAX_SECONDS = 1800
SHOT_REQUEST_NAME = "headsup-kiosk.screenshot-request"
SHOT_RESULT_NAME = "headsup-kiosk.screenshot-result"
SHOT_FILE_PREFIX = "headsup-screenshot-"
SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024
SCREENSHOT_TIMEOUT = 60
UPLOAD_TIMEOUT = 60
UPDATE_HELPER_NAME = "headsup-update"   # root-owned helper next to this file (see install.sh)
UPDATE_STATE_NAME = "update.json"
UPDATE_MAX_BYTES = 2 * 1024 * 1024
UPDATE_DOWNLOAD_TIMEOUT = 60
UPDATE_CONFIRM_SECONDS = 300            # the helper restores the old version after this long
AGENT_STATUS_NAME = "status.json"
PENDING_RESULTS_NAME = "pending-results.json"
EXECUTED_COMMANDS_NAME = "executed-commands.json"
DRIVER_ID_NAME = "driver-id"

DEFAULT_INTERVAL = 30
MIN_INTERVAL = 5
MAX_INTERVAL = 3600
BACKOFF_BASE = 5
BACKOFF_MAX = 60
UNAUTHORIZED_BACKOFF = 300
HTTP_TIMEOUT = 15
DEFAULT_RELOAD_AFTER_OUTAGE = 120
REBOOT_CMD = ["/usr/bin/systemctl", "reboot"]

USER_AGENT = "headsup-driver/%s" % VERSION

log = logging.getLogger("headsup")

# Make sure sbin tools (iw, ip, vcgencmd...) are found even from a minimal PATH.
_path = os.environ.get("PATH", "")
for _p in ("/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"):
    if _p not in _path.split(os.pathsep):
        _path = (_path + os.pathsep + _p) if _path else _p
os.environ["PATH"] = _path


# --------------------------------------------------------------------------
# Small utilities
# --------------------------------------------------------------------------

_SECRETS = set()


def add_secret(value):
    if value and len(value) >= 4:
        _SECRETS.add(value)


def mask(text):
    """Replace any registered secret (the screen token) with a masked form."""
    if not text:
        return text
    text = str(text)
    for s in sorted(_SECRETS, key=len, reverse=True):
        if s in text:
            text = text.replace(s, s[:4] + "****")
        quoted = urllib.parse.quote(s, safe="")
        if quoted != s and quoted in text:
            text = text.replace(quoted, s[:4] + "****")
    return text


class MaskingFormatter(logging.Formatter):
    def format(self, record):
        return mask(super().format(record))


def setup_logging(verbose=False, logfile=None):
    root = logging.getLogger()
    for h in list(root.handlers):
        root.removeHandler(h)
    fmt = MaskingFormatter("%(asctime)s %(levelname)-7s %(message)s", "%Y-%m-%d %H:%M:%S")
    sh = logging.StreamHandler(sys.stdout)
    sh.setFormatter(fmt)
    root.addHandler(sh)
    if logfile:
        try:
            ensure_dir(os.path.dirname(logfile), 0o700)
            fh = logging.handlers.RotatingFileHandler(logfile, maxBytes=1024 * 1024, backupCount=2)
            fh.setFormatter(fmt)
            root.addHandler(fh)
        except OSError as e:
            log.warning("Cannot write log file %s: %s", logfile, e)
    root.setLevel(logging.DEBUG if verbose else logging.INFO)


def now_utc():
    return datetime.datetime.now(datetime.timezone.utc)


def iso(dt=None):
    dt = dt or now_utc()
    return dt.isoformat(timespec="seconds").replace("+00:00", "Z")


def iso_from_epoch(ts):
    return iso(datetime.datetime.fromtimestamp(ts, datetime.timezone.utc))


def ensure_dir(path, mode=0o755):
    if path and not os.path.isdir(path):
        os.makedirs(path, mode=mode, exist_ok=True)


def read_text(path, limit=1024 * 1024):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read(limit)
    except (OSError, ValueError):
        return None


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def atomic_write(path, data, mode=0o644):
    d = os.path.dirname(path) or "."
    tmp = os.path.join(d, ".%s.%d.tmp" % (os.path.basename(path), os.getpid()))
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(data)
        f.flush()
        try:
            os.fsync(f.fileno())
        except OSError:
            pass
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def atomic_write_json(path, obj, mode=0o644):
    atomic_write(path, json.dumps(obj, indent=2, sort_keys=False) + "\n", mode)


def run(cmd, timeout=3.0):
    """Run a command; return stripped stdout, or None if missing/failed/timed out."""
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           stdin=subprocess.DEVNULL, timeout=timeout, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    if p.returncode != 0:
        return None
    return p.stdout.decode("utf-8", "replace").strip()


def pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    stat = read_text("/proc/%d/stat" % pid, 512)
    if stat:
        try:
            state = stat.rsplit(")", 1)[1].split()[0]
            if state in ("Z", "X"):
                return False
        except IndexError:
            pass
    return True


def is_writable_dir(path):
    return os.path.isdir(path) and os.access(path, os.W_OK | os.X_OK)


def home_dir():
    return os.path.expanduser("~")


def user_state_dir():
    return os.path.join(home_dir(), ".local", "state", "headsup-driver")


def user_data_dir():
    return os.path.join(home_dir(), ".local", "share", "headsup-driver")


def agent_state_dir():
    if is_writable_dir(SYSTEM_STATE_DIR):
        return SYSTEM_STATE_DIR
    d = user_state_dir()
    ensure_dir(d, 0o700)
    return d


def kiosk_dir_candidates():
    """Directories that may hold the kiosk state/reload files, in priority order."""
    out = []
    xdg = os.environ.get("XDG_RUNTIME_DIR")
    if xdg:
        out.append(xdg)
    if hasattr(os, "getuid"):
        run_user = "/run/user/%d" % os.getuid()
        if run_user not in out:
            out.append(run_user)
    out.append(user_state_dir())
    return out


def clamp_interval(value, default):
    try:
        v = int(float(value))
    except (TypeError, ValueError):
        return default
    return max(MIN_INTERVAL, min(MAX_INTERVAL, v))


# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

CONFIG_KEYS = ("SCREEN_URL", "DRIVER_NAME", "DRIVER_LOCATION", "HEARTBEAT_INTERVAL",
               "BROWSER", "BROWSER_FLAGS", "RELOAD_AFTER_OUTAGE", "ALLOW_UPDATE")


def parse_conf_file(path):
    values = {}
    with open(path, "r", encoding="utf-8") as f:
        for raw in f:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            if key.startswith("export "):
                key = key[7:].strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            values[key] = value
    return values


def parse_screen_url(url):
    """Return (base, token) from https://host[/prefix]/s/<token>."""
    parts = urllib.parse.urlsplit((url or "").strip())
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise ValueError("SCREEN_URL must be an http(s) URL")
    segs = [s for s in parts.path.split("/") if s]
    if len(segs) < 2 or segs[-2] != "s":
        raise ValueError("SCREEN_URL must look like https://host[/prefix]/s/<token>")
    token = urllib.parse.unquote(segs[-1])
    prefix = "/".join(segs[:-2])
    base = "%s://%s%s" % (parts.scheme, parts.netloc, ("/" + prefix) if prefix else "")
    return base, token


class Config(object):
    def __init__(self, path):
        self.path = path
        self.values = {}
        self.error = None
        self.mtime = None
        try:
            self.mtime = os.stat(path).st_mtime
            self.values = parse_conf_file(path)
        except FileNotFoundError:
            pass
        except PermissionError:
            self.error = "cannot read %s (permission denied)" % path
        except (OSError, UnicodeDecodeError) as e:
            self.error = "cannot read %s: %s" % (path, e)
        # HEADSUP_* environment variables override the file (handy for testing).
        for key in CONFIG_KEYS:
            env = os.environ.get("HEADSUP_" + key)
            if env is not None and env != "":
                self.values[key] = env

        self.screen_url = (self.values.get("SCREEN_URL") or "").strip()
        self.name = (self.values.get("DRIVER_NAME") or "").strip() or None
        self.location = (self.values.get("DRIVER_LOCATION") or "").strip() or None
        self.interval = clamp_interval(self.values.get("HEARTBEAT_INTERVAL"), DEFAULT_INTERVAL)
        self.browser = (self.values.get("BROWSER") or "").strip() or None
        try:
            self.browser_flags = shlex.split(self.values.get("BROWSER_FLAGS") or "")
        except ValueError:
            self.browser_flags = []
        try:
            self.reload_after_outage = max(0, int(self.values.get("RELOAD_AFTER_OUTAGE",
                                                                  DEFAULT_RELOAD_AFTER_OUTAGE)))
        except ValueError:
            self.reload_after_outage = DEFAULT_RELOAD_AFTER_OUTAGE
        self.allow_update = (self.values.get("ALLOW_UPDATE") or "yes").strip().lower() \
            not in ("no", "false", "0", "off")

        self.base = None
        self.token = None
        if not self.error:
            if not self.screen_url:
                self.error = "SCREEN_URL is not set in %s" % path
            else:
                try:
                    self.base, self.token = parse_screen_url(self.screen_url)
                    add_secret(self.token)
                except ValueError as e:
                    self.error = str(e)

    @property
    def heartbeat_url(self):
        return self.base + "/api/driver/heartbeat" if self.base else None

    def fingerprint(self):
        """Values that require a browser restart when they change."""
        return (self.screen_url, self.browser, tuple(self.browser_flags))


def config_path_from_args(args):
    return getattr(args, "config", None) or os.environ.get("HEADSUP_CONFIG") or DEFAULT_CONFIG_PATH


# --------------------------------------------------------------------------
# Driver identity
# --------------------------------------------------------------------------

def _valid_uuid(s):
    try:
        return str(uuid.UUID(s.strip())) if s else None
    except (ValueError, AttributeError):
        return None


def get_driver_id(create=True):
    primary = os.path.join(SYSTEM_STATE_DIR, DRIVER_ID_NAME)
    fallback = os.path.join(user_state_dir(), DRIVER_ID_NAME)
    for path in (primary, fallback):
        val = _valid_uuid(read_text(path, 128))
        if val:
            if path == fallback and is_writable_dir(SYSTEM_STATE_DIR):
                try:  # migrate to the system location once it exists
                    atomic_write(primary, val + "\n")
                except OSError:
                    pass
            return val
    if not create:
        return None
    new = str(uuid.uuid4())
    for path in (primary, fallback):
        try:
            d = os.path.dirname(path)
            if path == fallback:
                ensure_dir(d, 0o700)
            if is_writable_dir(d):
                atomic_write(path, new + "\n")
                log.info("Generated new driver ID %s (%s)", new, path)
                return new
        except OSError:
            continue
    log.warning("Could not persist driver ID; using ephemeral ID %s", new)
    return new


# --------------------------------------------------------------------------
# Telemetry
# --------------------------------------------------------------------------

IS_LINUX = sys.platform.startswith("linux")
IS_MAC = sys.platform == "darwin"


def t_model():
    for p in ("/proc/device-tree/model", "/sys/firmware/devicetree/base/model"):
        v = read_text(p, 256)
        if v:
            return v.replace("\x00", "").strip() or None
    v = read_text("/sys/class/dmi/id/product_name", 256)
    if v and v.strip():
        return v.strip()
    if IS_MAC:
        return run(["sysctl", "-n", "hw.model"])
    return None


def t_serial():
    v = read_text("/proc/device-tree/serial-number", 128)
    if v and v.replace("\x00", "").strip():
        return v.replace("\x00", "").strip()
    cpuinfo = read_text("/proc/cpuinfo")
    if cpuinfo:
        m = re.search(r"^Serial\s*:\s*(\S+)", cpuinfo, re.M)
        if m:
            return m.group(1)
    return None


def t_os():
    txt = read_text("/etc/os-release")
    if txt:
        m = re.search(r'^PRETTY_NAME=(.*)$', txt, re.M)
        if m:
            return m.group(1).strip().strip('"').strip("'") or None
    if IS_MAC:
        ver = platform.mac_ver()[0]
        return ("macOS " + ver) if ver else "macOS"
    return None


def t_uptime():
    txt = read_text("/proc/uptime", 128)
    if txt:
        return float(txt.split()[0])
    if IS_MAC:
        out = run(["sysctl", "-n", "kern.boottime"])
        if out:
            m = re.search(r"sec\s*=\s*(\d+)", out)
            if m:
                return max(0.0, time.time() - int(m.group(1)))
    return None


def _iface_mac(iface):
    v = read_text("/sys/class/net/%s/address" % iface, 64)
    v = v.strip() if v else None
    if v and v != "00:00:00:00:00:00":
        return v
    return None


def _keep_address(family, address, scope=None):
    if not address:
        return False
    if family == "ipv4":
        return not address.startswith("127.")
    if address == "::1" or address.lower().startswith("fe80"):
        return False
    if scope and scope not in ("global", "universe"):
        return False
    return True


def t_ips():
    out = []
    j = run(["ip", "-j", "addr", "show"])
    if j:
        for link in json.loads(j):
            iface = link.get("ifname")
            if not iface or link.get("link_type") == "loopback" or iface == "lo":
                continue
            mac = link.get("address") or _iface_mac(iface)
            if mac == "00:00:00:00:00:00":
                mac = None
            for a in link.get("addr_info") or []:
                fam = {"inet": "ipv4", "inet6": "ipv6"}.get(a.get("family"))
                if fam and _keep_address(fam, a.get("local"), a.get("scope")):
                    out.append({"iface": iface, "address": a.get("local"), "family": fam, "mac": mac})
        return out
    txt = run(["ip", "-o", "addr", "show"])
    if txt:
        for line in txt.splitlines():
            m = re.match(r"\d+:\s+(\S+)\s+(inet6?)\s+([^/\s]+)", line)
            if not m or m.group(1) == "lo":
                continue
            fam = "ipv6" if m.group(2) == "inet6" else "ipv4"
            scope = "global" if "scope global" in line else ("link" if "scope link" in line else None)
            if _keep_address(fam, m.group(3), scope):
                out.append({"iface": m.group(1), "address": m.group(3), "family": fam,
                            "mac": _iface_mac(m.group(1))})
        return out
    txt = run(["ifconfig"])  # macOS / BSD fallback
    if txt:
        iface, mac, addrs = None, None, []

        def flush():
            for fam, addr in addrs:
                out.append({"iface": iface, "address": addr, "family": fam, "mac": mac})

        for line in txt.splitlines():
            m = re.match(r"^(\S+?):\s+flags=", line)
            if m:
                if iface:
                    flush()
                iface, mac, addrs = m.group(1), None, []
                continue
            line = line.strip()
            if line.startswith("ether "):
                mac = line.split()[1]
            elif line.startswith("inet ") and iface and not iface.startswith("lo"):
                a = line.split()[1]
                if _keep_address("ipv4", a):
                    addrs.append(("ipv4", a))
            elif line.startswith("inet6 ") and iface and not iface.startswith("lo"):
                a = line.split()[1].split("%")[0]
                if _keep_address("ipv6", a):
                    addrs.append(("ipv6", a))
        if iface:
            flush()
        return out
    # Last resort: the address used to reach the internet.
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("192.0.2.1", 9))
        return [{"iface": None, "address": s.getsockname()[0], "family": "ipv4", "mac": None}]
    finally:
        s.close()


def t_gateway():
    j = run(["ip", "-j", "route", "show", "default"])
    if j:
        for r in json.loads(j):
            if r.get("gateway"):
                return r["gateway"]
    txt = run(["ip", "route", "show", "default"])
    if txt:
        m = re.search(r"\bvia\s+(\S+)", txt)
        if m:
            return m.group(1)
    rt = read_text("/proc/net/route")
    if rt:
        for line in rt.splitlines()[1:]:
            f = line.split()
            if len(f) > 3 and f[1] == "00000000" and int(f[3], 16) & 2:
                return socket.inet_ntoa(struct.pack("<L", int(f[2], 16)))
    if IS_MAC:
        txt = run(["route", "-n", "get", "default"])
        if txt:
            m = re.search(r"gateway:\s*(\S+)", txt)
            if m:
                return m.group(1)
    return None


def _wireless_ifaces():
    found = []
    try:
        for iface in sorted(os.listdir("/sys/class/net")):
            if os.path.isdir("/sys/class/net/%s/wireless" % iface) or \
                    os.path.exists("/sys/class/net/%s/phy80211" % iface):
                found.append(iface)
    except OSError:
        pass
    pnw = read_text("/proc/net/wireless")
    if pnw:
        for line in pnw.splitlines()[2:]:
            name = line.split(":", 1)[0].strip()
            if name and name not in found:
                found.append(name)
    return found


def _proc_net_wireless(iface):
    pnw = read_text("/proc/net/wireless")
    if not pnw:
        return None, None
    for line in pnw.splitlines()[2:]:
        if line.split(":", 1)[0].strip() == iface:
            f = line.split(":", 1)[1].split()
            try:
                link = float(f[1].rstrip("."))
                level = float(f[2].rstrip("."))
            except (IndexError, ValueError):
                return None, None
            return link, level
    return None, None


def t_wifi():
    ifaces = _wireless_ifaces()
    if not ifaces:
        return None
    best = None
    for iface in ifaces:
        info = {"iface": iface, "ssid": None, "signalDbm": None, "quality": None,
                "bitrateMbps": None, "frequencyMhz": None}
        out = run(["iw", "dev", iface, "link"])
        if out and not out.startswith("Not connected"):
            m = re.search(r"^\s*SSID:\s*(.+)$", out, re.M)
            if m:
                info["ssid"] = m.group(1).strip()
            m = re.search(r"^\s*freq:\s*([\d.]+)", out, re.M)
            if m:
                info["frequencyMhz"] = int(float(m.group(1)))
            m = re.search(r"^\s*signal:\s*(-?\d+)", out, re.M)
            if m:
                info["signalDbm"] = int(m.group(1))
            m = re.search(r"^\s*tx bitrate:\s*([\d.]+)", out, re.M)
            if m:
                info["bitrateMbps"] = float(m.group(1))
        link, level = _proc_net_wireless(iface)
        if info["signalDbm"] is None and level is not None and -150 < level < 0:
            info["signalDbm"] = int(level)
        if link is not None and link > 0:
            info["quality"] = int(round(min(100.0, link / 70.0 * 100.0)))
        elif info["signalDbm"] is not None:
            info["quality"] = max(0, min(100, 2 * (info["signalDbm"] + 100)))
        if info["ssid"] is None and (info["signalDbm"] is not None or link):
            ssid = run(["iwgetid", "-r", iface])
            if ssid:
                info["ssid"] = ssid
        if best is None or (info["ssid"] and not best["ssid"]):
            best = info
    return best


def t_cpu():
    temp = None
    zones = []
    try:
        zones = sorted(d for d in os.listdir("/sys/class/thermal") if d.startswith("thermal_zone"))
    except OSError:
        pass
    ordered = []
    for z in zones:
        ztype = (read_text("/sys/class/thermal/%s/type" % z, 64) or "").strip().lower()
        (ordered.insert(0, z) if "cpu" in ztype or "soc" in ztype else ordered.append(z))
    for z in ordered:
        v = read_text("/sys/class/thermal/%s/temp" % z, 64)
        try:
            temp = round(int(v.strip()) / 1000.0, 1)
            break
        except (AttributeError, ValueError):
            continue
    if temp is None:
        out = run(["vcgencmd", "measure_temp"])
        if out:
            m = re.search(r"temp=([\d.]+)", out)
            if m:
                temp = float(m.group(1))
    try:
        l1, l5, l15 = os.getloadavg()
        loads = (round(l1, 2), round(l5, 2), round(l15, 2))
    except (OSError, AttributeError):
        loads = (None, None, None)
    return {"tempC": temp, "load1": loads[0], "load5": loads[1], "load15": loads[2],
            "count": os.cpu_count()}


def t_memory():
    mi = read_text("/proc/meminfo")
    if mi:
        vals = {}
        for line in mi.splitlines():
            m = re.match(r"(\w+):\s+(\d+)", line)
            if m:
                vals[m.group(1)] = int(m.group(2))
        total = vals.get("MemTotal")
        avail = vals.get("MemAvailable")
        if avail is None and total is not None:
            avail = vals.get("MemFree", 0) + vals.get("Buffers", 0) + vals.get("Cached", 0)
        return {"totalMb": total // 1024 if total is not None else None,
                "availableMb": avail // 1024 if avail is not None else None}
    if IS_MAC:
        total = run(["sysctl", "-n", "hw.memsize"])
        avail = None
        vm = run(["vm_stat"])
        if vm:
            m = re.search(r"page size of (\d+) bytes", vm)
            page = int(m.group(1)) if m else 4096
            pages = 0
            for key in ("Pages free", "Pages inactive", "Pages speculative", "Pages purgeable"):
                m = re.search(r"^%s:\s+(\d+)" % key, vm, re.M)
                if m:
                    pages += int(m.group(1))
            avail = pages * page // (1024 * 1024)
        return {"totalMb": int(total) // (1024 * 1024) if total else None, "availableMb": avail}
    return None


def t_disk():
    st = os.statvfs("/")
    gb = 1024.0 ** 3
    return {"totalGb": round(st.f_blocks * st.f_frsize / gb, 1),
            "freeGb": round(st.f_bavail * st.f_frsize / gb, 1)}


def t_throttled():
    out = run(["vcgencmd", "get_throttled"])
    if not out:
        return None
    m = re.search(r"throttled=(0x[0-9a-fA-F]+)", out)
    if not m:
        return None
    v = int(m.group(1), 16)
    return {
        "raw": m.group(1),
        "undervoltageNow": bool(v & (1 << 0)),
        "freqCappedNow": bool(v & (1 << 1)),
        "throttledNow": bool(v & (1 << 2)),
        "softTempLimitNow": bool(v & (1 << 3)),
        "undervoltageOccurred": bool(v & (1 << 16)),
        "freqCappedOccurred": bool(v & (1 << 17)),
        "throttledOccurred": bool(v & (1 << 18)),
        "softTempLimitOccurred": bool(v & (1 << 19)),
    }


# The makers of TVs and monitors likely to hang on a station wall, by the three-letter
# code a display reports about itself. One not listed here is reported by its code.
DISPLAY_MAKERS = {
    "ACI": "ASUS", "ACR": "Acer", "AOC": "AOC", "APP": "Apple", "AUS": "ASUS", "BNQ": "BenQ",
    "DEL": "Dell", "ENC": "Eizo", "GBT": "Gigabyte", "GSM": "LG", "HEC": "Hisense",
    "HPN": "HP", "HWP": "HP", "IVM": "Iiyama", "LEN": "Lenovo", "MEI": "Panasonic",
    "MSI": "MSI", "NEC": "NEC", "PHL": "Philips", "PIO": "Pioneer", "SAM": "Samsung",
    "SHP": "Sharp", "SNY": "Sony", "SPT": "Sceptre", "TCL": "TCL", "TSB": "Toshiba",
    "VIZ": "Vizio", "VSC": "ViewSonic", "XMI": "Xiaomi",
}
EDID_HEADER = b"\x00\xff\xff\xff\xff\xff\xff\x00"


def parse_edid(data):
    """What a display says about itself (EDID): maker, model, size. None if unreadable.

    Sizes are as the display reports them; some TVs report a nominal size, or none."""
    if not data or len(data) < 128 or data[:8] != EDID_HEADER:
        return None
    word = (data[8] << 8) | data[9]
    code = "".join(chr(64 + ((word >> shift) & 0x1F)) for shift in (10, 5, 0))
    if not re.match(r"^[A-Z]{3}$", code):
        code = None
    info = {
        "makerId": code,
        "maker": DISPLAY_MAKERS.get(code) if code else None,
        "model": None,
        "productCode": "%04X" % (data[10] | (data[11] << 8)),
        "serial": None,
        "year": (1990 + data[17]) if 0 < data[17] < 255 else None,
        "widthCm": None, "heightCm": None, "diagonalIn": None,
        "native": None,
    }
    width_mm, height_mm = data[21] * 10, data[22] * 10
    for off in (54, 72, 90, 108):
        d = data[off:off + 18]
        if d[0] or d[1]:
            # A detailed timing: the first is the display's own resolution, and it
            # carries the picture size in millimetres.
            if info["native"] is None:
                h_active = d[2] | ((d[4] & 0xF0) << 4)
                v_active = d[5] | ((d[7] & 0xF0) << 4)
                if h_active and v_active:
                    info["native"] = "%dx%d" % (h_active, v_active)
                if not (width_mm and height_mm):
                    w = d[12] | ((d[14] & 0xF0) << 4)
                    h = d[13] | ((d[14] & 0x0F) << 8)
                    if w and h:
                        width_mm, height_mm = w, h
            continue
        if d[3] in (0xFC, 0xFF):
            text = d[5:18].split(b"\n")[0].decode("ascii", "replace").strip()
            text = "".join(ch for ch in text if 32 <= ord(ch) < 127).strip() or None
            if d[3] == 0xFC:
                info["model"] = text
            else:
                info["serial"] = text
    if width_mm and height_mm:
        info["widthCm"] = round(width_mm / 10.0, 1)
        info["heightCm"] = round(height_mm / 10.0, 1)
        info["diagonalIn"] = int(round(((width_mm ** 2 + height_mm ** 2) ** 0.5) / 25.4))
    return info


def read_bytes(path, limit=4096):
    try:
        with open(path, "rb") as fh:
            return fh.read(limit)
    except (OSError, ValueError):
        return None


def t_display():
    base = "/sys/class/drm"
    if not os.path.isdir(base):
        return None
    connectors = []
    for entry in sorted(os.listdir(base)):
        m = re.match(r"card\d+-(.+)$", entry)
        if not m or m.group(1).startswith("Writeback"):
            continue
        status = read_text(os.path.join(base, entry, "status"), 64)
        if status is None:
            continue
        modes = []
        for line in (read_text(os.path.join(base, entry, "modes"), 65536) or "").splitlines():
            line = line.strip()
            if line and line not in modes:
                modes.append(line)
        connected = status.strip() == "connected"
        connectors.append({"name": m.group(1), "status": status.strip(), "modes": modes,
                           "monitor": parse_edid(read_bytes(os.path.join(base, entry, "edid")))
                           if connected else None})
    # The display in use: the first connected one that says what it is.
    monitor = next((c["monitor"] for c in connectors if c["monitor"]), None)
    return {"connectors": connectors, "monitor": monitor,
            "anyConnected": any(c["status"] == "connected" for c in connectors)}


def find_kiosk_state():
    """Return (state_dict, path) for the freshest kiosk state file, or (None, None)."""
    best, best_path, best_mtime = None, None, -1.0
    for d in kiosk_dir_candidates():
        p = os.path.join(d, KIOSK_STATE_NAME)
        try:
            mt = os.stat(p).st_mtime
        except OSError:
            continue
        data = read_json(p)
        if isinstance(data, dict) and mt > best_mtime:
            best, best_path, best_mtime = data, p, mt
    return best, best_path


def t_kiosk():
    st, _ = find_kiosk_state()
    if not st:
        return {"running": False, "pid": None, "browser": None, "sessionType": None,
                "startedAt": None, "restarts": None}
    pid = st.get("pid")
    supervisor_alive = pid_alive(st.get("supervisorPid"))
    running = bool(supervisor_alive and pid_alive(pid))
    pattern = st.get("pattern") if running else None
    if not (isinstance(pattern, dict) and pattern.get("until", 0) > time.time()):
        pattern = None
    return {"running": running, "pid": pid if running else None, "browser": st.get("browser"),
            "sessionType": st.get("sessionType"), "startedAt": st.get("startedAt"),
            "restarts": st.get("restarts"), "version": st.get("version"),
            # The test pattern on the display instead of the board, if any.
            "pattern": pattern}


def t_time():
    ntp, tz = None, None
    out = run(["timedatectl", "show"])
    if out:
        for line in out.splitlines():
            k, _, v = line.partition("=")
            if k == "NTPSynchronized":
                ntp = v.strip() == "yes"
            elif k == "Timezone" and v.strip():
                tz = v.strip()
    if tz is None:
        v = read_text("/etc/timezone", 128)
        if v and v.strip():
            tz = v.strip()
    if tz is None:
        try:
            target = os.path.realpath("/etc/localtime")
            m = re.search(r"zoneinfo/(.+)$", target)
            if m:
                tz = m.group(1)
        except OSError:
            pass
    return {"ntpSynced": ntp, "timezone": tz,
            "localTime": datetime.datetime.now().astimezone().isoformat(timespec="seconds")}


def t_capabilities():
    st, _ = find_kiosk_state()
    session = st.get("sessionType") if isinstance(st, dict) else None
    return {"screenshot": find_screenshot_tool(session) is not None,
            # Test patterns need the on-screen half to be a version that knows them.
            "pattern": bool(isinstance(st, dict) and st.get("patterns")
                            and pid_alive(st.get("supervisorPid")))}


# --------------------------------------------------------------------------
# Screenshots
# --------------------------------------------------------------------------

def find_screenshot_tool(session):
    """Return the capture tool name usable for this session type, or None.

    Wayland: grim (wlroots screencopy: wayfire, labwc). X11: scrot, else ImageMagick
    `import`. With an unknown session any of them counts (used for telemetry only).
    """
    wayland, x11 = ["grim"], ["scrot", "import"]
    names = wayland if session == "wayland" else x11 if session == "x11" else wayland + x11
    for name in names:
        if shutil.which(name):
            return name
    return None


def screenshot_attempts(tool, base_path):
    """Capture commands to try in order, each smaller than the last: (argv, path)."""
    if tool == "grim":
        specs = [([], 80), (["-s", "0.5"], 70), (["-s", "0.5"], 40), (["-s", "0.25"], 40)]
        return [(["grim"] + scale + ["-t", "jpeg", "-q", str(q), "%s-%d.jpg" % (base_path, i)],
                 "%s-%d.jpg" % (base_path, i)) for i, (scale, q) in enumerate(specs)]
    if tool == "scrot":
        return [(["scrot", "-q", str(q), "%s-%d.jpg" % (base_path, i)], "%s-%d.jpg" % (base_path, i))
                for i, q in enumerate((80, 50, 25))]
    if tool == "import":
        specs = [([], 80), (["-resize", "50%"], 70), (["-resize", "50%"], 40), (["-resize", "25%"], 40)]
        return [(["import", "-window", "root"] + resize + ["-quality", str(q), "%s-%d.jpg" % (base_path, i)],
                 "%s-%d.jpg" % (base_path, i)) for i, (resize, q) in enumerate(specs)]
    return []


def image_info(data):
    """Sniff (mime, width, height) from JPEG/PNG bytes; width/height may be None."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        w, h = struct.unpack(">II", data[16:24])
        return "image/png", w, h
    if data[:2] == b"\xff\xd8":
        i, n = 2, len(data)
        while i + 9 < n:
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            if marker == 0xFF:
                i += 1
                continue
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                i += 2
                continue
            seglen = struct.unpack(">H", data[i + 2:i + 4])[0]
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                h, w = struct.unpack(">HH", data[i + 5:i + 9])
                return "image/jpeg", w, h
            if marker == 0xDA:  # start of scan: no frame header found before it
                break
            i += 2 + seglen
        return "image/jpeg", None, None
    return None, None, None


def capture_screenshot(session, directory, max_bytes=SCREENSHOT_MAX_BYTES):
    """Capture the display (must run inside the graphical session).

    Returns a dict: {"ok", "path", "tool", "error"}. Retries at lower quality/scale until
    the file fits in max_bytes.
    """
    tool = find_screenshot_tool(session)
    if not tool:
        hint = "grim" if session == "wayland" else "scrot"
        return {"ok": False, "error": "no screenshot tool installed (install %s)" % hint}
    base = os.path.join(directory, SHOT_FILE_PREFIX + uuid.uuid4().hex[:12])
    last_error = None
    for argv, path in screenshot_attempts(tool, base):
        try:
            p = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, timeout=20, check=False)
        except (OSError, subprocess.SubprocessError) as e:
            last_error = "capture failed: %s" % e
            break
        if p.returncode != 0 or not os.path.exists(path):
            out = p.stdout.decode("utf-8", "replace").strip().splitlines()
            last_error = "capture failed: %s exited %d%s" % (tool, p.returncode,
                                                             (": " + out[-1][:200]) if out else "")
            _unlink(path)
            break
        size = os.path.getsize(path)
        if 0 < size <= max_bytes:
            os.chmod(path, 0o600)
            return {"ok": True, "path": path, "tool": tool}
        _unlink(path)
        last_error = ("capture failed: empty image" if size == 0 else
                      "screenshot still larger than %d MB at the lowest quality" % (max_bytes // (1024 * 1024)))
        if size == 0:
            break
        log.info("Screenshot was %d KB (limit %d KB); retrying smaller", size // 1024, max_bytes // 1024)
    return {"ok": False, "error": last_error or "capture failed", "tool": tool}


def _unlink(path):
    try:
        os.unlink(path)
    except (OSError, TypeError):
        pass


def request_kiosk_screenshot(timeout=SCREENSHOT_TIMEOUT):
    """Ask the kiosk (inside the desktop session) to capture the screen.

    Returns (ok, message, image_bytes or None).
    """
    st, path = find_kiosk_state()
    if not st or not pid_alive(st.get("supervisorPid")):
        return False, "kiosk not running", None
    if "screenshotTool" not in st:  # kiosk process started by a pre-1.1.0 driver
        return False, "kiosk is running an older driver version; reboot the Pi to enable screenshots", None
    d = os.path.dirname(path)
    req_id = uuid.uuid4().hex
    result_path = os.path.join(d, SHOT_RESULT_NAME)
    _unlink(result_path)
    try:
        atomic_write_json(os.path.join(d, SHOT_REQUEST_NAME),
                          {"id": req_id, "maxBytes": SCREENSHOT_MAX_BYTES, "requestedAt": iso()}, 0o600)
    except OSError as e:
        return False, "could not write screenshot request: %s" % e, None
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        time.sleep(0.5)
        res = read_json(result_path)
        if not isinstance(res, dict) or res.get("id") != req_id:
            continue
        _unlink(result_path)
        if not res.get("ok"):
            return False, res.get("error") or "capture failed", None
        img = res.get("path") or ""
        # Only read files the kiosk created in its own directory.
        if os.path.dirname(img) != d or not os.path.basename(img).startswith(SHOT_FILE_PREFIX):
            return False, "capture failed: unexpected screenshot path", None
        try:
            with open(img, "rb") as f:
                data = f.read(SCREENSHOT_MAX_BYTES + 1)
        except OSError as e:
            return False, "capture failed: cannot read screenshot: %s" % e, None
        finally:
            _unlink(img)
        return True, "captured with %s" % res.get("tool"), data
    _unlink(os.path.join(d, SHOT_REQUEST_NAME))
    return False, "kiosk did not return a screenshot within %ds" % int(timeout), None


def upload_screenshot(cfg, driver_id, command_id, data, mime):
    """POST raw image bytes. Returns (ok, error message or None)."""
    req = urllib.request.Request(cfg.base + "/api/driver/screenshot", data=data, method="POST", headers={
        "Authorization": "Bearer " + cfg.token,
        "Content-Type": mime,
        "X-Driver-Id": driver_id,
        "X-Command-Id": str(command_id),
        "User-Agent": USER_AGENT,
    })
    try:
        with urllib.request.urlopen(req, timeout=UPLOAD_TIMEOUT) as resp:
            resp.read(65536)
            return True, None
    except urllib.error.HTTPError as e:
        hint = {401: " (screen token rejected)", 404: " (server does not know this driver)",
                413: " (image too large)", 415: " (unsupported image type)"}.get(e.code, "")
        return False, "upload failed: HTTP %d%s" % (e.code, hint)
    except (urllib.error.URLError, OSError, ValueError) as e:
        return False, "upload failed: %s" % getattr(e, "reason", e)


def take_and_upload_screenshot(cfg, driver_id, command_id):
    """Full screenshot command: capture via the kiosk, upload. Returns (ok, message)."""
    ok, msg, data = request_kiosk_screenshot()
    if not ok:
        return False, msg
    if len(data) > SCREENSHOT_MAX_BYTES:
        return False, "screenshot larger than 5 MB; not uploaded"
    mime, w, h = image_info(data)
    if mime is None:
        return False, "capture failed: tool produced an unrecognised image format"
    ok, err = upload_screenshot(cfg, driver_id, command_id, data, mime)
    if not ok:
        return False, err
    dims = ("%dx%d " % (w, h)) if w and h else ""
    return True, "screenshot uploaded (%s%s, %d KB)" % (dims, mime.split("/")[1],
                                                        max(1, (len(data) + 512) // 1024))


AGENT_STARTED = None  # (monotonic seconds, ISO time) once the agent is running


def collect_telemetry(latency_ms=None):
    t = {}

    def put(key, fn):
        try:
            t[key] = fn()
        except Exception as e:  # one broken collector must never break the heartbeat
            log.debug("telemetry %s failed: %s", key, e)
            t[key] = None

    put("hostname", socket.gethostname)
    put("model", t_model)
    put("serial", t_serial)
    put("os", t_os)
    put("kernel", platform.release)
    put("arch", platform.machine)
    put("uptimeSec", t_uptime)
    if isinstance(t.get("uptimeSec"), float):
        up = t["uptimeSec"]
        t["uptimeSec"] = int(up)
        try:
            t["bootTime"] = iso_from_epoch(time.time() - up)
        except (OverflowError, OSError, ValueError):
            t["bootTime"] = None
    else:
        t["bootTime"] = None
    put("ips", t_ips)
    put("defaultGateway", t_gateway)
    put("wifi", t_wifi)
    put("cpu", t_cpu)
    put("memory", t_memory)
    put("disk", t_disk)
    put("throttled", t_throttled)
    put("display", t_display)
    put("kiosk", t_kiosk)
    put("time", t_time)
    t["network"] = {"serverLatencyMs": round(latency_ms, 1) if latency_ms is not None else None}
    put("capabilities", t_capabilities)
    t["agentVersion"] = VERSION
    # How long this driver program has been running (the Pi's own uptime is uptimeSec).
    if AGENT_STARTED is not None:
        t["driver"] = {"uptimeSec": int(time.monotonic() - AGENT_STARTED[0]), "startedAt": AGENT_STARTED[1]}
    return t


# --------------------------------------------------------------------------
# Self-update
#
# On an "update" command the agent downloads this program again from the server
# it already reports to, checks it against the SHA-256 the command carried, makes
# sure it runs on this Pi, and hands it to the root-owned helper (headsup-update),
# which swaps the file and starts a timer. The agent then restarts into the new
# version; once that version has reached the server it confirms the update. If it
# never does, the helper puts the previous version back.
# --------------------------------------------------------------------------

def driver_path():
    return os.path.realpath(__file__)


def update_helper():
    return os.path.join(os.path.dirname(driver_path()), UPDATE_HELPER_NAME)


def file_sha256(path):
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(65536), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


_SELF_SHA = []


def self_sha256():
    """Checksum of the program this process was started from (read once)."""
    if not _SELF_SHA:
        _SELF_SHA.append(file_sha256(driver_path()))
    return _SELF_SHA[0]


def _is_loopback(host):
    return host in ("localhost", "127.0.0.1", "::1") or (host or "").endswith(".localhost")


_SUDO_UPDATE = {"at": None, "ok": False}


def sudo_allows_update(max_age=600):
    """True if this user may run the update helper with passwordless sudo (cached)."""
    now = time.monotonic()
    if _SUDO_UPDATE["at"] is None or now - _SUDO_UPDATE["at"] > max_age:
        ok = False
        if shutil.which("sudo"):
            try:
                p = subprocess.run(["sudo", "-n", "-l", update_helper(), "apply"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   stdin=subprocess.DEVNULL, timeout=10, check=False)
                ok = p.returncode == 0
            except (OSError, subprocess.SubprocessError):
                ok = False
        _SUDO_UPDATE.update(at=now, ok=ok)
    return _SUDO_UPDATE["ok"]


def update_blocker(cfg):
    """Why this Pi cannot update its own driver, or None if it can."""
    if not cfg.allow_update:
        return "remote updates are turned off on this Pi (ALLOW_UPDATE=no)"
    parts = urllib.parse.urlsplit(cfg.base or "")
    if parts.scheme != "https" and not _is_loopback(parts.hostname):
        return "the server address is not HTTPS, so a download could not be trusted"
    helper = update_helper()
    if not (os.path.isfile(helper) and os.access(helper, os.X_OK)):
        return "the update helper is not installed (run the install command again)"
    if not sudo_allows_update():
        return "the update helper is not allowed to run (run the install command again)"
    return None


def download_update(cfg, expect_sha):
    """Fetch the server's copy of this program. Returns (bytes or None, error or None)."""
    url = cfg.base + "/driver/headsup_driver.py"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Cache-Control": "no-cache"})
    try:
        with urllib.request.urlopen(req, timeout=UPDATE_DOWNLOAD_TIMEOUT) as resp:
            data = resp.read(UPDATE_MAX_BYTES + 1)
    except urllib.error.HTTPError as e:
        return None, "download failed: HTTP %d" % e.code
    except (urllib.error.URLError, OSError, ValueError) as e:
        return None, "download failed: %s" % getattr(e, "reason", e)
    if len(data) > UPDATE_MAX_BYTES:
        return None, "download is larger than %d KB; refusing it" % (UPDATE_MAX_BYTES // 1024)
    got = hashlib.sha256(data).hexdigest()
    if got != expect_sha:
        return None, ("the downloaded file does not match the checksum the server gave "
                      "(got %s..., expected %s...); nothing was changed" % (got[:12], expect_sha[:12]))
    return data, None


def try_new_version(path):
    """Run the downloaded program's "version" command. Returns (version or None, error)."""
    try:
        p = subprocess.run([sys.executable, path, "version"], stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, timeout=30, check=False)
    except (OSError, subprocess.SubprocessError) as e:
        return None, "could not run the new version: %s" % e
    out = p.stdout.decode("utf-8", "replace").strip()
    if p.returncode != 0 or not out or len(out) > 40 or "\n" in out:
        err = p.stderr.decode("utf-8", "replace").strip().splitlines()
        return None, "the new version does not run on this Pi%s" % ((": " + err[-1][:200]) if err else "")
    return out, None


def run_update_helper(action, stdin=None, timeout=90):
    """Run the root helper through sudo. Returns (ok, last line of its output)."""
    try:
        p = subprocess.run(["sudo", "-n", update_helper(), action],
                           stdin=stdin if stdin is not None else subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout, check=False)
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    lines = p.stdout.decode("utf-8", "replace").strip().splitlines()
    return p.returncode == 0, (lines[-1][:300] if lines else "")


# --------------------------------------------------------------------------
# Heartbeat transport
# --------------------------------------------------------------------------

def build_heartbeat(cfg, driver_id, results, latency_ms):
    telemetry = collect_telemetry(latency_ms)
    caps = telemetry.get("capabilities")
    if not isinstance(caps, dict):
        caps = telemetry["capabilities"] = {}
    try:
        blocked = update_blocker(cfg)
        caps["update"] = blocked is None
        if blocked:
            caps["updateBlocked"] = blocked
        telemetry["driverSha256"] = self_sha256()
    except Exception as e:  # never let this break the heartbeat
        log.debug("update capability check failed: %s", e)
        caps["update"] = False
    return {
        "driverId": driver_id,
        "version": VERSION,
        "suggestedName": cfg.name or socket.gethostname(),
        "suggestedLocation": cfg.location,
        "commandResults": results,
        "telemetry": telemetry,
    }


def post_heartbeat(cfg, body):
    """Return (status or None, parsed JSON or None, rtt_ms, error text or None)."""
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(cfg.heartbeat_url, data=data, method="POST", headers={
        "Authorization": "Bearer " + cfg.token,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    })
    start = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
            raw = resp.read(1024 * 1024)
            rtt = (time.monotonic() - start) * 1000.0
            status = resp.status
    except urllib.error.HTTPError as e:
        rtt = (time.monotonic() - start) * 1000.0
        try:
            detail = e.read(2048).decode("utf-8", "replace").strip()
        except Exception:
            detail = ""
        return e.code, None, rtt, "HTTP %d %s%s" % (e.code, e.reason, (": " + detail[:300]) if detail else "")
    except (urllib.error.URLError, OSError, ValueError) as e:
        reason = getattr(e, "reason", e)
        return None, None, None, "%s: %s" % (type(e).__name__, reason)
    try:
        parsed = json.loads(raw.decode("utf-8")) if raw else {}
    except ValueError:
        return status, None, rtt, "HTTP %d with invalid JSON body" % status
    return status, parsed, rtt, None


# --------------------------------------------------------------------------
# Kiosk <-> agent reload protocol
# --------------------------------------------------------------------------

def request_kiosk_reload(reason, timeout=45.0, restart_supervisor=False):
    """Ask the kiosk supervisor to restart the browser. Returns (ok, message).

    With restart_supervisor the supervisor also starts itself again from the program
    on disk (used after an update, so the on-screen half runs the new version too)."""
    st, path = find_kiosk_state()
    if not st or not pid_alive(st.get("supervisorPid")):
        return False, "kiosk is not running (no live kiosk supervisor found)"
    req_id = uuid.uuid4().hex
    req_path = os.path.join(os.path.dirname(path), KIOSK_RELOAD_NAME)
    try:
        atomic_write_json(req_path, {"id": req_id, "reason": reason, "requestedAt": iso(),
                                     "restartSupervisor": bool(restart_supervisor)}, 0o600)
    except OSError as e:
        return False, "could not write reload request: %s" % e
    try:
        os.kill(st["supervisorPid"], signal.SIGUSR1)
    except (OSError, TypeError):
        pass  # the kiosk also polls the request file
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        time.sleep(0.5)
        cur = read_json(path)
        if isinstance(cur, dict) and cur.get("lastReloadId") == req_id:
            if pid_alive(cur.get("pid")):
                return True, "browser restarted"
            return False, "kiosk acknowledged reload but browser is not running"
    return False, "kiosk did not acknowledge the reload within %ds" % int(timeout)


def read_pattern(path):
    """The test pattern asked for in `path`, or None if there is none or its time is up."""
    p = read_json(path) if path else None
    if not isinstance(p, dict) or p.get("pattern") not in TEST_PATTERNS:
        return None
    try:
        until = float(p.get("until"))
    except (TypeError, ValueError):
        return None
    # Never trust a time further ahead than a pattern may last (a clock that jumped).
    if not (time.time() < until <= time.time() + PATTERN_MAX_SECONDS + 60):
        return None
    return {"id": str(p.get("id") or ""), "pattern": p["pattern"], "until": int(until)}


def set_kiosk_pattern(pattern, seconds, request_id):
    """Put a test pattern on the display for a while, or ("off") go back to the board.
    Returns (ok, message)."""
    st, path = find_kiosk_state()
    if not st or not pid_alive(st.get("supervisorPid")):
        return False, "kiosk is not running (no live kiosk supervisor found)"
    if not st.get("patterns"):
        return False, "the on-screen part of the driver is too old for test patterns; restart the browser"
    pattern_path = os.path.join(os.path.dirname(path), KIOSK_PATTERN_NAME)
    if pattern == "off":
        showing = read_pattern(pattern_path) or st.get("pattern")
        _unlink(pattern_path)
        if not showing:
            return True, "no test pattern was showing"
        ok, msg = request_kiosk_reload("test pattern off (%s)" % request_id)
        return ok, "back to the board" if ok else msg
    if pattern not in TEST_PATTERNS:
        return False, "unknown test pattern: %s (update the driver)" % pattern
    try:
        seconds = max(30, min(PATTERN_MAX_SECONDS, int(seconds or 300)))
    except (TypeError, ValueError):
        seconds = 300
    try:
        atomic_write_json(pattern_path, {"id": str(request_id), "pattern": pattern,
                                         "until": int(time.time()) + seconds, "setAt": iso()}, 0o600)
    except OSError as e:
        return False, "could not write the test pattern request: %s" % e
    ok, msg = request_kiosk_reload("test pattern %s (%s)" % (pattern, request_id))
    if not ok:
        _unlink(pattern_path)
        return False, msg
    cur = read_json(path) or {}
    if not (isinstance(cur.get("pattern"), dict) and cur["pattern"].get("id") == str(request_id)):
        return False, "the server could not be reached from the browser, so the board was left up"
    minutes = seconds / 60.0
    return True, "showing the %s pattern for %s" % (pattern, ("%d min" % minutes) if seconds >= 60 else ("%d s" % seconds))


# --------------------------------------------------------------------------
# Agent
# --------------------------------------------------------------------------

class Agent(object):
    def __init__(self, config_path):
        self.config_path = config_path
        self.stop_event = threading.Event()
        self.exit_code = 0
        self.state_dir = agent_state_dir()
        self.pending_path = os.path.join(self.state_dir, PENDING_RESULTS_NAME)
        self.executed_path = os.path.join(self.state_dir, EXECUTED_COMMANDS_NAME)
        self.status_path = os.path.join(self.state_dir, AGENT_STATUS_NAME)
        self.update_path = os.path.join(self.state_dir, UPDATE_STATE_NAME)
        self.update_to_confirm = None
        self.report_soon = False
        pending = read_json(self.pending_path, [])
        self.pending = pending if isinstance(pending, list) else []
        executed = read_json(self.executed_path, [])
        self.executed = [str(x) for x in executed] if isinstance(executed, list) else []
        self.last_rtt = None
        self.server_interval = None
        self.failures = 0
        self.outage_since = None
        self.last_error = None
        self.last_ok_log = 0.0
        self.auto_reloaded_for = None
        self.driver = None
        self.started_at = iso()
        global AGENT_STARTED
        AGENT_STARTED = (time.monotonic(), self.started_at)
        self.status = {}

    # -- persistence ---------------------------------------------------
    def _save_pending(self):
        try:
            atomic_write_json(self.pending_path, self.pending, 0o600)
        except OSError as e:
            log.warning("Could not persist pending command results: %s", e)

    def _mark_executed(self, cid):
        self.executed.append(str(cid))
        self.executed = self.executed[-200:]
        try:
            atomic_write_json(self.executed_path, self.executed, 0o600)
        except OSError as e:
            log.warning("Could not persist executed command IDs: %s", e)

    def _add_result(self, cid, ok, message):
        self.pending.append({"id": cid, "ok": bool(ok), "message": str(message)[:500]})
        self._save_pending()
        log.info("Command %s -> %s: %s", cid, "ok" if ok else "FAILED", message)

    def _write_status(self, result, error=None):
        s = {
            "pid": os.getpid(),
            "version": VERSION,
            "agentStartedAt": self.started_at,
            "lastAttemptAt": iso(),
            "lastAttemptEpoch": time.time(),
            "lastResult": result,
            "lastError": error,
            "consecutiveFailures": self.failures,
            "intervalSeconds": self.server_interval,
            "serverLatencyMs": round(self.last_rtt, 1) if self.last_rtt is not None else None,
            "driver": self.driver,
            "pendingResults": len(self.pending),
        }
        if result == "ok":
            s["lastSuccessAt"] = s["lastAttemptAt"]
        else:
            s["lastSuccessAt"] = self.status.get("lastSuccessAt")
        self.status = s
        try:
            atomic_write_json(self.status_path, s, 0o644)
        except OSError:
            pass

    # -- main loop -----------------------------------------------------
    def run(self):
        signal.signal(signal.SIGTERM, lambda *_: self.stop_event.set())
        signal.signal(signal.SIGINT, lambda *_: self.stop_event.set())
        log.info("headsup-driver agent %s starting (pid %d, state dir %s)",
                 VERSION, os.getpid(), self.state_dir)
        if self.pending:
            log.info("%d command result(s) pending from a previous run", len(self.pending))
        self._resume_update()
        while not self.stop_event.is_set():
            try:
                delay = self.tick()
            except Exception:
                log.exception("Unexpected error in agent loop; retrying in 30s")
                delay = 30
            if self.stop_event.is_set():
                break
            self.stop_event.wait(delay)
        log.info("Agent stopping (exit code %d)", self.exit_code)
        return self.exit_code

    def tick(self):
        cfg = Config(self.config_path)
        if cfg.error:
            if cfg.error != self.last_error:
                log.error("Configuration problem: %s. Will re-check every 60s.", cfg.error)
            self.last_error = cfg.error
            self._write_status("config_error", cfg.error)
            return 60

        driver_id = get_driver_id()
        sent = list(self.pending)
        body = build_heartbeat(cfg, driver_id, sent, self.last_rtt)
        status, data, rtt, err = post_heartbeat(cfg, body)

        if status == 200 and isinstance(data, dict):
            return self._on_success(cfg, sent, data, rtt)

        if status == 401:
            msg = ("Server rejected the screen token (HTTP 401). The token in SCREEN_URL is "
                   "invalid, revoked or rotated: get the screen's current URL from the admin "
                   "page and re-run install.sh with --url (or edit %s). Retrying in %d minutes."
                   % (cfg.path, UNAUTHORIZED_BACKOFF // 60))
            log.error(msg)
            self.last_error = "unauthorized"
            self._write_status("unauthorized", "HTTP 401: screen token rejected")
            return UNAUTHORIZED_BACKOFF

        self.failures += 1
        if self.outage_since is None:
            self.outage_since = time.monotonic()
        if status == 200:
            err = "HTTP 200 with unexpected body"
        delay = min(BACKOFF_MAX, BACKOFF_BASE * (2 ** min(self.failures - 1, 10)))
        delay = delay * random.uniform(0.85, 1.15)
        log.warning("Heartbeat to %s failed (%s); attempt %d, retrying in %.0fs",
                    cfg.heartbeat_url, err, self.failures, delay)
        self.last_error = err
        self._write_status("error", err)
        return delay

    def _on_success(self, cfg, sent, data, rtt):
        self.last_rtt = rtt
        if sent:
            self.pending = self.pending[len(sent):]
            self._save_pending()
        was_failing = self.failures > 0 or self.last_error is not None
        outage = (time.monotonic() - self.outage_since) if self.outage_since else 0
        self.failures = 0
        self.outage_since = None
        self.last_error = None
        drv = data.get("driver") if isinstance(data.get("driver"), dict) else None
        if drv and drv != self.driver:
            log.info("Registered as driver %s: name=%r location=%r",
                     drv.get("id"), drv.get("name"), drv.get("location"))
        self.driver = drv or self.driver
        if data.get("intervalSeconds") is not None:
            self.server_interval = clamp_interval(data.get("intervalSeconds"), cfg.interval)
        interval = self.server_interval or cfg.interval
        now = time.monotonic()
        if was_failing:
            log.info("Heartbeat OK again after %.0fs (latency %.0f ms)", outage, rtt)
            self.last_ok_log = now
        elif now - self.last_ok_log >= 3600:
            log.info("Heartbeat OK (latency %.0f ms, interval %ds)", rtt, interval)
            self.last_ok_log = now
        else:
            log.debug("Heartbeat OK (latency %.0f ms)", rtt)

        self._confirm_update()
        self._maybe_auto_reload(cfg, outage)

        commands = data.get("commands") or []
        if not isinstance(commands, list):
            commands = []
        self._handle_commands(commands)
        self._write_status("ok")
        if self.report_soon:  # an update was just confirmed: tell the server now, not in 30 s
            self.report_soon = False
            return min(interval, 2)
        return interval

    def _maybe_auto_reload(self, cfg, outage):
        """Heal a browser that loaded an error page while the server was unreachable."""
        try:
            st, _ = find_kiosk_state()
            if not st or not pid_alive(st.get("supervisorPid")):
                return
            key = st.get("startedAt")
            if st.get("launchedWhileOffline") and key and key != self.auto_reloaded_for:
                self.auto_reloaded_for = key
                log.info("Kiosk browser was started while the server was unreachable; reloading it")
                ok, msg = request_kiosk_reload("server reachable again after offline launch")
                log.info("Auto-reload: %s", msg)
            elif cfg.reload_after_outage and outage >= cfg.reload_after_outage:
                log.info("Server was unreachable for %.0fs; reloading the browser", outage)
                ok, msg = request_kiosk_reload("server reachable again after outage")
                log.info("Auto-reload: %s", msg)
        except Exception as e:
            log.warning("Auto-reload check failed: %s", e)

    # -- self-update ---------------------------------------------------
    def _resume_update(self):
        """At start: are we the new version of an update, or the old one put back?"""
        st = read_json(self.update_path)
        if not isinstance(st, dict) or st.get("commandId") is None:
            return
        if st.get("sha256") and st.get("sha256") == self_sha256():
            log.info("Started as the updated driver (%s -> %s); confirming once the server "
                     "has been reached", st.get("from"), VERSION)
            self.update_to_confirm = st
            return
        _unlink(self.update_path)
        self._add_result(st["commandId"], False,
                         "update to %s did not take: the new version did not reach the server "
                         "within %d minutes, so the previous version (%s) was put back"
                         % (st.get("to") or "the new version", UPDATE_CONFIRM_SECONDS // 60, VERSION))

    def _confirm_update(self):
        """After a successful heartbeat on the new version: keep it."""
        st = self.update_to_confirm
        if not st:
            return
        ok, msg = run_update_helper("confirm")
        if not ok:
            log.error("Could not confirm the update (%s); the helper will restore the previous "
                      "version", msg)
            return
        self.update_to_confirm = None
        _unlink(self.update_path)
        self._add_result(st["commandId"], True, "updated from %s to %s" % (st.get("from"), VERSION))
        self.report_soon = True

        def restart_kiosk():
            ok, msg = request_kiosk_reload("driver updated to %s" % VERSION, restart_supervisor=True)
            log.info("Kiosk restart after update: %s", msg)
        threading.Thread(target=restart_kiosk, name="kiosk-restart", daemon=True).start()

    def _update(self, cid, cmd):
        """Download, check and install a new driver. Returns True if the agent must restart."""
        cfg = Config(self.config_path)
        if cfg.error:
            self._add_result(cid, False, "configuration problem: %s" % cfg.error)
            return False
        _SUDO_UPDATE["at"] = None  # check sudo afresh rather than trusting the cached answer
        blocked = update_blocker(cfg)
        if blocked:
            self._add_result(cid, False, "cannot update: %s" % blocked)
            return False
        sha = str(cmd.get("sha256") or "").lower()
        if not re.match(r"^[0-9a-f]{64}$", sha):
            self._add_result(cid, False, "the server did not say which version to install")
            return False
        if file_sha256(driver_path()) == sha:
            self._add_result(cid, True, "already up to date (%s)" % VERSION)
            return False
        data, err = download_update(cfg, sha)
        if err:
            self._add_result(cid, False, err)
            return False
        staged = os.path.join(self.state_dir, "headsup_driver.new.py")
        try:
            fd = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
            try:
                compile(data, "headsup_driver.py", "exec")
            except (SyntaxError, ValueError) as e:
                self._add_result(cid, False, "the new version failed a syntax check: %s" % e)
                return False
            version, err = try_new_version(staged)
            if err:
                self._add_result(cid, False, err)
                return False
            # Written before the swap, so whichever version starts next knows what happened.
            atomic_write_json(self.update_path, {
                "commandId": cid, "from": VERSION, "to": version, "sha256": sha, "startedAt": iso(),
            }, 0o600)
            with open(staged, "rb") as fh:
                ok, msg = run_update_helper("apply", stdin=fh)
            if not ok or file_sha256(driver_path()) != sha:
                _unlink(self.update_path)
                self._add_result(cid, False, "could not install the new version: %s"
                                 % (msg or "the helper reported an error"))
                return False
        except OSError as e:
            _unlink(self.update_path)
            self._add_result(cid, False, "could not stage the new version: %s" % e)
            return False
        finally:
            _unlink(staged)
        log.warning("Driver updated on disk (%s -> %s); restarting the agent", VERSION, version)
        return True

    def _handle_commands(self, commands):
        reboot_cmd = None
        restart_cmd = None
        updated = False
        for cmd in commands:
            if not isinstance(cmd, dict):
                continue
            cid = cmd.get("id")
            ctype = cmd.get("type")
            if cid is None:
                log.warning("Ignoring command without id: %r", cmd)
                continue
            if str(cid) in self.executed:
                if not any(str(r.get("id")) == str(cid) for r in self.pending):
                    log.info("Command %s (%s) was already executed; not running it again", cid, ctype)
                    self._add_result(cid, True, "already executed")
                continue
            log.info("Received command %s: %s", cid, ctype)
            self._mark_executed(cid)  # mark first so reboot/restart can never loop
            try:
                if ctype == "reload":
                    ok, msg = request_kiosk_reload("server command %s" % cid)
                    self._add_result(cid, ok, msg)
                elif ctype == "reboot":
                    reboot_cmd = cid
                elif ctype == "screenshot":
                    cfg = Config(self.config_path)
                    if cfg.error:
                        self._add_result(cid, False, "configuration problem: %s" % cfg.error)
                    else:
                        ok, msg = take_and_upload_screenshot(cfg, get_driver_id(), cid)
                        self._add_result(cid, ok, msg)
                elif ctype == "pattern":
                    ok, msg = set_kiosk_pattern(cmd.get("pattern"), cmd.get("seconds"), cid)
                    self._add_result(cid, ok, msg)
                elif ctype == "restart_agent":
                    restart_cmd = cid
                elif ctype == "update":
                    if updated:
                        self._add_result(cid, True, "superseded by another update")
                    else:
                        updated = self._update(cid, cmd)
                else:
                    self._add_result(cid, False, "unsupported command type: %s" % ctype)
            except Exception as e:
                log.exception("Command %s failed", cid)
                self._add_result(cid, False, "error: %s" % e)

        if updated:
            # The new version reports the update itself once it has reached the server.
            if reboot_cmd is not None:
                self._add_result(reboot_cmd, False, "not run: the driver was being updated; send it again")
            if restart_cmd is not None:
                self._add_result(restart_cmd, True, "agent restarting (update)")
            self._flush_results()
            self.exit_code = 3  # non-zero: systemd Restart=always brings us back
            self.stop_event.set()
        elif reboot_cmd is not None:
            if restart_cmd is not None:
                self._add_result(restart_cmd, True, "superseded by reboot")
            self._reboot(reboot_cmd)
        elif restart_cmd is not None:
            self._add_result(restart_cmd, True, "agent restarting")
            self._flush_results()
            self.exit_code = 3  # non-zero: systemd Restart=always brings us back
            self.stop_event.set()

    def _flush_results(self):
        """Send pending results immediately (used before reboot/restart)."""
        cfg = Config(self.config_path)
        if cfg.error or not self.pending:
            return False
        sent = list(self.pending)
        body = build_heartbeat(cfg, get_driver_id(), sent, self.last_rtt)
        status, data, rtt, err = post_heartbeat(cfg, body)
        if status == 200:
            self.pending = self.pending[len(sent):]
            self._save_pending()
            if isinstance(data, dict) and data.get("commands"):
                log.warning("Server returned %d command(s) during shutdown flush; they were not run",
                            len(data["commands"]))
            return True
        log.warning("Could not flush command results before shutdown (%s); they will be sent later",
                    err or status)
        return False

    def _reboot(self, cid):
        check = subprocess.run(["sudo", "-n", "-l"] + REBOOT_CMD, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                               timeout=10, check=False) if shutil.which("sudo") else None
        if check is None or check.returncode != 0:
            self._add_result(cid, False, "reboot not permitted: passwordless sudo for "
                                         "'systemctl reboot' is not configured (re-run install.sh)")
            return
        self._add_result(cid, True, "rebooting")
        self._flush_results()
        log.warning("Rebooting now (server command %s)", cid)
        try:
            p = subprocess.run(["sudo", "-n"] + REBOOT_CMD, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                               timeout=30, check=False)
            if p.returncode == 0:
                self.stop_event.wait(120)  # the system is going down
                return
            msg = p.stdout.decode("utf-8", "replace").strip()[:300]
        except (OSError, subprocess.SubprocessError) as e:
            msg = str(e)
        self._add_result(cid, False, "reboot failed: %s" % msg)


# --------------------------------------------------------------------------
# Kiosk
# --------------------------------------------------------------------------

BROWSER_CANDIDATES = ("chromium-browser", "chromium")


def find_browser(cfg):
    if cfg.browser:
        p = shutil.which(cfg.browser) if not os.path.isabs(cfg.browser) else cfg.browser
        if p and os.access(p, os.X_OK):
            return p
        log.error("Configured BROWSER %r not found or not executable", cfg.browser)
        return None
    for name in BROWSER_CANDIDATES:
        p = shutil.which(name)
        if p:
            return p
    return None


def detect_session():
    stype = (os.environ.get("XDG_SESSION_TYPE") or "").lower()
    if os.environ.get("WAYLAND_DISPLAY") or stype == "wayland":
        return "wayland"
    if os.environ.get("DISPLAY") or stype == "x11":
        return "x11"
    return None


def clear_chromium_crash_flags(profile_dir):
    path = os.path.join(profile_dir, "Default", "Preferences")
    if not os.path.exists(path):
        return
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
        try:
            data = json.loads(text)
            prof = data.setdefault("profile", {})
            if prof.get("exited_cleanly") is True and prof.get("exit_type") == "Normal":
                return
            prof["exited_cleanly"] = True
            prof["exit_type"] = "Normal"
            new = json.dumps(data, separators=(",", ":"))
        except ValueError:
            new = re.sub(r'"exited_cleanly"\s*:\s*false', '"exited_cleanly":true', text)
            new = re.sub(r'"exit_type"\s*:\s*"[^"]*"', '"exit_type":"Normal"', new)
        if new != text:
            atomic_write(path, new, 0o600)
            log.info("Cleared Chromium crash flags in %s", path)
    except OSError as e:
        log.warning("Could not clear Chromium crash flags: %s", e)


def kiosk_state_dir():
    for d in kiosk_dir_candidates():
        if d == user_state_dir():
            ensure_dir(d, 0o700)
        if is_writable_dir(d):
            return d
    d = user_state_dir()
    ensure_dir(d, 0o700)
    return d


def server_reachable(cfg, timeout=5.0):
    """Any HTTP answer below 500 from the screen URL counts as reachable."""
    req = urllib.request.Request(cfg.screen_url, method="HEAD", headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status < 500
    except urllib.error.HTTPError as e:
        return e.code < 500
    except (urllib.error.URLError, OSError, ValueError):
        return False


class Kiosk(object):
    FAST_EXIT_SECONDS = 30

    def __init__(self, config_path, dry_run=False):
        self.config_path = config_path
        self.dry_run = dry_run
        self.stop_event = threading.Event()
        self.reload_flag = threading.Event()
        self.session = detect_session()
        self.state_dir = None
        self.state_path = None
        self.reload_path = None
        self.lock_fh = None
        self.proc = None
        self.browser = None
        self.started_at = None
        self.restarts = 0
        self.fast_failures = 0
        self.launched_offline = False
        self.last_reload_id = None
        self.last_reload_at = None
        self.pattern_path = None
        self.showing = None  # the test pattern the browser was launched with, if any
        # Set when this supervisor replaced an older one after an update (see reexec()).
        self.pending_reload_id = os.environ.pop("HEADSUP_KIOSK_RELOAD_ID", None) or None
        self.restart_self = False
        self.unclutter = None
        self.profile_dir = os.path.join(user_data_dir(), "chromium")
        self.chromium_log = os.path.join(user_state_dir(), "chromium.log")

    # -- helpers ----------------------------------------------------
    def browser_command(self, cfg, browser):
        args = [
            browser,
            "--user-data-dir=%s" % self.profile_dir,
            "--kiosk",
            "--noerrdialogs",
            "--disable-infobars",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-session-crashed-bubble",
            "--disable-features=Translate",
            "--overscroll-history-navigation=0",
            "--disable-pinch",
            "--check-for-update-interval=31536000",
            "--password-store=basic",
            "--autoplay-policy=no-user-gesture-required",
        ]
        if self.session == "wayland":
            args.append("--ozone-platform-hint=auto")
        args.extend(cfg.browser_flags)
        args.append(self.pattern_url(cfg, self.showing) or self.board_url(cfg))
        return args

    def board_url(self, cfg):
        """The screen's address, with this driver's id after the '#' (which browsers keep
        to themselves) so the page can tell the server that it is this Pi's browser."""
        try:
            driver_id = get_driver_id(create=False)
        except Exception:
            driver_id = None
        if not driver_id or "#" in cfg.screen_url:
            return cfg.screen_url
        return "%s#driver=%s" % (cfg.screen_url, driver_id)

    def pattern_url(self, cfg, pattern):
        """The address of the server's test pattern page for `pattern`, or None."""
        if not pattern or not cfg.base:
            return None
        query = urllib.parse.urlencode({"p": pattern["pattern"], "until": pattern["until"],
                                        "name": cfg.name or socket.gethostname()})
        # The way back goes after the '#', which browsers do not send to the server.
        return "%s/test-pattern?%s#back=%s" % (cfg.base, query, urllib.parse.quote(cfg.screen_url, safe=""))

    def write_state(self):
        st = {
            "version": VERSION,
            "supervisorPid": os.getpid(),
            "pid": self.proc.pid if self.proc and self.proc.poll() is None else None,
            "browser": os.path.basename(self.browser) if self.browser else None,
            "browserPath": self.browser,
            "sessionType": self.session,
            "startedAt": self.started_at,
            "restarts": self.restarts,
            "launchedWhileOffline": self.launched_offline,
            "patterns": True,  # this supervisor can show test patterns
            "pattern": self.showing,
            "lastReloadId": self.last_reload_id,
            "lastReloadAt": self.last_reload_at,
            "screenshotTool": find_screenshot_tool(self.session),
            "updatedAt": iso(),
        }
        try:
            atomic_write_json(self.state_path, st, 0o644)
        except OSError as e:
            log.warning("Could not write kiosk state %s: %s", self.state_path, e)

    def screenshot_worker(self):
        """Serve screenshot requests from the agent. Runs in its own thread so a capture
        works whatever the main loop is doing (backoff, waiting for the server...)."""
        req_path = os.path.join(self.state_dir, SHOT_REQUEST_NAME)
        res_path = os.path.join(self.state_dir, SHOT_RESULT_NAME)
        last_sweep = 0.0
        while not self.stop_event.is_set():
            try:
                if os.path.exists(req_path):
                    req = read_json(req_path, {})
                    _unlink(req_path)
                    if isinstance(req, dict) and req.get("id"):
                        log.info("Screenshot requested")
                        try:
                            max_bytes = int(req.get("maxBytes") or SCREENSHOT_MAX_BYTES)
                        except (TypeError, ValueError):
                            max_bytes = SCREENSHOT_MAX_BYTES
                        res = capture_screenshot(self.session, self.state_dir,
                                                 min(max_bytes, SCREENSHOT_MAX_BYTES))
                        res["id"] = req["id"]
                        atomic_write_json(res_path, res, 0o600)
                        log.info("Screenshot %s", "captured with %s" % res.get("tool") if res.get("ok")
                                 else "failed: %s" % res.get("error"))
                now = time.monotonic()
                if now - last_sweep >= 60:
                    last_sweep = now
                    self.sweep_screenshots(max_age=300)
            except Exception:
                log.exception("Screenshot worker error")
            self.stop_event.wait(0.5)

    def sweep_screenshots(self, max_age=0):
        """Delete screenshot files nobody collected (e.g. the agent timed out)."""
        try:
            names = os.listdir(self.state_dir)
        except OSError:
            return
        for name in names:
            if name.startswith(SHOT_FILE_PREFIX):
                p = os.path.join(self.state_dir, name)
                try:
                    if time.time() - os.stat(p).st_mtime >= max_age:
                        os.unlink(p)
                except OSError:
                    pass

    def take_reload_request(self):
        """Return True if a reload was requested (signal or request file)."""
        requested = self.reload_flag.is_set()
        self.reload_flag.clear()
        if self.reload_path and os.path.exists(self.reload_path):
            req = read_json(self.reload_path, {})
            try:
                os.unlink(self.reload_path)
            except OSError:
                pass
            if isinstance(req, dict):
                self.pending_reload_id = req.get("id")
                self.restart_self = self.restart_self or bool(req.get("restartSupervisor"))
                log.info("Reload requested (%s)", req.get("reason") or "no reason given")
            requested = True
        elif requested:
            log.info("Reload requested (SIGUSR1)")
        return requested

    def wait(self, seconds):
        """Sleep up to `seconds`; return early on stop or reload request."""
        end = time.monotonic() + seconds
        while not self.stop_event.is_set():
            left = end - time.monotonic()
            if left <= 0:
                return False
            if self.reload_flag.is_set() or (self.reload_path and os.path.exists(self.reload_path)):
                return True
            self.stop_event.wait(min(1.0, left))
        return False

    def keep_awake(self, initial=False):
        if self.session == "x11":
            if initial:
                run(["xset", "dpms", "force", "on"])
            for args in (["s", "off"], ["-dpms"], ["s", "noblank"]):
                if run(["xset"] + args) is None and initial:
                    log.warning("xset %s failed (is xset installed / DISPLAY correct?)", " ".join(args))
            if (self.unclutter is None or self.unclutter.poll() is not None) and shutil.which("unclutter"):
                try:
                    self.unclutter = subprocess.Popen(
                        ["unclutter", "-idle", "0.5", "-root"], stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    if initial:
                        log.info("Started unclutter to hide the mouse cursor")
                except OSError as e:
                    log.warning("Could not start unclutter: %s", e)
        elif self.session == "wayland":
            if run(["pgrep", "-u", str(os.getuid()), "-x", "swayidle"]) is not None:
                run(["pkill", "-u", str(os.getuid()), "-x", "swayidle"])
                log.info("Stopped swayidle so the screen does not blank")
            if initial and shutil.which("wlopm"):
                run(["wlopm", "--on", "*"])

    def wait_for_server(self, cfg, limit):
        start = time.monotonic()
        warned = False
        while not self.stop_event.is_set():
            if server_reachable(cfg):
                return True
            if time.monotonic() - start >= limit:
                log.warning("Server still unreachable after %ds; launching browser anyway "
                            "(the agent will reload it once the server is reachable)", limit)
                return False
            if not warned:
                log.info("Waiting up to %ds for the server to become reachable...", limit)
                warned = True
            if self.wait(3):
                return server_reachable(cfg)
        return False

    def launch(self, cfg, browser, first):
        # The screen page keeps its own copy for when the server is away, so do not hold
        # the display blank for long: a short wait covers the network coming up at boot.
        self.launched_offline = not self.wait_for_server(cfg, 30 if first else 10)
        if self.stop_event.is_set():
            return False
        # A reload requested while we were waiting is satisfied by this launch.
        self.take_reload_request()
        # A test pattern comes from the server, so it is only shown when the server is
        # there; otherwise the board (which the browser keeps a copy of) stays up.
        self.showing = read_pattern(self.pattern_path)
        if self.showing and self.launched_offline:
            log.warning("Server unreachable; not showing the %s test pattern", self.showing["pattern"])
            self.showing = None
        if not self.showing:
            _unlink(self.pattern_path)
        clear_chromium_crash_flags(self.profile_dir)
        cmd = self.browser_command(cfg, browser)
        log.info("Launching %s", " ".join(shlex.quote(c) for c in cmd))
        try:
            ensure_dir(self.profile_dir, 0o700)
            ensure_dir(os.path.dirname(self.chromium_log), 0o700)
            out = open(self.chromium_log, "w")
        except OSError:
            out = subprocess.DEVNULL
        try:
            self.proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=out,
                                         stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as e:
            log.error("Failed to start browser %s: %s", browser, e)
            self.proc = None
            return False
        finally:
            if out is not subprocess.DEVNULL:
                out.close()
        self.browser = browser
        self.started_at = iso()
        self.launch_mono = time.monotonic()
        if self.pending_reload_id is not None:
            self.last_reload_id = self.pending_reload_id
            self.last_reload_at = self.started_at
            self.pending_reload_id = None
        self.write_state()
        log.info("Browser started (pid %d)", self.proc.pid)
        return True

    def kill_browser(self):
        p = self.proc
        if not p or p.poll() is not None:
            return
        log.info("Stopping browser (pid %d)", p.pid)
        try:
            os.killpg(p.pid, signal.SIGTERM)
        except OSError:
            try:
                p.terminate()
            except OSError:
                pass
        try:
            p.wait(timeout=10)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                p.kill()
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass

    def supervise(self, fingerprint):
        """Watch the browser. Returns 'exited', 'reload', 'config' or 'stop'."""
        last_cfg_check = time.monotonic()
        last_awake = time.monotonic()
        while True:
            if self.stop_event.is_set():
                return "stop"
            if self.proc.poll() is not None:
                return "exited"
            if self.take_reload_request() or self.restart_self:
                return "reload"
            if self.showing and time.time() >= self.showing["until"]:
                log.info("Test pattern time is up; back to the board")
                _unlink(self.pattern_path)
                return "reload"
            now = time.monotonic()
            if now - last_cfg_check >= 5:
                last_cfg_check = now
                cfg = Config(self.config_path)
                if not cfg.error and cfg.fingerprint() != fingerprint:
                    log.info("Configuration changed; restarting browser")
                    return "config"
            if now - last_awake >= 300:
                last_awake = now
                self.keep_awake()
            self.stop_event.wait(1.0)

    # -- main -------------------------------------------------------
    def run(self):
        if self.dry_run:
            cfg = Config(self.config_path)
            if cfg.error:
                print("config error: %s" % cfg.error, file=sys.stderr)
                return 2
            browser = find_browser(cfg) or "chromium"
            print("session: %s" % (self.session or "none"))
            print("command: " + mask(" ".join(shlex.quote(c) for c in self.browser_command(cfg, browser))))
            return 0
        if self.session is None:
            log.error("No graphical session found (DISPLAY / WAYLAND_DISPLAY unset). The kiosk "
                      "is meant to be started by the desktop autostart.")
            return 2

        self.state_dir = kiosk_state_dir()
        self.state_path = os.path.join(self.state_dir, KIOSK_STATE_NAME)
        self.reload_path = os.path.join(self.state_dir, KIOSK_RELOAD_NAME)
        self.pattern_path = os.path.join(self.state_dir, KIOSK_PATTERN_NAME)
        lock_path = os.path.join(self.state_dir, KIOSK_LOCK_NAME)
        if fcntl is not None:
            try:
                self.lock_fh = open(lock_path, "a+")
                fcntl.flock(self.lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                log.info("Another kiosk instance is already running; exiting")
                return 0
            except OSError as e:
                log.warning("Could not take kiosk lock %s: %s", lock_path, e)

        signal.signal(signal.SIGTERM, lambda *_: self.stop_event.set())
        signal.signal(signal.SIGINT, lambda *_: self.stop_event.set())
        signal.signal(signal.SIGHUP, lambda *_: self.stop_event.set())
        signal.signal(signal.SIGUSR1, lambda *_: self.reload_flag.set())

        log.info("headsup-driver kiosk %s starting (pid %d, %s session, state %s)",
                 VERSION, os.getpid(), self.session, self.state_path)
        # A stale request from before we started is not meaningful.
        try:
            os.unlink(self.reload_path)
        except OSError:
            pass
        # A kiosk that is starting always starts on the board, never on a test pattern.
        for stale in (SHOT_REQUEST_NAME, SHOT_RESULT_NAME, KIOSK_PATTERN_NAME):
            _unlink(os.path.join(self.state_dir, stale))
        self.sweep_screenshots()
        self.keep_awake(initial=True)
        self.write_state()
        threading.Thread(target=self.screenshot_worker, name="screenshot", daemon=True).start()

        first = True
        last_logged_error = None
        try:
            while not self.stop_event.is_set():
                cfg = Config(self.config_path)
                browser = None if cfg.error else find_browser(cfg)
                problem = cfg.error or (None if browser else
                                        "no browser found (install chromium or set BROWSER)")
                if problem:
                    if problem != last_logged_error:
                        log.error("Cannot launch browser: %s; re-checking every 15s", problem)
                        last_logged_error = problem
                    self.wait(15)
                    self.take_reload_request()
                    continue
                last_logged_error = None

                if not self.launch(cfg, browser, first):
                    if self.stop_event.is_set():
                        break
                    self.wait(15)
                    continue
                first = False
                reason = self.supervise(cfg.fingerprint())
                if reason == "stop":
                    break
                if reason in ("reload", "config"):
                    self.kill_browser()
                    self.restarts += 1
                    self.fast_failures = 0
                    if self.restart_self:
                        break
                    continue

                # Browser exited on its own.
                ran = time.monotonic() - self.launch_mono
                code = self.proc.returncode
                self.proc = None
                self.write_state()
                if ran < self.FAST_EXIT_SECONDS:
                    self.fast_failures += 1
                else:
                    self.fast_failures = 0
                delay = 3 if self.fast_failures == 0 else min(60, 5 * (2 ** (self.fast_failures - 1)))
                log.warning("Browser exited with code %s after %.0fs; restarting in %ds%s",
                            code, ran, delay,
                            " (crash loop %d)" % self.fast_failures if self.fast_failures else "")
                self.restarts += 1
                self.wait(delay)
        finally:
            self.kill_browser()
            if self.unclutter and self.unclutter.poll() is None:
                self.unclutter.terminate()
            try:
                os.unlink(self.state_path)
            except OSError:
                pass
            self.sweep_screenshots()
            log.info("Kiosk stopped")
        if self.restart_self and not self.stop_event.is_set():
            return self.reexec()
        return 0

    def reexec(self):
        """Replace this supervisor with the program now on disk (after an update)."""
        log.info("Starting the kiosk supervisor again from %s", driver_path())
        env = dict(os.environ)
        if self.pending_reload_id:
            env["HEADSUP_KIOSK_RELOAD_ID"] = str(self.pending_reload_id)
        if self.lock_fh is not None:
            try:
                self.lock_fh.close()
            except OSError:
                pass
            self.lock_fh = None
        for h in logging.getLogger().handlers:
            try:
                h.flush()
            except Exception:
                pass
        try:
            os.execve(sys.executable, [sys.executable, driver_path()] + sys.argv[1:], env)
        except OSError as e:
            log.error("Could not restart the supervisor (%s); carrying on with this one", e)
        self.restart_self = False
        return self.run()


# --------------------------------------------------------------------------
# INI helper used by install.sh (wayfire.ini) - preserves comments/ordering
# --------------------------------------------------------------------------

_SECTION_RE = re.compile(r"^\s*\[(.+?)\]\s*$")


def ini_edit(path, section, key, value=None):
    """Set (value given) or remove (value None) `key` in `[section]`. Returns True if changed."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            lines = f.read().splitlines()
        mode = os.stat(path).st_mode & 0o777
    except FileNotFoundError:
        lines, mode = [], 0o644
    key_re = re.compile(r"^\s*" + re.escape(key) + r"\s*=")
    newline = "%s = %s" % (key, value) if value is not None else None
    out = []
    current = None
    placed = False
    sec_found = False
    last_in_sec = None
    for line in lines:
        m = _SECTION_RE.match(line)
        if m:
            current = m.group(1).strip()
            if current == section:
                sec_found = True
                last_in_sec = len(out)
            out.append(line)
            continue
        if current == section and key_re.match(line):
            if newline is not None and not placed:
                out.append(newline)
                placed = True
                last_in_sec = len(out) - 1
            continue  # removed (unset) or duplicate
        out.append(line)
        if current == section and line.strip():
            last_in_sec = len(out) - 1
    if newline is not None and not placed:
        if sec_found:
            out.insert(last_in_sec + 1, newline)
        else:
            if out and out[-1].strip():
                out.append("")
            out.extend(["[%s]" % section, newline])
    if out == lines:
        return False
    atomic_write(path, "\n".join(out) + "\n", mode)
    return True


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def cmd_agent(args):
    setup_logging(args.verbose)
    return Agent(config_path_from_args(args)).run()


def cmd_kiosk(args):
    setup_logging(args.verbose, None if args.dry_run else os.path.join(user_state_dir(), "kiosk.log"))
    return Kiosk(config_path_from_args(args), dry_run=args.dry_run).run()


def cmd_telemetry(args):
    setup_logging(args.verbose)
    print(json.dumps(collect_telemetry(), indent=2))
    return 0


def cmd_heartbeat(args):
    setup_logging(args.verbose)
    if not args.once:
        print("heartbeat requires --once (use the 'agent' subcommand for continuous heartbeats)",
              file=sys.stderr)
        return 2
    cfg = Config(config_path_from_args(args))
    if cfg.error and not args.dry_run:
        log.error("Configuration problem: %s", cfg.error)
        return 2
    driver_id = get_driver_id(create=not args.dry_run) or "(not yet generated)"
    body = build_heartbeat(cfg, driver_id, [], None)
    if args.dry_run:
        print("POST %s" % (cfg.heartbeat_url or "(SCREEN_URL not configured: %s)" % cfg.error))
        print("Authorization: Bearer %s" % mask(cfg.token or ""))
        print("Content-Type: application/json")
        print("User-Agent: %s" % USER_AGENT)
        print()
        print(json.dumps(body, indent=2))
        return 0
    status, data, rtt, err = post_heartbeat(cfg, body)
    if status == 200 and isinstance(data, dict):
        print("HTTP 200 in %.0f ms" % rtt)
        print(json.dumps(data, indent=2))
        if data.get("commands"):
            print("note: commands are only executed by the running agent; none were run here",
                  file=sys.stderr)
        return 0
    print("Heartbeat failed: %s" % mask(err or "HTTP %s" % status), file=sys.stderr)
    return 3 if status == 401 else 1


def cmd_status(args):
    path = os.path.join(SYSTEM_STATE_DIR, AGENT_STATUS_NAME)
    if not os.path.exists(path):
        path = os.path.join(user_state_dir(), AGENT_STATUS_NAME)
    deadline = time.time() + (args.wait or 0)
    st = read_json(path)
    while args.wait and time.time() < deadline:
        st = read_json(path)
        if isinstance(st, dict) and st.get("lastAttemptEpoch", 0) >= (args.since or 0) \
                and st.get("lastResult") in ("ok", "unauthorized", "error", "config_error"):
            break
        time.sleep(1)
    kiosk = t_kiosk()
    if args.json:
        print(json.dumps({"agent": st, "kiosk": kiosk}, indent=2))
    else:
        if not isinstance(st, dict) or (args.since and st.get("lastAttemptEpoch", 0) < args.since):
            print("agent:  no heartbeat recorded yet")
        else:
            drv = st.get("driver") or {}
            print("agent:  last heartbeat %s at %s%s" % (
                st.get("lastResult"), st.get("lastAttemptAt"),
                (" (%s)" % st["lastError"]) if st.get("lastError") else ""))
            if drv:
                print("        driver %s name=%r location=%r" % (drv.get("id"), drv.get("name"),
                                                                 drv.get("location")))
        print("kiosk:  %s" % ("running (%s, pid %s, %s session, %s restarts)" % (
            kiosk["browser"], kiosk["pid"], kiosk["sessionType"], kiosk["restarts"])
            if kiosk["running"] else "not running"))
    if not isinstance(st, dict) or (args.since and st.get("lastAttemptEpoch", 0) < args.since):
        return 1
    return {"ok": 0, "unauthorized": 3}.get(st.get("lastResult"), 1)


def cmd_version(_args):
    print(VERSION)
    return 0


def cmd_ini(args):
    value = args.value if args.action == "set" else None
    changed = ini_edit(args.path, args.section, args.key, value)
    print("changed" if changed else "unchanged")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog="headsup_driver.py",
                                     description="HeadsUp WEMS display driver (%s)" % VERSION)
    parser.add_argument("--config", help="config file (default: $HEADSUP_CONFIG or %s)"
                        % DEFAULT_CONFIG_PATH)
    parser.add_argument("-v", "--verbose", action="store_true", help="debug logging")
    sub = parser.add_subparsers(dest="command")

    sub.add_parser("agent", help="run the heartbeat/telemetry agent (systemd service)")
    p = sub.add_parser("kiosk", help="run the fullscreen browser supervisor (desktop autostart)")
    p.add_argument("--dry-run", action="store_true", help="print the browser command and exit")
    sub.add_parser("telemetry", help="print telemetry JSON once")
    p = sub.add_parser("heartbeat", help="send a single heartbeat")
    p.add_argument("--once", action="store_true", help="send exactly one heartbeat")
    p.add_argument("--dry-run", action="store_true", help="print the request instead of sending it")
    p = sub.add_parser("status", help="show the agent's last heartbeat and kiosk state")
    p.add_argument("--json", action="store_true")
    p.add_argument("--wait", type=float, default=0, help="wait up to N seconds for a heartbeat")
    p.add_argument("--since", type=float, default=0, help="only count heartbeats after this epoch")
    sub.add_parser("version", help="print version")
    for action in ("set", "unset"):  # internal helpers for install.sh / uninstall.sh
        p = sub.add_parser("_ini-" + action)
        p.add_argument("path")
        p.add_argument("section")
        p.add_argument("key")
        if action == "set":
            p.add_argument("value")
        p.set_defaults(action=action)

    # Allow global options after the subcommand too (e.g. "agent -v").
    args, rest = parser.parse_known_args(argv)
    if rest:
        extra = argparse.ArgumentParser(add_help=False)
        extra.add_argument("--config")
        extra.add_argument("-v", "--verbose", action="store_true")
        more, unknown = extra.parse_known_args(rest)
        if unknown:
            parser.error("unrecognized arguments: %s" % " ".join(unknown))
        args.config = more.config or args.config
        args.verbose = args.verbose or more.verbose

    handlers = {
        "agent": cmd_agent, "kiosk": cmd_kiosk, "telemetry": cmd_telemetry,
        "heartbeat": cmd_heartbeat, "status": cmd_status, "version": cmd_version,
        "_ini-set": cmd_ini, "_ini-unset": cmd_ini,
    }
    if not args.command:
        parser.print_help()
        return 2
    return handlers[args.command](args)


if __name__ == "__main__":
    sys.exit(main())
