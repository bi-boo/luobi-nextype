#!/bin/bash
# 真实 Mac 应用的端到端测试：本地中继 ↔ 测试模式下的 Mac 应用 ↔ 脚本手机端。
# 用法：bash test/e2e-app/run-mac.sh
# 构建一份独立标识（com.nextype.app.e2e）的调试版应用，与日常使用的正式版互不影响：
# 配置目录、设备身份、配对数据都是分开的，收到的内容写进临时文件，不会粘贴到当前窗口。
# 运行时测试版会短暂弹出偏好设置窗口和菜单栏图标，结束后自动退出。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MAC_DIR="$ROOT/NextypeMac"
APP="$MAC_DIR/src-tauri/target/debug/bundle/macos/NextypeE2E.app"

printf '\n▶ 构建测试版 Mac 应用\n'
cd "$MAC_DIR"
# shellcheck disable=SC1091
source "$HOME/.cargo/env"
npx tauri build --debug --bundles app \
    --config '{"identifier":"com.nextype.app.e2e","productName":"NextypeE2E"}' \
    2>&1 | grep -E "^\s*(error|Finished|Bundling)" || true
[ -d "$APP" ] || { echo "❌ 没有找到构建产物 $APP" >&2; exit 1; }
BINARY="$(find "$APP/Contents/MacOS" -type f -perm +111 | head -1)"

printf '\n▶ 运行端到端测试\n'
cd "$ROOT"
NEXTYPE_E2E_APP_BINARY="$BINARY" node --test test/e2e-app/mac-app.test.js
