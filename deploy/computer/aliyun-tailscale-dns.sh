#!/usr/bin/env bash
# 阿里云 ECS 上装了 Tailscale 后，ts-input 链会丢掉来自 100.64.0.0/10 的非 tailnet 包。
# 阿里云的内网 DNS、软件源、元数据和时间服务都在 100.100.0.0/16，回包被丢后整机解析不了域名。
# 这里只放行本机主动发起的连接的回包，并保证它排在 ts-input 之前。
set -euo pipefail
RULE=(-i eth0 -s 100.100.0.0/16 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT)

# 开机时 tailscaled 稍后才插入自己的跳转规则，等它出现再排序。
if [ "${1:-}" = "--wait" ]; then
  for _ in $(seq 60); do iptables -C INPUT -j ts-input 2>/dev/null && break; sleep 1; done
fi
iptables -S ts-input >/dev/null 2>&1 || exit 0
first=$(iptables -S INPUT | sed -n 2p)
case "$first" in *"-s 100.100.0.0/16"*"-j ACCEPT") exit 0 ;; esac
while iptables -C INPUT "${RULE[@]}" 2>/dev/null; do iptables -D INPUT "${RULE[@]}"; done
iptables -I INPUT 1 "${RULE[@]}"
