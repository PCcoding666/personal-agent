#!/usr/bin/env bash
# 在服务器上运行（root）：装 Docker、构建网关镜像、启动容器。由 deploy.sh 调用。
#
# 环境变量：PA_SITE、PA_UPSTREAM、PA_TLS（见 Caddyfile）
set -euo pipefail
CADDY_VERSION=2.11.9
DIR=$(cd "$(dirname "$0")" && pwd)
: "${PA_SITE:?缺少 PA_SITE}" "${PA_UPSTREAM:?缺少 PA_UPSTREAM}" "${PA_TLS:?缺少 PA_TLS}"
case "$PA_TLS" in acme|internal) ;; *) echo "PA_TLS 只能是 acme 或 internal" >&2; exit 2 ;; esac
PA_IP=$(printf %s "$PA_SITE" | sed -E 's#^https://([0-9.]+).*#\1#')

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
  fetch "$BUILD/checksums.txt" "$base/caddy_${CADDY_VERSION}_checksums.txt"
  (cd "$BUILD" && grep " $tarball\$" checksums.txt | sha512sum -c --quiet -)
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
  --entrypoint /usr/bin/caddy "$IMAGE" adapt --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null
mv /etc/pa-gateway/Caddyfile.new /etc/pa-gateway/Caddyfile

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
sleep 3
docker ps --filter name=pa-gateway --format '{{.Names}} {{.Status}}'
docker logs --tail 15 pa-gateway 2>&1 | sed -E 's/"(ts|logger)":[^,]*,//g' | cut -c1-240
