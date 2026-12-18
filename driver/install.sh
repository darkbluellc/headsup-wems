#!/usr/bin/env bash
# HeadsUp WEMS display driver installer for Raspberry Pi OS (Bookworm / Trixie desktop).
#
#   curl -fsSL https://SERVER/driver/install.sh | sudo bash -s -- \
#       --url 'https://SERVER/s/TOKEN' [--name 'Main St TV 1'] [--location 'Main Street Station']
#
# or from a checkout:  sudo ./install.sh --url 'https://SERVER/s/TOKEN'
#
# Safe to re-run: this is also the upgrade path. Options not given on a re-run keep
# the values already in /etc/headsup-driver.conf.
set -euo pipefail

# Everything below is one compound command, so bash reads the whole script before running
# any of it. Otherwise a command that reads stdin (apt/dpkg) could swallow the rest of a
# `curl ... | sudo bash` script.
{

INSTALL_DIR=/opt/headsup-driver
CONF=/etc/headsup-driver.conf
STATE_DIR=/var/lib/headsup-driver
UNIT=headsup-driver-agent.service
UNIT_PATH=/etc/systemd/system/$UNIT
SUDOERS=/etc/sudoers.d/headsup-driver
NM_CONF=/etc/NetworkManager/conf.d/headsup-wifi-powersave.conf
DRIVER=$INSTALL_DIR/headsup_driver.py
UPDATER=$INSTALL_DIR/headsup-update
KIOSK_MARK="headsup_driver.py kiosk"

if [ -t 1 ]; then C_B=$'\033[1m'; C_G=$'\033[32m'; C_Y=$'\033[33m'; C_R=$'\033[31m'; C_N=$'\033[0m'
else C_B=; C_G=; C_Y=; C_R=; C_N=; fi
log()  { printf '%s==>%s %s\n' "$C_B" "$C_N" "$*"; }
ok()   { printf '    %s✓%s %s\n' "$C_G" "$C_N" "$*"; }
warn() { printf '    %s!%s %s\n' "$C_Y" "$C_N" "$*" >&2; WARNINGS+=("$*"); }
die()  { printf '%sError:%s %s\n' "$C_R" "$C_N" "$*" >&2; exit 1; }
WARNINGS=()

usage() {
  cat <<'EOF'
Usage: install.sh --url 'https://SERVER/s/TOKEN' [options]

  --url URL         Screen URL from the admin page (required on first install)
  --name NAME       Friendly driver name (default: hostname)
  --location TEXT   Location tag, e.g. 'Main Street Station'
  --interval SEC    Heartbeat interval in seconds (default 30)
  --browser CMD     Browser binary (default: auto-detect chromium-browser/chromium)
  --user USER       Desktop user to run as (default: $SUDO_USER, else uid 1000)
  --skip-packages   Do not apt-get install chromium/unclutter/grim/scrot
  --no-remote-update  Do not let admins update this driver from the server
  --remote-update   Allow that again (the default)
  -h, --help        Show this help
EOF
}

OPT_URL= OPT_NAME= OPT_LOCATION= OPT_INTERVAL= OPT_BROWSER= OPT_USER= OPT_UPDATE= SKIP_PKGS=0
SET_NAME=0 SET_LOCATION=0 SET_BROWSER=0
while [ $# -gt 0 ]; do
  case "$1" in
    --url)        [ $# -ge 2 ] || die "--url needs a value"; OPT_URL=$2; shift 2 ;;
    --url=*)      OPT_URL=${1#*=}; shift ;;
    --name)       [ $# -ge 2 ] || die "--name needs a value"; OPT_NAME=$2; SET_NAME=1; shift 2 ;;
    --name=*)     OPT_NAME=${1#*=}; SET_NAME=1; shift ;;
    --location)   [ $# -ge 2 ] || die "--location needs a value"; OPT_LOCATION=$2; SET_LOCATION=1; shift 2 ;;
    --location=*) OPT_LOCATION=${1#*=}; SET_LOCATION=1; shift ;;
    --interval)   [ $# -ge 2 ] || die "--interval needs a value"; OPT_INTERVAL=$2; shift 2 ;;
    --interval=*) OPT_INTERVAL=${1#*=}; shift ;;
    --browser)    [ $# -ge 2 ] || die "--browser needs a value"; OPT_BROWSER=$2; SET_BROWSER=1; shift 2 ;;
    --browser=*)  OPT_BROWSER=${1#*=}; SET_BROWSER=1; shift ;;
    --user)       [ $# -ge 2 ] || die "--user needs a value"; OPT_USER=$2; shift 2 ;;
    --user=*)     OPT_USER=${1#*=}; shift ;;
    --skip-packages) SKIP_PKGS=1; shift ;;
    --no-remote-update) OPT_UPDATE=no; shift ;;
    --remote-update) OPT_UPDATE=yes; shift ;;
    -h|--help)    usage; exit 0 ;;
    *)            usage >&2; die "unknown option: $1" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "must be run as root (use sudo)"
[ "$(uname -s)" = Linux ] || die "this installer only supports Linux (Raspberry Pi OS)"
command -v systemctl >/dev/null || die "systemd is required"
PY=$(command -v python3 || true)
[ -n "$PY" ] || die "python3 is required (it ships with Raspberry Pi OS)"

# ---------------------------------------------------------------- config values
conf_get() {  # conf_get KEY -> value from the existing config (empty if none)
  [ -r "$CONF" ] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=//p" "$CONF" | tail -n 1 | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' \
    -e "s/^'\(.*\)'\$/\1/" -e 's/^"\(.*\)"$/\1/'
}

URL=${OPT_URL:-$(conf_get SCREEN_URL)}
[ -n "$URL" ] || { usage >&2; die "--url is required (copy the screen URL from the admin page)"; }
if [ $SET_NAME -eq 1 ]; then NAME=$OPT_NAME; else NAME=$(conf_get DRIVER_NAME); fi
if [ $SET_LOCATION -eq 1 ]; then LOCATION=$OPT_LOCATION; else LOCATION=$(conf_get DRIVER_LOCATION); fi
if [ $SET_BROWSER -eq 1 ]; then BROWSER=$OPT_BROWSER; else BROWSER=$(conf_get BROWSER); fi
INTERVAL=${OPT_INTERVAL:-$(conf_get HEARTBEAT_INTERVAL)}
INTERVAL=${INTERVAL:-30}

URL_RE='^https?://[^/?#]+(/[^?#]*)?/s/[^/?#]+/?([?#].*)?$'
[[ $URL =~ $URL_RE ]] || die "--url must look like https://SERVER/s/TOKEN (got: ${URL%/s/*}/s/…)"
[[ $INTERVAL =~ ^[0-9]+$ ]] && [ "$INTERVAL" -ge 5 ] && [ "$INTERVAL" -le 3600 ] \
  || die "--interval must be an integer between 5 and 3600"
for v in "$URL" "$NAME" "$LOCATION" "$BROWSER"; do
  case "$v" in *$'\n'*|*$'\r'*) die "values must not contain line breaks" ;; esac
done
URL_NOQ=${URL%%[?#]*}
URL_NOQ=${URL_NOQ%/}
BASE=${URL_NOQ%/s/*}
MASKED_URL="$BASE/s/$(printf '%s' "${URL_NOQ##*/}" | cut -c1-4)****"

# ---------------------------------------------------------------- desktop user
if [ -n "$OPT_USER" ]; then
  U=$OPT_USER
elif [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
  U=$SUDO_USER
else
  U=$(getent passwd 1000 | cut -d: -f1 || true)
fi
[ -n "$U" ] || die "could not determine the desktop user; pass --user USER"
id "$U" >/dev/null 2>&1 || die "user '$U' does not exist"
[ "$(id -u "$U")" -ne 0 ] || die "the kiosk must not run as root; pass --user USER"
G=$(id -gn "$U")
UHOME=$(getent passwd "$U" | cut -d: -f6)
[ -d "$UHOME" ] || die "home directory of $U ($UHOME) not found"

log "Installing HeadsUp display driver for user $U ($MASKED_URL)"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# ---------------------------------------------------------------- fetch files
SRC_DIR=
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SRC_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
fi
fetch() {  # fetch FILE -> $TMP/FILE ; returns non-zero on failure
  local f=$1
  if [ -n "$SRC_DIR" ] && [ -f "$SRC_DIR/$f" ]; then
    cp "$SRC_DIR/$f" "$TMP/$f"
  elif command -v curl >/dev/null; then
    curl -fsSL --retry 3 --max-time 60 "$BASE/driver/$f" -o "$TMP/$f"
  elif command -v wget >/dev/null; then
    wget -q -O "$TMP/$f" "$BASE/driver/$f"
  else
    return 1
  fi
}
if [ -n "$SRC_DIR" ] && [ -f "$SRC_DIR/headsup_driver.py" ]; then
  log "Using driver files from $SRC_DIR"
else
  log "Downloading driver from $BASE/driver/"
fi
fetch headsup_driver.py || die "could not obtain headsup_driver.py (from $BASE/driver/)"
grep -q '^VERSION = ' "$TMP/headsup_driver.py" || die "downloaded headsup_driver.py does not look right"
"$PY" -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' "$TMP/headsup_driver.py" \
  || die "headsup_driver.py failed a syntax check"
fetch uninstall.sh || warn "could not fetch uninstall.sh (continuing)"
if fetch headsup-update.sh && bash -n "$TMP/headsup-update.sh" 2>/dev/null; then HAVE_UPDATER=1
else HAVE_UPDATER=0; warn "could not fetch headsup-update.sh; updating the driver from the server will not work"; fi
fetch README.md >/dev/null 2>&1 || true

install -d -m 0755 "$INSTALL_DIR"
install -m 0755 "$TMP/headsup_driver.py" "$DRIVER"
[ -f "$TMP/uninstall.sh" ] && install -m 0755 "$TMP/uninstall.sh" "$INSTALL_DIR/uninstall.sh"
if [ "$HAVE_UPDATER" = 1 ]; then install -m 0755 -o root -g root "$TMP/headsup-update.sh" "$UPDATER"; else rm -f "$UPDATER"; fi
# A fresh install is the version to keep: forget any self-update still waiting to be confirmed.
rm -f "$INSTALL_DIR/.update-pending"
systemctl stop headsup-driver-update-check.timer >/dev/null 2>&1 || true
[ -f "$TMP/README.md" ] && install -m 0644 "$TMP/README.md" "$INSTALL_DIR/README.md"
VERSION=$("$PY" "$DRIVER" version)
ok "installed $DRIVER (version $VERSION)"

# ---------------------------------------------------------------- config file
{
  echo "# HeadsUp WEMS display driver configuration (written by install.sh)."
  echo "# KEY=VALUE per line; no quoting needed. SCREEN_URL contains this screen's secret"
  echo "# token, so keep this file private. Re-run install.sh to change values."
  echo "SCREEN_URL=$URL"
  echo "DRIVER_NAME=$NAME"
  echo "DRIVER_LOCATION=$LOCATION"
  echo "HEARTBEAT_INTERVAL=$INTERVAL"
  echo "BROWSER=$BROWSER"
  [ -z "$OPT_UPDATE" ] || echo "ALLOW_UPDATE=$OPT_UPDATE"
  if [ -r "$CONF" ]; then  # keep any extra keys an admin added by hand
    KEEP_NOT='SCREEN_URL|DRIVER_NAME|DRIVER_LOCATION|HEARTBEAT_INTERVAL|BROWSER'
    [ -z "$OPT_UPDATE" ] || KEEP_NOT="$KEEP_NOT|ALLOW_UPDATE"
    grep -Ev "^[[:space:]]*(#|\$)|^[[:space:]]*($KEEP_NOT)[[:space:]]*=" "$CONF" || true
  fi
} > "$TMP/conf"
install -m 0640 -o root -g "$G" "$TMP/conf" "$CONF"
ok "wrote $CONF (mode 0640 root:$G)"

install -d -m 0755 -o "$U" -g "$G" "$STATE_DIR"
chown -R "$U:$G" "$STATE_DIR"
ok "state directory $STATE_DIR"

# ---------------------------------------------------------------- packages
APT_UPDATED=0
apt_install() {
  command -v apt-get >/dev/null || return 1
  if [ $APT_UPDATED -eq 0 ]; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq || true
    APT_UPDATED=1
  fi
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$@"
}
have_browser() {
  if [ -n "$BROWSER" ]; then command -v "$BROWSER" >/dev/null || [ -x "$BROWSER" ];
  else command -v chromium-browser >/dev/null || command -v chromium >/dev/null; fi
}
if [ $SKIP_PKGS -eq 0 ]; then
  if have_browser; then
    ok "browser present"
  else
    log "Installing Chromium (this can take a few minutes)"
    if apt_install chromium || apt_install chromium-browser; then ok "installed chromium"
    else warn "could not install chromium; install it manually"; fi
  fi
  if command -v unclutter >/dev/null; then
    ok "unclutter present"
  elif apt_install unclutter >/dev/null 2>&1; then
    ok "installed unclutter (hides the cursor on X11)"
  else
    warn "unclutter not available; the mouse cursor may stay visible on X11"
  fi
  # Screenshot tools for the admin "screenshot" command: grim (Wayland), scrot (X11).
  if command -v wayfire >/dev/null || command -v labwc >/dev/null; then
    if command -v grim >/dev/null; then ok "grim present (Wayland screenshots)"
    elif apt_install grim >/dev/null 2>&1; then ok "installed grim (Wayland screenshots)"
    else warn "grim not available; screenshots will not work under Wayland"; fi
  fi
  if command -v scrot >/dev/null; then ok "scrot present (X11 screenshots)"
  elif apt_install scrot >/dev/null 2>&1; then ok "installed scrot (X11 screenshots)"
  else warn "scrot not available; screenshots will not work under X11"; fi
fi

# ---------------------------------------------------------------- raspi-config
if command -v raspi-config >/dev/null; then
  if SUDO_USER=$U raspi-config nonint do_blanking 1 >/dev/null 2>&1; then ok "screen blanking disabled (raspi-config)"
  else warn "raspi-config do_blanking failed"; fi
  if SUDO_USER=$U raspi-config nonint do_boot_behaviour B4 >/dev/null 2>&1; then ok "desktop autologin enabled for $U"
  else warn "raspi-config do_boot_behaviour B4 failed; enable desktop autologin manually"; fi
else
  warn "raspi-config not found: make sure the desktop logs in automatically as $U"
fi

# ---------------------------------------------------------------- Wi-Fi power save
if [ -d /etc/NetworkManager ] && { command -v NetworkManager >/dev/null || command -v nmcli >/dev/null; }; then
  install -d -m 0755 /etc/NetworkManager/conf.d
  printf '# Written by headsup-driver install.sh: keep Wi-Fi awake on station TVs.\n[connection]\nwifi.powersave = 2\n' > "$TMP/nm"
  install -m 0644 "$TMP/nm" "$NM_CONF"
  ok "Wi-Fi power saving disabled ($NM_CONF)"
fi
if command -v iw >/dev/null; then
  for d in /sys/class/net/*/wireless; do
    [ -e "$d" ] || continue
    ifc=$(basename "$(dirname "$d")")
    iw dev "$ifc" set power_save off >/dev/null 2>&1 || true
  done
fi

# ---------------------------------------------------------------- sudoers (reboot, update)
if command -v visudo >/dev/null; then
  {
    echo "# Written by headsup-driver install.sh: lets the agent reboot the Pi and replace its"
    echo "# own program (through the root-owned helper) when the server tells it to."
    echo "$U ALL=(root) NOPASSWD: /usr/bin/systemctl reboot"
    if [ "$HAVE_UPDATER" = 1 ]; then
      echo "$U ALL=(root) NOPASSWD: $UPDATER apply, $UPDATER confirm"
    fi
  } > "$TMP/sudoers"
  if visudo -cf "$TMP/sudoers" >/dev/null; then
    install -m 0440 -o root -g root "$TMP/sudoers" "$SUDOERS"
    ok "passwordless 'systemctl reboot' and driver updates allowed for $U ($SUDOERS)"
  else
    warn "sudoers drop-in failed validation; remote reboot and driver updates will not work"
  fi
else
  warn "sudo/visudo not installed; remote reboot and driver updates will not work"
fi

# ---------------------------------------------------------------- systemd agent
cat > "$TMP/unit" <<EOF
[Unit]
Description=HeadsUp WEMS display driver agent (heartbeat, telemetry, remote commands)
Documentation=file://$INSTALL_DIR/README.md
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=$U
Group=$G
Environment=PYTHONUNBUFFERED=1
Environment=HEADSUP_CONFIG=$CONF
$( [ "$HAVE_UPDATER" = 1 ] && echo "ExecStartPre=-+$UPDATER check --starting" )
ExecStart=$PY $DRIVER agent
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
install -m 0644 "$TMP/unit" "$UNIT_PATH"
systemctl daemon-reload
systemctl enable "$UNIT" >/dev/null 2>&1
START_EPOCH=$(date +%s)
systemctl restart "$UNIT"
ok "enabled and (re)started $UNIT"

# ---------------------------------------------------------------- kiosk autostart
KIOSK_CMD="$PY $DRIVER kiosk"
user_dir() { install -d -m 0755 -o "$U" -g "$G" "$1"; }
user_dirs() { local d; for d in "$@"; do [ -d "$d" ] || user_dir "$d"; done; }
user_dirs "$UHOME/.config" "$UHOME/.config/autostart"

# 1) XDG autostart (.desktop) - LXDE/X11, and lxsession-xdg-autostart under wayfire/labwc.
cat > "$TMP/desktop" <<EOF
[Desktop Entry]
Type=Application
Name=HeadsUp Kiosk
Comment=HeadsUp WEMS crew board (fullscreen browser)
Exec=$KIOSK_CMD
Terminal=false
NoDisplay=true
X-GNOME-Autostart-enabled=true
EOF
install -m 0644 -o "$U" -g "$G" "$TMP/desktop" "$UHOME/.config/autostart/headsup-kiosk.desktop"
ok "XDG autostart: ~/.config/autostart/headsup-kiosk.desktop"

# Legacy LXDE-pi autostart file, only if the user already has one (it overrides XDG autostart).
LXA="$UHOME/.config/lxsession/LXDE-pi/autostart"
if [ -f "$LXA" ] && ! grep -qF "$KIOSK_MARK" "$LXA"; then
  printf '@%s\n' "$KIOSK_CMD" >> "$LXA"
  ok "LXDE-pi autostart: $LXA"
fi

# 2) wayfire (Bookworm Wayland)
WF="$UHOME/.config/wayfire.ini"
if [ ! -f "$WF" ] && command -v wayfire >/dev/null && [ -f /etc/wayfire/template.ini ]; then
  install -m 0644 -o "$U" -g "$G" /etc/wayfire/template.ini "$WF"
fi
if [ -f "$WF" ]; then
  "$PY" "$DRIVER" _ini-set "$WF" autostart headsup_kiosk "$KIOSK_CMD" >/dev/null
  "$PY" "$DRIVER" _ini-set "$WF" idle dpms_timeout -1 >/dev/null
  "$PY" "$DRIVER" _ini-set "$WF" idle screensaver_timeout -1 >/dev/null
  chown "$U:$G" "$WF"
  ok "wayfire autostart + idle disabled: ~/.config/wayfire.ini"
fi

# 3) labwc (Bookworm late releases / Trixie Wayland)
LW="$UHOME/.config/labwc/autostart"
if [ -f "$LW" ] || command -v labwc >/dev/null; then
  user_dirs "$UHOME/.config/labwc"
  if [ ! -f "$LW" ]; then
    # A user file replaces the system one, so start from the system defaults (panel, desktop...).
    if [ -f /etc/xdg/labwc/autostart ]; then cp /etc/xdg/labwc/autostart "$LW"; else : > "$LW"; fi
    chown "$U:$G" "$LW"
  fi
  if ! grep -qF "$KIOSK_MARK" "$LW"; then
    [ -s "$LW" ] && [ -n "$(tail -c1 "$LW")" ] && echo >> "$LW"
    printf '%s &\n' "$KIOSK_CMD" >> "$LW"
  fi
  ok "labwc autostart: ~/.config/labwc/autostart"
fi

# The kiosk keeps its logs/profile under ~/.local; make sure those parents belong to the user.
for d in "$UHOME/.local" "$UHOME/.local/state" "$UHOME/.local/share"; do user_dirs "$d"; done

# ---------------------------------------------------------------- verify
log "Checking that the agent can reach the server..."
HB_STATUS=0
HB_OUT=$(runuser -u "$U" -- env HOME="$UHOME" "$PY" "$DRIVER" status --wait 25 --since "$START_EPOCH" 2>&1) || HB_STATUS=$?
printf '%s\n' "$HB_OUT" | sed 's/^/    /'
case $HB_STATUS in
  0) ok "heartbeat accepted by the server" ;;
  3) warn "the server rejected the screen token (HTTP 401) - check the --url you used" ;;
  *) warn "no successful heartbeat yet - see: journalctl -u ${UNIT%.service} -f" ;;
esac

# ---------------------------------------------------------------- summary
DRIVER_ID=$(cat "$STATE_DIR/driver-id" 2>/dev/null || echo "(generated on first heartbeat)")
cat <<EOF

${C_B}HeadsUp display driver $VERSION installed.${C_N}
  Screen URL     : $MASKED_URL
  Driver name    : ${NAME:-$(hostname) (hostname)}
  Location       : ${LOCATION:-(none)}
  Driver ID      : $DRIVER_ID
  Desktop user   : $U
  Program        : $DRIVER
  Config         : $CONF
  Agent service  : $UNIT   (logs: journalctl -u ${UNIT%.service} -f)
  Kiosk logs     : $UHOME/.local/state/headsup-driver/kiosk.log
  Uninstall      : sudo $INSTALL_DIR/uninstall.sh
EOF
if [ ${#WARNINGS[@]} -gt 0 ]; then
  echo
  echo "${C_Y}Warnings:${C_N}"
  for w in "${WARNINGS[@]}"; do echo "  - $w"; done
fi
cat <<EOF

${C_B}A reboot is recommended${C_N} so autologin, screen-blanking and kiosk autostart take effect:
  sudo reboot
EOF
exit 0
}
