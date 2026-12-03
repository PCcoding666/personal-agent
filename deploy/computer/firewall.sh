#!/usr/bin/env bash
# 桌面用户 pa-desk（浏览器和 Agent 的 shell）只能访问公网和本机回环：
# 不能进 tailnet（里面有本人的 Mac 和手机），不能访问内网、云元数据和链路本地地址。
set -euo pipefail
uid=$(id -u pa-desk)
# 这些回环端口上的服务不归 pa-desk（noVNC，以及用 TCP 监听时的服务接口）：
# 它不能连过去，也不能在服务没起来的时候自己监听同一个端口冒充——从这些端口发出的应答包会被拒绝。
GUARDED_PORTS=6080,8790

apply() {
  local ipt=$1; shift
  # 先在新链里把规则建全，再把跳转换过去：重新运行时没有不受限的空窗。
  $ipt -N PA_DESK_OUT_NEW 2>/dev/null || $ipt -F PA_DESK_OUT_NEW
  $ipt -A PA_DESK_OUT_NEW -o lo -p tcp -m multiport --sports "$GUARDED_PORTS" -j REJECT
  $ipt -A PA_DESK_OUT_NEW -o lo -p tcp -m multiport --dports "$GUARDED_PORTS" -j REJECT
  $ipt -A PA_DESK_OUT_NEW -o lo -j ACCEPT
  $ipt -A PA_DESK_OUT_NEW -o tailscale0 -j REJECT
  for net in "$@"; do $ipt -A PA_DESK_OUT_NEW -d "$net" -j REJECT; done
  $ipt -A PA_DESK_OUT_NEW -j RETURN
  $ipt -I OUTPUT 1 -m owner --uid-owner "$uid" -j PA_DESK_OUT_NEW
  if $ipt -S PA_DESK_OUT >/dev/null 2>&1; then
    while $ipt -D OUTPUT -m owner --uid-owner "$uid" -j PA_DESK_OUT 2>/dev/null; do :; done
    $ipt -F PA_DESK_OUT
    $ipt -X PA_DESK_OUT
  fi
  $ipt -E PA_DESK_OUT_NEW PA_DESK_OUT
}

apply iptables 100.64.0.0/10 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16
if command -v ip6tables >/dev/null && ip6tables -S >/dev/null 2>&1; then
  # IPv6：VPC 里的邻居用的也是公网段地址，没法按网段区分，所以除回环外一律不放行，网站走 IPv4。
  apply ip6tables ::/0
fi
