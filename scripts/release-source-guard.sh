#!/bin/bash
# 生产部署共享源码门禁：只允许从已同步的 main 干净提交部署。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

die() {
  echo "❌ 生产部署源码门禁失败: $*" >&2
  exit 1
}

if [ "${NEXTYPE_EMERGENCY_DEPLOY:-false}" = "true" ]; then
  reason="${NEXTYPE_EMERGENCY_DEPLOY_REASON:-}"
  if [ "${#reason}" -lt 20 ]; then
    die "紧急绕过必须同时设置不少于 20 个字符的 NEXTYPE_EMERGENCY_DEPLOY_REASON"
  fi
  {
    echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
    echo "⚠️  正在紧急绕过生产部署源码门禁"
    echo "⚠️  未校验工作区、main、origin/main、版本合约或指定提交"
    echo "⚠️  紧急原因: $reason"
    echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
  } >&2
  exit 0
fi

if [ -n "${NEXTYPE_EMERGENCY_DEPLOY:-}" ] \
  && [ "${NEXTYPE_EMERGENCY_DEPLOY}" != "false" ]; then
  die "NEXTYPE_EMERGENCY_DEPLOY 只接受 true 或 false"
fi

command -v git >/dev/null 2>&1 || die "未找到 git"
command -v node >/dev/null 2>&1 || die "未找到 node"
if [ "$(git -C "$PROJECT_ROOT" rev-parse --is-inside-work-tree 2>/dev/null || true)" != "true" ]; then
  die "项目根目录不是 Git 工作区: $PROJECT_ROOT"
fi

cd "$PROJECT_ROOT"

if [ -n "$(git status --porcelain=v1 --untracked-files=normal)" ]; then
  die "工作区存在未提交改动"
fi

branch="$(git symbolic-ref --quiet --short HEAD)" \
  || die "当前处于 detached HEAD"
[ "$branch" = "main" ] || die "当前分支为 ${branch}，必须从 main 部署"

echo "🔄 同步 origin/main..."
git fetch --quiet origin main \
  || die "git fetch origin main 失败"

head_commit="$(git rev-parse --verify HEAD)" \
  || die "无法读取 HEAD"
origin_main_commit="$(git rev-parse --verify refs/remotes/origin/main)" \
  || die "无法读取 origin/main"
[ "$head_commit" = "$origin_main_commit" ] \
  || die "HEAD ($head_commit) 与 origin/main ($origin_main_commit) 不一致"

expected_commit="${NEXTYPE_DEPLOY_COMMIT:-}"
[ -n "$expected_commit" ] \
  || die "必须显式设置 NEXTYPE_DEPLOY_COMMIT=$head_commit"
[ "$expected_commit" = "$head_commit" ] \
  || die "NEXTYPE_DEPLOY_COMMIT ($expected_commit) 与 HEAD ($head_commit) 不一致"

echo "🧪 校验四端版本合约..."
node "$PROJECT_ROOT/scripts/version-contract.js" check

echo "✅ 生产部署源码门禁通过: $head_commit"
