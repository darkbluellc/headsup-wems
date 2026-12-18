#!/bin/bash
# headsup-update: the root half of the driver's self-update (see README.md, "Updating").
#
# install.sh puts this next to headsup_driver.py, owned by root, and lets the desktop user
# run exactly "headsup-update apply" and "headsup-update confirm" through sudo. It never
# takes a file name from the caller: the new program arrives on standard input, and
# everything it writes is in its own root-owned directory.
#
#   apply             (agent, via sudo) keep the current driver as .previous, install the
#                     one on standard input, and start a timer that runs "check"
#   confirm           (agent, via sudo) the new version has reached the server: keep it
#   check             (timer) if the update was not confirmed in time, put the previous
#                     version back and restart the agent
#   check --starting  (agent service, before every start) the same test, plus a limit on
#                     how many times an unconfirmed version may be started; never restarts
#   status            say whether an update is waiting to be confirmed
#
# This file is not replaced by a self-update; re-run install.sh to change it.
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin

DIR=$(cd "$(dirname "$0")" && pwd -P) || exit 1
DRIVER=$DIR/headsup_driver.py
PREVIOUS=$DIR/headsup_driver.py.previous
MARKER=$DIR/.update-pending       # line 1: when it was applied (epoch); line 2: starts since
UNIT=headsup-driver-agent.service
TIMER=headsup-driver-update-check
DEADLINE=300                      # seconds the new version has to reach the server
MAX_STARTS=4                      # starts allowed before that (a crash loop uses these up)
MAX_BYTES=2097152

say() { echo "$*"; logger -t headsup-update -- "$*" 2>/dev/null || true; }
die() { echo "headsup-update: $*" >&2; exit 1; }
need_write() { [ -w "$DIR" ] || die "must be run as root"; }
have_systemd() { [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; }
version_of() { sed -n 's/^VERSION = "\(.*\)"$/\1/p' "$1" 2>/dev/null | head -n 1; }
stop_timer() {
  if have_systemd; then
    systemctl stop "$TIMER.timer" >/dev/null 2>&1
    systemctl reset-failed "$TIMER.service" >/dev/null 2>&1
  fi
  return 0
}

apply() {
  need_write
  [ -f "$DRIVER" ] || die "the driver is not installed in $DIR"
  [ ! -f "$MARKER" ] || die "an earlier update is still waiting to be confirmed"
  local py tmp size
  py=$(command -v python3) || die "python3 was not found"
  tmp=$(mktemp "$DIR/.update.XXXXXX") || die "could not create a temporary file"
  trap 'rm -f "$tmp"' EXIT
  head -c $((MAX_BYTES + 1)) > "$tmp" || die "could not read the update"
  size=$(wc -c < "$tmp" | tr -d ' ')
  [ "$size" -gt 0 ] || die "no update was given"
  [ "$size" -le "$MAX_BYTES" ] || die "the update is too large"
  grep -q '^VERSION = "' "$tmp" || die "the update is not the driver program"
  "$py" -c 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())' "$tmp" >/dev/null 2>&1 \
    || die "the update failed a syntax check"

  { cp -p "$DRIVER" "$PREVIOUS.tmp" && mv -f "$PREVIOUS.tmp" "$PREVIOUS"; } || die "could not keep the current version"
  chmod 0755 "$tmp"
  if [ "$(id -u)" -eq 0 ]; then chown 0:0 "$tmp"; fi
  # The marker goes down before the swap, so a new version can never be in place unwatched.
  printf '%s\n0\n' "$(date +%s)" > "$MARKER" || die "could not record the update"
  mv -f "$tmp" "$DRIVER" || { rm -f "$MARKER"; die "could not install the update"; }
  trap - EXIT

  stop_timer
  if have_systemd && command -v systemd-run >/dev/null 2>&1; then
    systemd-run --quiet --collect --unit="$TIMER" --on-active="$((DEADLINE + 15))" \
      --timer-property=AccuracySec=1s "$DIR/headsup-update" check >/dev/null 2>&1 \
      || say "warning: could not schedule the rollback check"
  fi
  say "installed driver $(version_of "$DRIVER") (was $(version_of "$PREVIOUS")); it has ${DEADLINE}s to reach the server"
}

confirm() {
  need_write
  if [ -f "$MARKER" ]; then
    rm -f "$MARKER"
    stop_timer
    say "update confirmed: running driver $(version_of "$DRIVER")"
  else
    echo "nothing to confirm"
  fi
}

check() {
  [ -f "$MARKER" ] || exit 0
  need_write
  local applied starts age why= bad
  applied=$(sed -n 1p "$MARKER"); starts=$(sed -n 2p "$MARKER")
  case "$applied" in ''|*[!0-9]*) applied=0 ;; esac
  case "$starts" in ''|*[!0-9]*) starts=0 ;; esac
  age=$(( $(date +%s) - applied ))
  if [ "${1:-}" = --starting ]; then
    starts=$((starts + 1))
    printf '%s\n%s\n' "$applied" "$starts" > "$MARKER"
    if [ "$starts" -gt "$MAX_STARTS" ]; then why="it was started $((starts - 1)) times without reaching the server"; fi
  fi
  if [ -z "$why" ] && [ "$age" -ge "$DEADLINE" ]; then why="it did not reach the server within ${DEADLINE}s"; fi
  [ -n "$why" ] || exit 0

  if [ -f "$PREVIOUS" ]; then
    bad=$(version_of "$DRIVER")
    { cp -p "$PREVIOUS" "$DIR/.rollback.tmp" && mv -f "$DIR/.rollback.tmp" "$DRIVER"; } \
      || die "could not restore the previous version"
    say "driver $bad was rolled back to $(version_of "$DRIVER"): $why"
  else
    say "the update was not confirmed ($why), but there is no previous version to restore"
  fi
  rm -f "$MARKER"
  if [ "${1:-}" != --starting ] && have_systemd; then systemctl restart "$UNIT" >/dev/null 2>&1; fi
  exit 0
}

status() {
  if [ -f "$MARKER" ]; then
    echo "driver $(version_of "$DRIVER") is waiting to be confirmed (applied at $(sed -n 1p "$MARKER"), started $(sed -n 2p "$MARKER") times)"
  else
    echo "driver $(version_of "$DRIVER"); nothing pending"
  fi
}

case "${1:-}" in
  apply)   apply ;;
  confirm) confirm ;;
  check)   check "${2:-}" ;;
  status)  status ;;
  *)       die "usage: headsup-update apply|confirm|check [--starting]|status" ;;
esac
