#!/bin/bash
# Nextype 中继服务器分阶段部署：本地预检 -> 远程 staging -> 原子替换 -> 健康检查 -> 失败回滚。
# v2 运行时数据 trust_relationships_v2.json、backups-v2/ 和 ssl/ 从不进入发布替换范围。
# v2 中继与 1.x 中继并行：默认装到独立目录、使用独立 PM2 进程和 8444 端口，
# 不触碰 /home/ubuntu/relay-server 里仍在 8443 上服务 1.x 用户的旧中继。

set -euo pipefail

SSH_TARGET="${NEXTYPE_SSH_TARGET:-}"
REMOTE_DIR="${NEXTYPE_RELAY_REMOTE_DIR:-/home/ubuntu/relay-server-v2}"
PM2_NAME="${NEXTYPE_RELAY_PM2_NAME:-nextype-relay-v2}"
HEALTH_PORT="${NEXTYPE_RELAY_HEALTH_PORT:-8444}"
TLS_SERVER_NAME="${NEXTYPE_RELAY_TLS_SERVER_NAME:-nextypeapi.yuanfengai.cn}"
# 远程机器的系统 Node 低于 22 且不便升级时，指向并排安装的 Node 22 的 bin 目录。
REMOTE_NODE_BIN_DIR="${NEXTYPE_RELAY_NODE_BIN_DIR:-}"
if [ -n "$REMOTE_NODE_BIN_DIR" ] && [[ ! "$REMOTE_NODE_BIN_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo "❌ NEXTYPE_RELAY_NODE_BIN_DIR 必须是只含字母、数字和 ._/- 的绝对路径" >&2
  exit 1
fi
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
RELEASE_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
REMOTE_STAGE="$REMOTE_DIR/.staging/$RELEASE_ID"
REMOTE_ROLLBACK="$REMOTE_DIR/.rollback/$RELEASE_ID"
DEPLOY_FILES=(server.js protocol.js trust-store.js package.json package-lock.json)

SSH_OPTIONS=(
  -o BatchMode=yes
  -o StrictHostKeyChecking=yes
)
if [ -n "$SSH_TARGET" ]; then
  DESTINATION="$SSH_TARGET"
else
  SERVER_IP="${NEXTYPE_SERVER_IP:?请设置 NEXTYPE_SSH_TARGET，或同时设置 NEXTYPE_SERVER_IP 和 NEXTYPE_SSH_KEY}"
  SERVER_USER="${NEXTYPE_SERVER_USER:-ubuntu}"
  SSH_KEY="${NEXTYPE_SSH_KEY:?使用 IP 部署时请设置 NEXTYPE_SSH_KEY}"
  SSH_OPTIONS=(-i "$SSH_KEY" "${SSH_OPTIONS[@]}")
  DESTINATION="$SERVER_USER@$SERVER_IP"
fi
MIN_NODE_MAJOR=22

for file in "${DEPLOY_FILES[@]}"; do
  if [ ! -f "$SCRIPT_DIR/$file" ]; then
    echo "❌ 缺少部署文件: $SCRIPT_DIR/$file"
    exit 1
  fi
done

"$PROJECT_ROOT/scripts/release-source-guard.sh"

echo "🧪 本地语法预检..."
node --check "$SCRIPT_DIR/server.js"
node --check "$SCRIPT_DIR/protocol.js"
node --check "$SCRIPT_DIR/trust-store.js"

echo "🔍 检查远程 Node.js 运行时..."
ssh "${SSH_OPTIONS[@]}" "$DESTINATION" "${REMOTE_NODE_BIN_DIR:+$REMOTE_NODE_BIN_DIR/}node" - "$MIN_NODE_MAJOR" <<'REMOTE_NODE_CHECK'
const minimumMajor = Number(process.argv[2]);
const currentVersion = process.versions.node;
const currentMajor = Number(currentVersion.split('.')[0]);
if (!Number.isSafeInteger(currentMajor) || currentMajor < minimumMajor) {
  console.error(`❌ 远程 Node.js ${currentVersion} 不满足 >=${minimumMajor}.0.0，部署已在创建 staging 前终止`);
  process.exit(1);
}
console.log(`✅ 远程 Node.js ${currentVersion} 满足运行时要求`);
REMOTE_NODE_CHECK

echo "📦 创建远程 staging: $REMOTE_STAGE"
ssh "${SSH_OPTIONS[@]}" "$DESTINATION" bash -s -- "$REMOTE_STAGE" "$REMOTE_DIR" <<'REMOTE_PREPARE'
set -euo pipefail
stage="$1"
root="$2"
if [ ! -r "$root/ssl/fullchain.pem" ] || [ ! -r "$root/ssl/privkey.pem" ]; then
  echo "❌ 缺少 TLS 证书: $root/ssl/fullchain.pem 和 privkey.pem；请先按发布手册准备证书" >&2
  exit 1
fi
rm -rf -- "$stage"
mkdir -p -- "$stage"
REMOTE_PREPARE

scp "${SSH_OPTIONS[@]}" \
  "${DEPLOY_FILES[@]/#/$SCRIPT_DIR/}" \
  "$DESTINATION:$REMOTE_STAGE/"

echo "🔍 在 staging 中锁定安装并验证..."
ssh "${SSH_OPTIONS[@]}" "$DESTINATION" bash -s -- \
  "$REMOTE_DIR" "$REMOTE_STAGE" "$REMOTE_ROLLBACK" "$PM2_NAME" "$HEALTH_PORT" "$TLS_SERVER_NAME" "$MIN_NODE_MAJOR" "$REMOTE_NODE_BIN_DIR" <<'REMOTE_ACTIVATE'
set -euo pipefail

root="$1"
stage="$2"
rollback="$3"
pm2_name="$4"
health_port="$5"
tls_server_name="$6"
minimum_node_major="$7"
node_bin_dir="${8:-}"
if [ -n "$node_bin_dir" ]; then
  export PATH="$node_bin_dir:$PATH"
fi
deploy_files=(server.js protocol.js trust-store.js package.json package-lock.json)
rollback_needed=0
first_deploy=0
if ! pm2 describe "$pm2_name" >/dev/null 2>&1; then
  first_deploy=1
fi

health_check_v2() {
  pm2 describe "$pm2_name" >/dev/null 2>&1 || return 1
  for _attempt in 1 2 3 4 5 6 7 8 9 10; do
    if node - "$health_port" "$tls_server_name" "$minimum_node_major" <<'NODE_HEALTH'
const https = require('node:https');
const port = Number(process.argv[2]);
const servername = process.argv[3];
const minimumNodeMajor = Number(process.argv[4]);
const request = https.get({
  host: '127.0.0.1',
  port,
  servername,
  path: '/healthz',
  rejectUnauthorized: true,
  timeout: 1500,
}, (response) => {
  let body = '';
  response.setEncoding('utf8');
  response.on('data', (chunk) => { body += chunk; });
  response.on('end', () => {
    try {
      const payload = JSON.parse(body);
      process.exit(
        response.statusCode === 200
        && payload.status === 'ok'
        && payload.protocolVersion === 2
        && Number.isSafeInteger(payload.nodeMajor)
        && payload.nodeMajor >= minimumNodeMajor
          ? 0
          : 1
      );
    } catch {
      process.exit(1);
    }
  });
});
request.once('timeout', () => request.destroy(new Error('timeout')));
request.once('error', () => process.exit(1));
NODE_HEALTH
    then
      return 0
    fi
    sleep 1
  done
  return 1
}

rollback_port_check() {
  pm2 describe "$pm2_name" >/dev/null 2>&1 || return 1
  for _attempt in 1 2 3 4 5 6 7 8 9 10; do
    if node - "$health_port" <<'NODE_PORT'
const tls = require('node:tls');
const port = Number(process.argv[2]);
const socket = tls.connect({
  host: '127.0.0.1',
  port,
  rejectUnauthorized: false,
});
socket.setTimeout(1500);
socket.once('secureConnect', () => {
  socket.destroy();
  process.exit(0);
});
socket.once('timeout', () => socket.destroy(new Error('timeout')));
socket.once('error', () => process.exit(1));
NODE_PORT
    then
      return 0
    fi
    sleep 1
  done
  return 1
}

restore_previous_release() {
  set +e
  echo "⚠️ 新版本健康检查失败，正在回滚..." >&2
  for file in "${deploy_files[@]}"; do
    if [ -f "$rollback/.missing-$file" ]; then
      rm -f -- "$root/$file"
    elif [ -f "$rollback/$file" ]; then
      cp -p -- "$rollback/$file" "$root/.$file.rollback"
      mv -f -- "$root/.$file.rollback" "$root/$file"
    fi
  done
  rm -rf -- "$root/node_modules"
  if [ -d "$rollback/node_modules" ]; then
    mv -- "$rollback/node_modules" "$root/node_modules"
  fi
  if [ "$first_deploy" -eq 1 ]; then
    pm2 delete "$pm2_name" >/dev/null 2>&1
    echo "✅ 首次部署失败，已移除新进程；没有可恢复的上一版本" >&2
    return
  fi
  PORT="$health_port" pm2 restart "$pm2_name" --update-env >/dev/null 2>&1
  if rollback_port_check; then
    echo "✅ 已回滚到上一版本" >&2
  else
    echo "❌ 回滚后仍未通过健康检查，请立即人工介入" >&2
  fi
}

on_exit() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ] && [ "$rollback_needed" -eq 1 ]; then
    restore_previous_release
  fi
  exit "$status"
}
trap on_exit EXIT

cd "$stage"
node --check server.js
node --check protocol.js
node --check trust-store.js
npm ci --omit=dev --ignore-scripts

mkdir -p -- "$rollback"
for file in "${deploy_files[@]}"; do
  if [ -f "$root/$file" ]; then
    cp -p -- "$root/$file" "$rollback/$file"
  else
    touch "$rollback/.missing-$file"
  fi
done
if [ -d "$root/node_modules" ]; then
  mv -- "$root/node_modules" "$rollback/node_modules"
fi
rollback_needed=1

for file in "${deploy_files[@]}"; do
  cp -p -- "$stage/$file" "$root/.$file.next"
  mv -f -- "$root/.$file.next" "$root/$file"
done
mv -- "$stage/node_modules" "$root/node_modules"

if [ "$first_deploy" -eq 1 ]; then
  PORT="$health_port" pm2 start "$root/server.js" --name "$pm2_name" --cwd "$root" --interpreter "$(command -v node)"
else
  PORT="$health_port" pm2 restart "$pm2_name" --update-env
fi
health_check_v2
pm2 save

rollback_needed=0
rm -rf -- "$stage"
echo "✅ 中继服务器健康检查通过"
echo "🛡️ 回滚快照保留在: $rollback"
REMOTE_ACTIVATE

echo "✅ 中继服务器部署完成；运行时数据未改动"
