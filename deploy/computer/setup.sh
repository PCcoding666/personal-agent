#!/usr/bin/env bash
# 云电脑安装脚本：在一台 Ubuntu 24.04 ECS 上装好桌面、Chrome、Node 和 systemd 单元。
# 以 root 运行，可重复执行。代码需已放在 /opt/pa-computer/app（deploy.sh 会先传过去）。
set -euo pipefail

APP=/opt/pa-computer/app
NODE_DIR=/opt/pa-computer/node
NODE_MIRROR=${PA_NODE_MIRROR:-https://npmmirror.com/mirrors/node}
NODE_SUMS_URL=${PA_NODE_SUMS_URL:-https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt}
CHROME_DEB_URL=${PA_CHROME_DEB_URL:-https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb}
SWAP_MB=${PA_SWAP_MB:-2048}
HERE=$APP/deploy/computer

[ "$(id -u)" = 0 ] || { echo "需要 root" >&2; exit 1; }
[ -f "$HERE/setup.sh" ] || { echo "没有找到 $HERE，先运行 deploy.sh 传代码" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }

# Tailscale 的防火墙会丢掉 100.64.0.0/10 的非 tailnet 包，阿里云的内网 DNS、软件源和元数据正好在这个段里。
if iptables -S ts-input >/dev/null 2>&1 && ip route get 100.100.2.136 2>/dev/null | grep -qv tailscale0; then
  say "阿里云内网回包放行（Tailscale 与 100.100.0.0/16 冲突）"
  install -m 0755 "$HERE/aliyun-tailscale-dns.sh" /usr/local/sbin/pa-aliyun-tailscale-dns
  install -m 0644 "$HERE/systemd/pa-aliyun-tailscale-dns.service" "$HERE/systemd/pa-aliyun-tailscale-dns.timer" /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable --now pa-aliyun-tailscale-dns.service pa-aliyun-tailscale-dns.timer >/dev/null
  resolvectl reset-server-features 2>/dev/null || true
fi

if [ "$SWAP_MB" -gt 0 ] && ! swapon --show=NAME --noheadings | grep -q .; then
  say "加 ${SWAP_MB}M swap"
  fallocate -l "${SWAP_MB}M" /swapfile-pa && chmod 600 /swapfile-pa && mkswap -q /swapfile-pa && swapon /swapfile-pa
  grep -q '^/swapfile-pa ' /etc/fstab || echo '/swapfile-pa none swap sw 0 0' >> /etc/fstab
fi

say "系统软件包"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  tigervnc-standalone-server tigervnc-common tigervnc-tools openbox novnc websockify \
  xauth xinput x11-xserver-utils x11-utils xterm dbus-x11 \
  fonts-noto-cjk fonts-liberation fonts-noto-color-emoji \
  ca-certificates curl xz-utils iptables >/dev/null

if ! command -v google-chrome >/dev/null; then
  say "Chrome"
  curl -fsSL -o /tmp/pa-chrome.deb "$CHROME_DEB_URL"
  apt-get install -y -qq /tmp/pa-chrome.deb >/dev/null
  rm -f /tmp/pa-chrome.deb
fi

if ! "$NODE_DIR/bin/node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
  say "Node.js 24"
  # 校验值取自 nodejs.org，安装包可以走镜像下载：镜像上的文件被换掉时校验对不上。
  sums=$(curl -fsSL "$NODE_SUMS_URL")
  line=$(printf '%s\n' "$sums" | grep -E ' node-v24\.[0-9.]+-linux-x64\.tar\.xz$' | head -1)
  sha=${line%% *}; file=${line##* }
  [ -n "$file" ] || { echo "没有找到 Node 24 的 linux-x64 包" >&2; exit 1; }
  version=$(printf '%s' "$file" | sed -E 's/^node-(v[0-9.]+)-linux.*/\1/')
  curl -fsSL -o "/tmp/$file" "$NODE_MIRROR/$version/$file" || curl -fsSL -o "/tmp/$file" "https://nodejs.org/dist/$version/$file"
  echo "$sha  /tmp/$file" | sha256sum -c --quiet
  rm -rf "$NODE_DIR" && mkdir -p "$NODE_DIR"
  tar -xJf "/tmp/$file" -C "$NODE_DIR" --strip-components=1 --no-same-owner
  rm -f "/tmp/$file"
fi
# 官方包里的文件属主不是 root。常驻服务用这个 node 运行，它必须只有 root 能改。
chown -R root:root "$NODE_DIR" && chmod -R go-w "$NODE_DIR"

if [ "${1:-}" = "--packages-only" ]; then
  say "依赖已装好（--packages-only，未建用户和服务）"
  echo "  Chrome $(google-chrome --version 2>/dev/null | awk '{print $3}')；Node $("$NODE_DIR/bin/node" -v)"
  exit 0
fi

say "用户和目录"
# pa-ctl 跑常驻服务并持有模型密钥；pa-desk 跑桌面、浏览器和 Agent 的 shell，读不到密钥。
getent group pa-computer >/dev/null || groupadd --system pa-computer
id pa-ctl >/dev/null 2>&1 || useradd --system --home-dir /var/lib/pa-computer --shell /usr/sbin/nologin pa-ctl
id pa-desk >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin pa-desk
# pa-desk 不能自己登录，也不能排计划任务：那样起的进程不在资源上限和单元的限制里。
usermod --shell /usr/sbin/nologin pa-desk
passwd -l pa-desk >/dev/null
for deny in /etc/cron.deny /etc/at.deny; do grep -qx pa-desk "$deny" 2>/dev/null || echo pa-desk >> "$deny"; done
install -d -o pa-desk -g pa-desk -m 0750 /home/pa-desk
# 主目录里面的东西由 pa-desk 自己建。root 不在它能写的目录里按路径建文件或改属主：
# 它可以事先放一个符号链接，把这些操作引到系统文件上。
runuser -u pa-desk -- mkdir -p /home/pa-desk/work /home/pa-desk/Downloads
install -d -o root -g root -m 0755 /etc/pa-computer
[ -f /etc/pa-computer/env ] || install -o root -g root -m 0600 /dev/null /etc/pa-computer/env
[ -f /etc/pa-computer/config.json ] || install -o root -g root -m 0644 "$HERE/config.example.json" /etc/pa-computer/config.json
chown -R root:root "$APP" && chmod -R go-w "$APP" && chmod 0755 "$HERE"/*.sh
# VNC 密码：隧道在本机的端口没有别的鉴权，没有密码的话本机浏览器里任何网页都能连上去看桌面。
# 明文只给常驻服务（经带令牌的接口下发给工作台）。VNC 自己的密码文件放在 root 的目录里，pa-desk 只读。
if ! grep -q '^PA_VNC_PASSWORD=.' /etc/pa-computer/env; then
  echo "PA_VNC_PASSWORD=$(tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 8)" >> /etc/pa-computer/env
fi
grep -oP '^PA_VNC_PASSWORD=\K.*' /etc/pa-computer/env | tigervncpasswd -f > /etc/pa-computer/vnc.passwd.new
chown root:pa-desk /etc/pa-computer/vnc.passwd.new && chmod 0640 /etc/pa-computer/vnc.passwd.new
mv /etc/pa-computer/vnc.passwd.new /etc/pa-computer/vnc.passwd
runuser -u pa-desk -- rm -rf /home/pa-desk/.vnc

say "出站限制和 systemd 单元"
install -m 0755 "$HERE/firewall.sh" /usr/local/sbin/pa-computer-firewall
mem_kb=$(awk '/^MemTotal:/{print $2}' /proc/meminfo)
max_mb=$(( mem_kb * 65 / 100 / 1024 )); [ "$max_mb" -ge 900 ] || max_mb=900
high_mb=$(( max_mb * 85 / 100 ))
sed -e "s/@MEMORY_MAX@/${max_mb}M/" -e "s/@MEMORY_HIGH@/${high_mb}M/" "$HERE/systemd/pa-computer.slice" > /etc/systemd/system/pa-computer.slice
for unit in pa-computer-firewall.service pa-desktop.service pa-chrome.service pa-desk-helper.service pa-novnc.service pa-computer.service pa-computer.target; do
  install -m 0644 "$HERE/systemd/$unit" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
systemctl enable pa-computer.target pa-computer-firewall.service pa-desktop.service pa-chrome.service pa-desk-helper.service pa-novnc.service pa-computer.service >/dev/null
systemctl restart pa-computer-firewall.service
systemctl restart pa-desktop.service pa-desk-helper.service pa-novnc.service
systemctl restart pa-chrome.service
if grep -q '^PA_COMPUTER_TOKEN=.' /etc/pa-computer/env; then
  systemctl restart pa-computer.service
else
  echo "还没有写入访问令牌（/etc/pa-computer/env），常驻服务暂不启动。"
fi

say "完成"
sleep 3
systemctl --no-pager --plain --no-legend list-units 'pa-*' | awk '{print "  " $1, $3, $4}'
echo "  内存上限 ${max_mb}M；Chrome $(google-chrome --version 2>/dev/null | awk '{print $3}')；Node $("$NODE_DIR/bin/node" -v)"
