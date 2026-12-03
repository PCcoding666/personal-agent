#!/usr/bin/env bash
# 在服务器上运行（root），由 deploy.sh 通过标准输入送来。参数：<域名> <上游>；站点文件内容从文件 $SITE_NEW 读。
# 换上新的站点文件 → 用 SEL 自己的 Caddy 检查整份配置 → 重启 SEL 的 Caddy → 确认 SEL 和 PA 都在答应。
# 任何一步失败都换回原来的文件并重启，保证 SEL 的入口不因 PA 而中断。
set -euo pipefail
DOMAIN=$1 UPSTREAM=$2 SITE_NEW=$3
UNIT=super-error-log-caddy
DIR=/etc/super-error-log/sites.d
FILE=$DIR/pa.caddy
CADDY=/usr/local/bin/caddy
CONF=$(systemctl show "$UNIT" -p ExecStart --value | grep -oE -- '--config [^ ;]+' | head -1 | cut -d' ' -f2)
[ -n "$CONF" ] && [ -f "$CONF" ] || { echo "找不到 $UNIT 的 Caddyfile" >&2; exit 1; }
grep -qF "import $DIR/*.caddy" "$CONF" || { echo "SEL 的 Caddyfile 还没有 import $DIR/*.caddy，先等 SEL 那边发布这一行" >&2; exit 1; }
SEL_HOST=$(grep -oE '^[a-z0-9.-]+\.[a-z]+ \{' "$CONF" | head -1 | cut -d' ' -f1)

install -d -m 755 "$DIR"
BACKUP=""
if [ -f "$FILE" ]; then BACKUP=$(mktemp); cp -p "$FILE" "$BACKUP"; fi
rollback() {
  echo "== 换回原来的站点文件并重启" >&2
  if [ -n "$BACKUP" ]; then cp -p "$BACKUP" "$FILE"; else rm -f "$FILE"; fi
  systemctl restart "$UNIT" || true
  sleep 2; systemctl is-active "$UNIT" >&2 || true
}
install -m 644 "$SITE_NEW" "$FILE"

echo "== 用 SEL 的 Caddy 检查整份配置"
# 和服务同一个用户、同一套环境变量（证书存储位置等）。
ENVS=$(systemctl show "$UNIT" -p Environment --value)
if ! env $ENVS runuser -u caddy -- "$CADDY" validate --config "$CONF" >/tmp/pa-gateway-validate.log 2>&1; then
  tail -5 /tmp/pa-gateway-validate.log >&2; rollback; exit 1
fi

echo "== 重启 $UNIT"
systemctl restart "$UNIT"
sleep 3
sel=$(curl -s -o /dev/null -m 10 -w '%{http_code}' --resolve "$SEL_HOST:443:127.0.0.1" "https://$SEL_HOST/" || true)
if ! systemctl is-active --quiet "$UNIT" || [ "$sel" = 000 ]; then
  echo "重启后 SEL 没有正常应答（$SEL_HOST → $sel）" >&2; journalctl -u "$UNIT" -n 15 --no-pager >&2 || true; rollback; exit 1
fi
echo "SEL $SEL_HOST → $sel"

echo "== 等 $DOMAIN 的证书"
for _ in $(seq 1 30); do
  code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/login" || true)
  [ "$code" != 000 ] && break
  sleep 3
done
echo "PA $DOMAIN/login → ${code:-000}（200 正常；503 是网关在、Mac 上的 PA 没连上）"
journalctl -u "$UNIT" --since "-3 min" --no-pager -o cat | grep -E "\"identifier\":\"$DOMAIN\"" | grep -oE '"msg":"[^"]+"' | sort -u | head -5
rm -f "$BACKUP"
