#!/usr/bin/env bash
# 把 PA 的公网站点接进 SEL 服务器上已有的 Caddy。在本机仓库根目录运行。
#
#   deploy/gateway/deploy.sh --domain <域名> --upstream <Mac 的 tailnet 地址:端口> -- <ssh 参数…>
#   例：deploy/gateway/deploy.sh --domain pa.example.com --upstream 100.64.0.5:8790 -- root@203.0.113.10
#
# 前提：域名已解析到这台服务器；SEL 的 Caddyfile 里有 import /etc/super-error-log/sites.d/*.caddy。
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
DOMAIN=""; UPSTREAM=""
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN=${2:-}; [ $# -gt 1 ] && shift ;;
    --upstream) UPSTREAM=${2:-}; [ $# -gt 1 ] && shift ;;
    --) shift; break ;;
    *) echo "未知参数：$1（ssh 参数写在 -- 之后）" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$DOMAIN" ] && [ -n "$UPSTREAM" ] && [ $# -gt 0 ] || { echo "用法见脚本开头" >&2; exit 2; }
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || { echo "--domain 不是合法的小写域名" >&2; exit 2; }
OCT='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
PORT='([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])'
[[ "$UPSTREAM" =~ ^100\.$OCT\.$OCT\.$OCT:$PORT$ ]] || { echo "--upstream 写成 <tailnet 地址>:<端口>，例如 100.64.0.5:8790" >&2; exit 2; }
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=20 "$@")

site=$(sed -e "s/__DOMAIN__/$DOMAIN/" -e "s/__UPSTREAM__/$UPSTREAM/" "$ROOT/deploy/gateway/pa.caddy")
tmp=$("${SSH[@]}" 'f=$(mktemp); cat > "$f"; echo "$f"' <<<"$site")
# 第二次连接没连上时，服务器上的临时文件留在 /tmp（只含站点配置，无密钥），下次部署会另建一个。
"${SSH[@]}" "bash -s -- '$DOMAIN' '$UPSTREAM' '$tmp'; rc=\$?; rm -f '$tmp'; exit \$rc" < "$ROOT/deploy/gateway/remote.sh"
