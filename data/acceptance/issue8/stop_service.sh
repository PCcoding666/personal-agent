#!/bin/sh
# Stop only the isolated Issue 8 test PA service (never 8788).
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ ! -f "$HERE/pa.pid" ]; then
  echo "no pa.pid"
  exit 0
fi
PID=$(cat "$HERE/pa.pid" 2>/dev/null || true)
if [ -n "${PID:-}" ] && ps -p "$PID" -o command= 2>/dev/null | grep -q "issue8-真机验收/src/main.ts"; then
  kill "$PID" 2>/dev/null || true
  sleep 1
  if ps -p "$PID" >/dev/null 2>&1; then kill -9 "$PID" 2>/dev/null || true; fi
  echo "stopped test service pid=$PID"
else
  echo "test service not running for recorded pid"
fi
rm -f "$HERE/pa.pid" "$HERE/server.json"
