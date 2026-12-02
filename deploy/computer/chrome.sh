#!/usr/bin/env bash
# 云电脑里的 Chrome：有界面，调试端口只听本机，配置目录持久保存（登录态跨任务保留）。
set -euo pipefail
export HOME=/home/pa-desk DISPLAY=:1 XAUTHORITY=/home/pa-desk/.Xauthority
PROFILE=$HOME/.config/pa-chrome
mkdir -p "$PROFILE" "$HOME/Downloads"
# 上次没有正常退出时不弹「恢复页面」提示。
sed -i 's/"exit_type":"Crashed"/"exit_type":"Normal"/; s/"exited_cleanly":false/"exited_cleanly":true/' "$PROFILE/Default/Preferences" 2>/dev/null || true

exec /usr/bin/google-chrome \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 \
  --user-data-dir="$PROFILE" \
  --no-first-run --no-default-browser-check --password-store=basic --hide-crash-restore-bubble \
  --window-position=0,0 --window-size="${PA_GEOMETRY_W:-1280},${PA_GEOMETRY_H:-800}" --start-maximized \
  --lang=zh-CN --disable-gpu --disable-dev-shm-usage --renderer-process-limit=3 \
  --disable-background-networking --disable-sync --disable-component-update --disable-extensions \
  --disable-features=Translate,MediaRouter,OptimizationHints,PrivacySandboxSettings4,ChromeWhatsNewUI \
  about:blank
