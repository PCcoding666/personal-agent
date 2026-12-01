#!/usr/bin/env bash
# 桌面用户 pa-desk（浏览器和 Agent 的 shell）只能访问公网和本机回环：
# 不能进 tailnet（里面有本人的 Mac 和手机），不能访问内网、云元数据和链路本地地址。
set -euo pipefail
uid=$(id -u pa-desk)

apply() {
  local ipt=$1; shift
  $ipt -N PA_DESK_OUT 2>/dev/null || $ipt -F PA_DESK_OUT
  $ipt -A PA_DESK_OUT -o lo -j ACCEPT
  $ipt -A PA_DESK_OUT -o tailscale0 -j REJECT
  for net in "$@"; do $ipt -A PA_DESK_OUT -d "$net" -j REJECT; done
  $ipt -A PA_DESK_OUT -j RETURN
  $ipt -C OUTPUT -m owner --uid-owner "$uid" -j PA_DESK_OUT 2>/dev/null || $ipt -I OUTPUT 1 -m owner --uid-owner "$uid" -j PA_DESK_OUT
}

apply iptables 100.64.0.0/10 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16
if command -v ip6tables >/dev/null && ip6tables -S >/dev/null 2>&1; then
  apply ip6tables fc00::/7 fe80::/10
fi
