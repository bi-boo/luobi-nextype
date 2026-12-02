#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# 用法：
#   bash bump-version.sh          # patch 递进（2.0.0 → 2.0.1）
#   bash bump-version.sh minor    # minor 递进（2.0.0 → 2.1.0）
#   bash bump-version.sh major    # major 递进（2.0.0 → 3.0.0）
#   bash bump-version.sh 2.0.1    # 指定版本号

node "$SCRIPT_DIR/scripts/version-contract.js" set "${1:-patch}"

echo "✅ Mac、Windows、Android、iOS、中继和官网版本已同步。"
echo "✅ npm 与 Cargo 锁文件中的根包版本已同步，依赖版本保持不变。"
