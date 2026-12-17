#!/bin/sh
set -eu

LABEL=pl.imou-camera-viewer.runtime-helper
APP_DIR="$HOME/Library/Application Support/Imou Camera Viewer"
PLIST_PATH="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_VALUE=$(id -u)

launchctl bootout "gui/$UID_VALUE/$LABEL" >/dev/null 2>&1 || true
rm -f "$PLIST_PATH" "$APP_DIR/macos_runtime_helper.py"
echo "Pomocnik RTSP zostal zatrzymany i usuniety. Log pozostaje w $APP_DIR."
