#!/bin/sh
# Start the loopback GPT-6.3-Astra adapter (persistent + Fast/priority) on 127.0.0.1:8792.
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if curl -sS -m 1 http://127.0.0.1:8792/health >/dev/null 2>&1; then
  echo "adapter already ready"
  exit 0
fi
cd "$HERE"
env -i PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin HOME="$HOME" LANG=en_US.UTF-8 \
  http_proxy=http://127.0.0.1:7890 https_proxy=http://127.0.0.1:7890 HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 \
  no_proxy=127.0.0.1,localhost NO_PROXY=127.0.0.1,localhost \
  PA_ASTRA_ADAPTER_PORT=8792 nohup /opt/homebrew/bin/python3 -I astra_adapter.py >> adapter.log 2>&1 &
echo $! > adapter.pid
i=0
while [ $i -lt 20 ]; do
  if curl -sS -m 1 http://127.0.0.1:8792/health >/dev/null 2>&1; then
    echo "adapter ready on http://127.0.0.1:8792"
    exit 0
  fi
  i=$((i+1)); sleep 0.5
done
echo "adapter did not become ready; see $HERE/adapter.log" >&2
exit 1
