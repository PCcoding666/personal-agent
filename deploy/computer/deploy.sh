#!/usr/bin/env bash
# 把云电脑部署到一台 Ubuntu 24.04 ECS：传代码、写访问令牌、运行安装脚本。在本机仓库根目录运行。
#
#   deploy/computer/deploy.sh [--packages-only] [--with-model-key] -- <ssh 参数…>
#   例：deploy/computer/deploy.sh -- -i ~/.ssh/my_key root@203.0.113.10
#
# --packages-only   只装系统依赖（桌面、Chrome、Node），不建用户和服务
# --with-model-key  把当前环境变量里的 DASHSCOPE_API_KEY 写到云端（只有 root 可读）。不加这个参数时不会动云端已有的密钥。
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
STAGE=""; WITH_KEY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --packages-only) STAGE="--packages-only" ;;
    --with-model-key) WITH_KEY=1 ;;
    --) shift; break ;;
    *) echo "未知参数：$1（ssh 参数写在 -- 之后）" >&2; exit 2 ;;
  esac
  shift
done
[ $# -gt 0 ] || { echo "用法：deploy/computer/deploy.sh [--packages-only] [--with-model-key] -- <ssh 参数…>" >&2; exit 2; }
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 "$@")

echo "== 传代码"
COPYFILE_DISABLE=1 tar -C "$ROOT" --no-xattrs -czf - src/computer deploy/computer package.json \
  | "${SSH[@]}" 'mkdir -p /opt/pa-computer/app && rm -rf /opt/pa-computer/app/src /opt/pa-computer/app/deploy && tar -xzf - -C /opt/pa-computer/app'

if [ -z "$STAGE" ]; then
  TOKEN_FILE=${PA_COMPUTER_TOKEN_FILE:-$ROOT/data/computer/token}
  if [ ! -s "$TOKEN_FILE" ]; then
    mkdir -p "$(dirname "$TOKEN_FILE")"
    (umask 077 && openssl rand -hex 32 > "$TOKEN_FILE")
    echo "== 新的访问令牌已存到 $TOKEN_FILE"
  fi
  if [ "$WITH_KEY" = 1 ] && [ -z "${DASHSCOPE_API_KEY:-}" ]; then
    echo "--with-model-key 需要当前环境里有 DASHSCOPE_API_KEY" >&2; exit 2
  fi
  echo "== 写访问令牌$([ "$WITH_KEY" = 1 ] && echo '和模型密钥')"
  # 密钥只走标准输入，不出现在命令行里。
  {
    printf 'PA_COMPUTER_TOKEN=%s\n' "$(tr -d '\n' < "$TOKEN_FILE")"
    if [ "$WITH_KEY" = 1 ]; then printf 'DASHSCOPE_API_KEY=%s\n' "$DASHSCOPE_API_KEY"; fi
  } | "${SSH[@]}" "umask 077; f=/etc/pa-computer/env; mkdir -p /etc/pa-computer; touch \$f; { grep -v -e '^PA_COMPUTER_TOKEN=' $([ "$WITH_KEY" = 1 ] && echo "-e '^DASHSCOPE_API_KEY='") \$f || true; cat; } > \$f.new && mv \$f.new \$f && chmod 600 \$f"
fi

echo "== 运行安装脚本"
"${SSH[@]}" "bash /opt/pa-computer/app/deploy/computer/setup.sh $STAGE"
