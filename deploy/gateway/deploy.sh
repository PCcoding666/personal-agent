#!/usr/bin/env bash
# 把 PA 公网网关部署到一台 Ubuntu 24.04 服务器（Docker 里跑 Caddy）。在本机仓库根目录运行。
#
#   deploy/gateway/deploy.sh --site <对外地址> --upstream <tailnet 地址:端口> [--tls acme|internal] -- <ssh 参数…>
#   例：deploy/gateway/deploy.sh --site https://203.0.113.10 --upstream 100.64.0.5:8790 -- -i ~/.ssh/key root@203.0.113.10
#
# --tls acme      Let's Encrypt 短期 IP 证书（默认）。服务器的 80 和 443 必须能从公网访问。
# --tls internal  Caddy 自签证书，访客第一次打开会看到浏览器警告。
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
SITE=""; UPSTREAM=""; TLS=acme
while [ $# -gt 0 ]; do
  case "$1" in
    --site) SITE=$2; shift ;;
    --upstream) UPSTREAM=$2; shift ;;
    --tls) TLS=$2; shift ;;
    --) shift; break ;;
    *) echo "未知参数：$1（ssh 参数写在 -- 之后）" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$SITE" ] && [ -n "$UPSTREAM" ] && [ $# -gt 0 ] || { echo "用法见脚本开头" >&2; exit 2; }
[[ "$SITE" =~ ^https://[0-9.]+(:[0-9]+)?$ ]] || { echo "--site 写成 https://<公网 IPv4>[:端口]" >&2; exit 2; }
case "$TLS" in acme|internal) ;; *) echo "--tls 只能是 acme 或 internal" >&2; exit 2 ;; esac
[[ "$UPSTREAM" =~ ^100\.[0-9.]+:[0-9]+$ ]] || { echo "--upstream 写成 <tailnet 地址>:<端口>，例如 100.64.0.5:8790" >&2; exit 2; }
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=20 "$@")

echo "== 传网关文件"
COPYFILE_DISABLE=1 tar -C "$ROOT/deploy" --no-xattrs -czf - gateway \
  | "${SSH[@]}" 'mkdir -p /opt/pa-gateway && rm -rf /opt/pa-gateway/gateway && tar -xzf - -C /opt/pa-gateway'
echo "== 运行安装脚本"
"${SSH[@]}" "PA_SITE='$SITE' PA_UPSTREAM='$UPSTREAM' PA_TLS='$TLS' bash /opt/pa-gateway/gateway/setup.sh"
