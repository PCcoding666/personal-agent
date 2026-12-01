#!/usr/bin/env bash
# 云电脑的图形会话：Xtigervnc（只听本机）加 openbox。任何一个退出都整体退出，由 systemd 重启。
# 启动时关闭观看者的鼠标键盘：默认是「云端接管（Agent）」，观看的人只能看。常驻服务会按保存的控制模式再设一次。
# 鼠标用 TigerVNC 的 AcceptPointerEvents（可在运行时修改）；键盘的 AcceptKeyEvents 运行时改不了，改为停用 X 里的 VNC 键盘设备。
# 不要用 xinput 停用「TigerVNC pointer」：Xtigervnc 1.13 会在下一帧崩溃。
set -euo pipefail
export HOME=/home/pa-desk
export XAUTHORITY=$HOME/.Xauthority
GEOMETRY=${PA_GEOMETRY:-1280x800}

rm -f /tmp/.X1-lock /tmp/.X11-unix/X1 2>/dev/null || true
touch "$XAUTHORITY" && chmod 600 "$XAUTHORITY"
xauth -q remove :1 2>/dev/null || true
xauth -q add :1 . "$(mcookie)"

Xtigervnc :1 -geometry "$GEOMETRY" -depth 24 -rfbport 5901 -localhost=1 -SecurityTypes VncAuth -PasswordFile /etc/pa-computer/vnc.passwd \
  -AlwaysShared=1 -AcceptSetDesktopSize=0 -AcceptPointerEvents=0 -AcceptCutText=0 -SendCutText=0 \
  -auth "$XAUTHORITY" -desktop pa-computer &
for _ in $(seq 100); do [ -S /tmp/.X11-unix/X1 ] && break; sleep 0.1; done
[ -S /tmp/.X11-unix/X1 ] || { echo "X 没有启动" >&2; exit 1; }

export DISPLAY=:1
xinput disable "TigerVNC keyboard"
xsetroot -solid '#1f2937' || true
openbox &
wait -n
