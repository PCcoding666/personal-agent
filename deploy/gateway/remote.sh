#!/usr/bin/env bash
# 在 SEL 服务器上运行（root），由 deploy.sh 通过标准输入送来。参数：<域名> <上游> <新站点文件的临时路径>。
#
# 1. 在临时副本里用 SEL 的 Caddy（caddy 用户、服务的环境）检查“SEL 配置 + 新站点”，此时服务器上什么都没改。
# 2. 换上新文件，重启 SEL 的 Caddy，确认 SEL 的域名入口有应答、IP 入口仍出示 App 固定的那张证书。
# 3. 第 2 步任何一处失败，或脚本被中途打断（含 SSH 断开），都换回原来的文件并重启。
# 站点文件没有变化时什么都不做，不重启 SEL。
set -euo pipefail
DOMAIN=$1 UPSTREAM=$2 SITE_NEW=$3
UNIT=super-error-log-caddy
DIR=/etc/super-error-log/sites.d
FILE=$DIR/pa.caddy
CADDY=/usr/local/bin/caddy
LOG=$(mktemp /tmp/pa-gateway-deploy.XXXXXX)
say() { echo "$@" | tee -a "$LOG"; }

CONF=$(systemctl show "$UNIT" -p ExecStart --value | grep -oE -- '--config [^ ;]+' | head -1 | cut -d' ' -f2 || true)
[ -n "$CONF" ] && [ -f "$CONF" ] || { echo "找不到 $UNIT 的 Caddyfile" >&2; exit 1; }
IMPORT_LINE="import $DIR/*.caddy"
grep -qxF "$IMPORT_LINE" "$CONF" || { echo "SEL 的 Caddyfile 还没有生效的一行 $IMPORT_LINE，先等 SEL 那边发布" >&2; exit 1; }
SEL_HOST=$(grep -oE '^[a-z0-9.-]+\.[a-z]+ \{' "$CONF" | head -1 | cut -d' ' -f1 || true)
IP_CERT=$(grep -oE '^\s*tls (/[^ ]+\.pem)' "$CONF" | head -1 | awk '{print $2}' || true)
[ -n "$SEL_HOST" ] && [ -n "$IP_CERT" ] && [ -f "$IP_CERT" ] || { echo "读不出 SEL 的域名或 IP 入口证书，停止" >&2; exit 1; }

if [ -f "$FILE" ] && cmp -s "$SITE_NEW" "$FILE"; then
  echo "站点文件没有变化，不重启 $UNIT"; rm -f "$LOG"; exit 0
fi

# 服务的环境原样带进检查（证书存储位置等）。服务没在运行时退回读单元里的 Environment。
ENVV=()
pid=$(systemctl show "$UNIT" -p MainPID --value)
if [ "${pid:-0}" != 0 ] && [ -r "/proc/$pid/environ" ]; then
  mapfile -d '' ENVV < "/proc/$pid/environ"
else
  read -r -a ENVV <<< "$(systemctl show "$UNIT" -p Environment --value)"
fi

say "== 在临时副本里检查配置"
WORK=$(mktemp -d /tmp/pa-gateway-check.XXXXXX)
cleanup_work() { rm -rf "$WORK"; }
mkdir "$WORK/sites"
for f in "$DIR"/*.caddy; do [ -e "$f" ] && [ "$f" != "$FILE" ] && cp "$f" "$WORK/sites/"; done
cp "$SITE_NEW" "$WORK/sites/pa.caddy"
sed "s#^import $DIR/\*\.caddy\$#import $WORK/sites/*.caddy#" "$CONF" > "$WORK/Caddyfile"
grep -qxF "import $WORK/sites/*.caddy" "$WORK/Caddyfile" || { cleanup_work; echo "临时副本没有替换到导入行" >&2; exit 1; }
chmod -R a+rX "$WORK"
if ! runuser -u caddy -- env -i "${ENVV[@]}" "$CADDY" validate --config "$WORK/Caddyfile" </dev/null >>"$LOG" 2>&1; then
  tail -5 "$LOG" >&2; cleanup_work
  echo "配置检查没通过，服务器上什么都没改（日志 $LOG）" >&2; exit 1
fi
cleanup_work

install -d -m 755 "$DIR"
BACKUP=""
if [ -f "$FILE" ]; then BACKUP=$(mktemp /tmp/pa-gateway-backup.XXXXXX); cp -p "$FILE" "$BACKUP"; fi
done_ok=0
rollback() {
  [ "$done_ok" = 1 ] && return
  # 换回的过程不能再被信号或失败打断。
  set +e
  trap '' PIPE HUP INT TERM
  {
    echo "== 换回原来的站点文件并重启 $UNIT"
    if [ -n "$BACKUP" ]; then cp -p "$BACKUP" "$FILE"; else rm -f "$FILE"; fi
    systemctl restart "$UNIT"
    sleep 2
  } >>"$LOG" 2>&1
  if systemctl is-active --quiet "$UNIT"; then
    echo "已换回原来的站点文件（日志 $LOG）" >&2
  else
    echo "已换回原来的站点文件，但 $UNIT 没有起来，SEL 此刻不可用，请立即处理（日志 $LOG）" >&2
  fi
}
# 从这里起任何失败、被打断（SSH 断开会带来 HUP/PIPE）都先换回再退出。
trap rollback EXIT
trap 'exit 1' HUP INT TERM PIPE

install -m 644 "$SITE_NEW" "$FILE"
say "== 重启 $UNIT"
systemctl restart "$UNIT"
sleep 3
systemctl is-active --quiet "$UNIT" || { echo "$UNIT 没有起来" >&2; journalctl -u "$UNIT" -n 15 --no-pager -o cat >&2 || true; exit 1; }

sel=$(curl -s -o /dev/null -m 10 -w '%{http_code}' --resolve "$SEL_HOST:443:127.0.0.1" "https://$SEL_HOST/" </dev/null || true)
[ "$sel" != 000 ] || { echo "SEL 域名入口没有应答（$SEL_HOST）" >&2; exit 1; }
want=$(openssl x509 -in "$IP_CERT" -noout -fingerprint -sha256 | cut -d= -f2)
got=$(timeout 10 openssl s_client -noservername -connect 127.0.0.1:443 </dev/null 2>/dev/null | openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 || true)
[ -n "$got" ] && [ "$got" = "$want" ] || { echo "SEL 的 IP 入口（不带 SNI）出示的证书变了或没有应答" >&2; exit 1; }
say "SEL：$SEL_HOST → $sel；IP 入口证书未变"

# SEL 已确认正常，之后的步骤只关系到 PA 自己的域名，不再换回。
done_ok=1
trap - EXIT HUP INT TERM PIPE
rm -f "$BACKUP"

say "== 等 $DOMAIN 的证书"
code=000
for _ in $(seq 1 30); do
  code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/login" </dev/null || true)
  [ "$code" != 000 ] && break
  sleep 3
done
say "PA：$DOMAIN/login → $code（200 正常；503 是站点在、Mac 上的 PA 没连上；000 是证书还没签好）"
journalctl -u "$UNIT" --since "-3 min" --no-pager -o cat | grep -F "\"identifier\":\"$DOMAIN\"" | grep -oE '"msg":"[^"]+"' | sort -u | head -5 || true
rm -f "$LOG"
