#!/bin/sh
set -eu

TARGET_HOST=${1:-}
TARGET_PORT=${2:-554}
LISTEN_PORT=${3:-18554}
LABEL=pl.imou-camera-viewer.runtime-helper
APP_DIR="$HOME/Library/Application Support/Imou Camera Viewer"
HELPER_PATH="$APP_DIR/macos_runtime_helper.py"
PLIST_PATH="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_PATH="$APP_DIR/runtime-helper.log"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
UID_VALUE=$(id -u)

case "$TARGET_HOST" in
  ""|*[!A-Za-z0-9._:-]*)
    echo "Podaj bezpieczny adres IP lub nazwe NVR jako pierwszy argument." >&2
    exit 2
    ;;
esac
case "$TARGET_PORT:$LISTEN_PORT" in
  *[!0-9:]*|:*)
    echo "Port docelowy i lokalny musza byc liczbami." >&2
    exit 2
    ;;
esac

mkdir -p "$APP_DIR" "$HOME/Library/LaunchAgents"
install -m 700 "$SCRIPT_DIR/macos_runtime_helper.py" "$HELPER_PATH"

TMP_PLIST=$(mktemp "${TMPDIR:-/tmp}/imou-runtime-helper.XXXXXX")
trap 'rm -f "$TMP_PLIST"' EXIT HUP INT TERM
plutil -create xml1 "$TMP_PLIST"
plutil -insert Label -string "$LABEL" "$TMP_PLIST"
plutil -insert ProgramArguments -xml '<array/>' "$TMP_PLIST"
plutil -insert ProgramArguments.0 -string /usr/bin/python3 "$TMP_PLIST"
plutil -insert ProgramArguments.1 -string "$HELPER_PATH" "$TMP_PLIST"
plutil -insert ProgramArguments.2 -string --target-host "$TMP_PLIST"
plutil -insert ProgramArguments.3 -string "$TARGET_HOST" "$TMP_PLIST"
plutil -insert ProgramArguments.4 -string --target-port "$TMP_PLIST"
plutil -insert ProgramArguments.5 -string "$TARGET_PORT" "$TMP_PLIST"
plutil -insert ProgramArguments.6 -string --listen-port "$TMP_PLIST"
plutil -insert ProgramArguments.7 -string "$LISTEN_PORT" "$TMP_PLIST"
plutil -insert RunAtLoad -bool true "$TMP_PLIST"
plutil -insert KeepAlive -bool true "$TMP_PLIST"
plutil -insert ProcessType -string Background "$TMP_PLIST"
plutil -insert StandardOutPath -string "$LOG_PATH" "$TMP_PLIST"
plutil -insert StandardErrorPath -string "$LOG_PATH" "$TMP_PLIST"
install -m 600 "$TMP_PLIST" "$PLIST_PATH"

launchctl bootout "gui/$UID_VALUE/$LABEL" >/dev/null 2>&1 || true
# bootout returns before the job is gone; bootstrapping too early fails with "5: Input/output error"
i=0
while launchctl print "gui/$UID_VALUE/$LABEL" >/dev/null 2>&1 && [ "$i" -lt 50 ]; do
  sleep 0.2
  i=$((i + 1))
done
i=0
until launchctl bootstrap "gui/$UID_VALUE" "$PLIST_PATH" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 10 ]; then
    echo "Nie udalo sie zaladowac pomocnika (launchctl bootstrap)." >&2
    exit 1
  fi
  sleep 1
done
launchctl kickstart -k "gui/$UID_VALUE/$LABEL"
echo "Pomocnik RTSP zostal zainstalowany i uruchomiony."
