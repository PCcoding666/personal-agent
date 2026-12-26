#!/bin/sh
# Capture the real /tasks page (local test service) for evidence.
# usage: snapshot_task.sh <taskId> <outPng>
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ID=${1:?taskId required}
OUT=${2:?output png required}
CHROME=${PA_CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}
[ -x "$CHROME" ] || { echo "Chrome not found: $CHROME" >&2; exit 1; }
PROFILE=$(mktemp -d /tmp/issue8-chrome.XXXXXX)
trap 'rm -rf "$PROFILE"' EXIT
"$CHROME" --headless=new --disable-gpu --use-mock-keychain --no-first-run --no-default-browser-check \
  --user-data-dir="$PROFILE" --window-size=1440,1200 --virtual-time-budget=7000 \
  --screenshot="$OUT" "http://127.0.0.1:8789/tasks#$(printf '%s' "$ID" | python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.stdin.read()))')" \
  >/dev/null 2>&1
echo "$OUT"
