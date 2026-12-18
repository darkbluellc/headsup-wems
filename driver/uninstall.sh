#!/usr/bin/env bash
# Removes the HeadsUp WEMS display driver installed by install.sh.
# Chromium, unclutter, grim and scrot stay installed; autologin / screen-blanking settings are left as they are.
#
#   sudo /opt/headsup-driver/uninstall.sh [--keep-state] [--user USER]
set -euo pipefail

INSTALL_DIR=/opt/headsup-driver
CONF=/etc/headsup-driver.conf
STATE_DIR=/var/lib/headsup-driver
UNIT=headsup-driver-agent.service
UNIT_PATH=/etc/systemd/system/$UNIT
SUDOERS=/etc/sudoers.d/headsup-driver
NM_CONF=/etc/NetworkManager/conf.d/headsup-wifi-powersave.conf
KIOSK_MARK="headsup_driver.py kiosk"

usage() {
  cat <<'EOF'
Usage: uninstall.sh [--keep-state] [--user USER]

  --keep-state   Keep the driver ID (/var/lib/headsup-driver) and the user's kiosk
                 profile/logs, so a later re-install shows up as the same driver.
  --user USER    Desktop user the driver was installed for (default: from the service)
EOF
}

KEEP_STATE=0 OPT_USER=
while [ $# -gt 0 ]; do
  case "$1" in
    --keep-state) KEEP_STATE=1; shift ;;
    --user) [ $# -ge 2 ] || { usage >&2; exit 1; }; OPT_USER=$2; shift 2 ;;
    --user=*) OPT_USER=${1#*=}; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "Error: must be run as root (use sudo)" >&2; exit 1; }
say() { printf '  - %s\n' "$*"; }

U=$OPT_USER
if [ -z "$U" ] && [ -f "$UNIT_PATH" ]; then U=$(sed -n 's/^User=//p' "$UNIT_PATH" | head -n 1); fi
if [ -z "$U" ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then U=$SUDO_USER; fi
if [ -z "$U" ]; then U=$(getent passwd 1000 | cut -d: -f1 || true); fi
UHOME=
if [ -n "$U" ] && id "$U" >/dev/null 2>&1; then UHOME=$(getent passwd "$U" | cut -d: -f6); fi

echo "Removing HeadsUp display driver${U:+ (user $U)}:"

if command -v systemctl >/dev/null; then
  systemctl disable --now "$UNIT" >/dev/null 2>&1 || true
  systemctl stop headsup-driver-update-check.timer >/dev/null 2>&1 || true
  rm -f "$UNIT_PATH"
  systemctl daemon-reload || true
  systemctl reset-failed "$UNIT" >/dev/null 2>&1 || true
  say "stopped and removed $UNIT"
fi

if [ -n "$U" ] && id "$U" >/dev/null 2>&1; then
  if pkill -TERM -u "$U" -f "$KIOSK_MARK" 2>/dev/null; then
    sleep 3  # the kiosk closes Chromium on SIGTERM
    pkill -KILL -u "$U" -f "$KIOSK_MARK" 2>/dev/null || true
    say "stopped the running kiosk"
  fi
  rm -f "/run/user/$(id -u "$U")"/headsup-kiosk.* 2>/dev/null || true
fi

if [ -n "$UHOME" ] && [ -d "$UHOME" ]; then
  rm -f "$UHOME/.config/autostart/headsup-kiosk.desktop"
  for f in "$UHOME/.config/labwc/autostart" "$UHOME/.config/lxsession/LXDE-pi/autostart"; do
    if [ -f "$f" ] && grep -qF "$KIOSK_MARK" "$f"; then
      sed -i "\#$KIOSK_MARK#d" "$f"
    fi
  done
  WF="$UHOME/.config/wayfire.ini"
  if [ -f "$WF" ] && grep -q '^[[:space:]]*headsup_kiosk[[:space:]]*=' "$WF"; then
    sed -i '/^[[:space:]]*headsup_kiosk[[:space:]]*=/d' "$WF"
  fi
  say "removed kiosk autostart entries"
  if [ $KEEP_STATE -eq 0 ]; then
    rm -rf "$UHOME/.local/share/headsup-driver" "$UHOME/.local/state/headsup-driver"
    say "removed kiosk browser profile and logs"
  fi
fi

rm -f "$SUDOERS" "$NM_CONF" "$CONF"
say "removed $CONF, sudoers and NetworkManager drop-ins"
if [ $KEEP_STATE -eq 0 ]; then
  rm -rf "$STATE_DIR"
  say "removed $STATE_DIR (driver ID)"
else
  say "kept $STATE_DIR (driver ID)"
fi
# Remove the program last: this script may be running from $INSTALL_DIR (bash keeps it open).
rm -rf "$INSTALL_DIR"
say "removed $INSTALL_DIR"

cat <<'EOF'

Done. Left in place: chromium, unclutter, grim, scrot, desktop autologin, the raspi-config
screen-blanking setting and the wayfire [idle] timeouts. Reboot to return to the
normal desktop.
EOF
