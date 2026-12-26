#!/bin/sh
# Start the isolated Issue 8 test PA service (never 8788). Does not touch the phone by itself.
# usage: start_service.sh [config.test.json|config.portal.json|config.fault.json]
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$HERE/../../.." && pwd)
CFG=${1:-config.test.json}
case "$CFG" in
  config.test.json|config.portal.json|config.fault.json) ;;
  *) echo "refusing unexpected config: $CFG" >&2; exit 2 ;;
esac
if [ -f "$HERE/pa.pid" ]; then
  OLD=$(cat "$HERE/pa.pid" 2>/dev/null || true)
  if [ -n "${OLD:-}" ] && ps -p "$OLD" -o command= 2>/dev/null | grep -q "issue8-真机验收/src/main.ts"; then
    kill "$OLD" 2>/dev/null || true
    sleep 1
  fi
fi
cd "$ROOT"
nohup ./bin/pa --config "$HERE/$CFG" >> "$HERE/pa.log" 2>&1 &
echo $! > "$HERE/pa.pid"
i=0
while [ $i -lt 20 ]; do
  if curl -sS -m 1 http://127.0.0.1:8789/api/state >/dev/null 2>&1; then
    echo "test service ready on http://127.0.0.1:8789 config=$CFG pid=$(cat "$HERE/pa.pid")"
    exit 0
  fi
  i=$((i+1)); sleep 0.5
done
echo "test service did not become ready; see $HERE/pa.log" >&2
exit 1
