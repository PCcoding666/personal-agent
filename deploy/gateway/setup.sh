#!/usr/bin/env bash
# 在服务器上运行（root）：装 Docker、构建网关镜像、启动容器。由 deploy.sh 调用。
#
# 环境变量：PA_SITE、PA_UPSTREAM、PA_TLS（见 Caddyfile）
set -euo pipefail
CADDY_VERSION=2.11.9
# 固定这个版本 Linux amd64 发布包的 SHA-512：校验文件和发布包来自同一处，只靠它防不了发布被篡改。
CADDY_SHA512=0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75
DIR=$(cd "$(dirname "$0")" && pwd)
: "${PA_SITE:?缺少 PA_SITE}" "${PA_UPSTREAM:?缺少 PA_UPSTREAM}" "${PA_TLS:?缺少 PA_TLS}"
case "$PA_TLS" in acme|internal) ;; *) echo "PA_TLS 只能是 acme 或 internal" >&2; exit 2 ;; esac
PA_IP=$(printf %s "$PA_SITE" | sed -E 's#^https://([0-9.]+).*#\1#')
PA_PORT=$(printf %s "$PA_SITE" | sed -nE 's#^https://[0-9.]+:([0-9]+)$#\1#p'); PA_PORT=${PA_PORT:-443}

for svc in derper tailscaled; do
  systemctl is-active --quiet "$svc" || echo "注意：$svc 当前没有运行（网关不依赖它，但这台机器上原本应该在跑）" >&2
done

if ! command -v docker >/dev/null; then
  echo "== 安装 Docker"
  # 网关用宿主机网络，不需要 Docker 改防火墙：关掉它对 iptables 的改动，免得影响 tailscale 和云电脑的规则。
  mkdir -p /etc/docker
  cat > /etc/docker/daemon.json <<'JSON'
{"iptables": false, "ip6tables": false, "bridge": "none", "log-driver": "json-file", "log-opts": {"max-size": "10m", "max-file": "3"}}
JSON
  apt-get update -q >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q docker.io >/dev/null
  systemctl enable --now docker
fi

IMAGE="pa-gateway:$CADDY_VERSION"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  # 镜像只在换 Caddy 版本时构建一次；只改配置时不用再下载（国内服务器下载 GitHub 发布包时快时慢）。
  BUILD=$(mktemp -d); trap 'rm -rf "$BUILD"' EXIT
  echo "== 下载 Caddy $CADDY_VERSION 并核对校验和"
  base="https://github.com/caddyserver/caddy/releases/download/v$CADDY_VERSION"
  tarball="caddy_${CADDY_VERSION}_linux_amd64.tar.gz"
  fetch() { curl -fsSL --retry 5 --retry-all-errors --connect-timeout 15 --max-time 300 -o "$1" "$2"; }
  fetch "$BUILD/$tarball" "$base/$tarball"
  echo "$CADDY_SHA512  $BUILD/$tarball" | sha512sum -c --quiet -
  tar -xzf "$BUILD/$tarball" -C "$BUILD" caddy
  cp /etc/ssl/certs/ca-certificates.crt "$DIR/Dockerfile" "$BUILD/"
  echo "== 构建镜像"
  docker build -q --network none -t "$IMAGE" "$BUILD" >/dev/null
fi

echo "== 检查配置"
# 用同一个镜像检查配置，有错就不替换正在跑的容器。
install -d -m 755 /etc/pa-gateway
install -m 644 "$DIR/Caddyfile" /etc/pa-gateway/Caddyfile.new
docker run --rm --network none -v /etc/pa-gateway/Caddyfile.new:/etc/caddy/Caddyfile:ro \
  -e PA_IP="$PA_IP" -e PA_SITE="$PA_SITE" -e PA_UPSTREAM="$PA_UPSTREAM" -e PA_TLS="$PA_TLS" \
  --tmpfs /data --tmpfs /config \
  --entrypoint /usr/bin/caddy "$IMAGE" validate --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null
mv /etc/pa-gateway/Caddyfile.new /etc/pa-gateway/Caddyfile

if id -u pa-desk >/dev/null 2>&1; then
  echo "== 端口保护"
  # 云电脑的浏览器用户 pa-desk 能绑 1024 以上的端口。网关重启的几秒里它若抢先占住站点端口，
  # 就能冒充登录页骗邀请码。这条规则让 pa-desk 从站点端口发出的包一律被拒绝（TCP 和 HTTP/3 用的 UDP）。
  install -m 755 /dev/stdin /usr/local/sbin/pa-gateway-guard <<'GUARD'
#!/usr/bin/env bash
set -euo pipefail
port=$(cat /etc/pa-gateway/port)
uid=$(id -u pa-desk)
for ipt in iptables ip6tables; do
  command -v $ipt >/dev/null && $ipt -S >/dev/null 2>&1 || continue
  for proto in tcp udp; do
    rule=(OUTPUT -m owner --uid-owner "$uid" -p $proto --sport "$port" -m comment --comment pa-gateway-guard -j REJECT)
    $ipt -C "${rule[@]}" 2>/dev/null || $ipt -I "${rule[@]}"
  done
done
GUARD
  cat > /etc/systemd/system/pa-gateway-guard.service <<'UNIT'
[Unit]
Description=PA gateway: keep the cloud-computer user off the gateway port
After=network-online.target pa-computer-firewall.service
Before=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/pa-gateway-guard
[Install]
WantedBy=multi-user.target
UNIT
  # 换端口时先撤掉旧端口的规则。
  for ipt in iptables ip6tables; do
    command -v $ipt >/dev/null && $ipt -S >/dev/null 2>&1 || continue
    { $ipt -S OUTPUT | grep -- '--comment pa-gateway-guard' || true; } | sed 's/^-A/-D/' | while read -r r; do eval "$ipt $r"; done
  done
  echo "$PA_PORT" > /etc/pa-gateway/port
  systemctl daemon-reload
  systemctl enable -q pa-gateway-guard.service
  systemctl restart pa-gateway-guard.service
fi

echo "== 启动容器"
mkdir -p /var/lib/pa-gateway/data /var/lib/pa-gateway/config
docker rm -f pa-gateway >/dev/null 2>&1 || true
docker run -d --name pa-gateway --restart unless-stopped --network host \
  --read-only --tmpfs /tmp --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges \
  --memory 160m --pids-limit 200 \
  -e PA_IP="$PA_IP" -e PA_SITE="$PA_SITE" -e PA_UPSTREAM="$PA_UPSTREAM" -e PA_TLS="$PA_TLS" \
  -v /var/lib/pa-gateway/data:/data -v /var/lib/pa-gateway/config:/config \
  -v /etc/pa-gateway/Caddyfile:/etc/caddy/Caddyfile:ro \
  "$IMAGE" >/dev/null
sleep 4
if [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' pa-gateway 2>/dev/null)" != "true 0" ]; then
  echo "网关容器没有正常运行：" >&2; docker logs --tail 30 pa-gateway >&2 || true; exit 1
fi
docker ps --filter name=pa-gateway --format '{{.Names}} {{.Status}}'
docker logs --tail 15 pa-gateway 2>&1 | sed -E 's/"(ts|logger)":[^,]*,//g' | cut -c1-240
