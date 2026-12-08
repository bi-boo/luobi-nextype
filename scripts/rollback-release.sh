#!/bin/bash
# 恢复 GitHub Release 的上一版 latest，并把失败的新版本重新收回为 Draft。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

MANIFEST="${1:-}"
if [ -z "$MANIFEST" ] || [ "$#" -ne 1 ]; then
  echo "用法: NEXTYPE_ROLLBACK_CONFIRM='v2.0.0->v1.0.2' bash scripts/rollback-release.sh ROLLBACK.json" >&2
  exit 2
fi
if [ ! -s "$MANIFEST" ]; then
  echo "❌ 回滚清单不存在或为空: $MANIFEST" >&2
  exit 1
fi

for command in node gh; do
  if ! command -v "$command" >/dev/null 2>&1; then
    echo "❌ 缺少命令: $command" >&2
    exit 1
  fi
done

read_manifest_field() {
  node -e '
    const fs = require("node:fs");
    const [file, field] = process.argv.slice(1);
    const value = JSON.parse(fs.readFileSync(file, "utf8"))[field];
    if (typeof value !== "string" || value.length === 0) process.exit(1);
    process.stdout.write(value);
  ' "$MANIFEST" "$1"
}

github_tag_commit() {
  local tag="$1"
  local object
  local type
  local sha
  object="$(gh api "repos/$REPOSITORY/git/ref/tags/$tag" --jq '[.object.type, .object.sha] | @tsv')"
  type="${object%%$'\t'*}"
  sha="${object#*$'\t'}"
  local depth=0
  while [ "$type" = "tag" ] && [ "$depth" -lt 5 ]; do
    object="$(gh api "repos/$REPOSITORY/git/tags/$sha" --jq '[.object.type, .object.sha] | @tsv')"
    type="${object%%$'\t'*}"
    sha="${object#*$'\t'}"
    depth=$((depth + 1))
  done
  if [ "$type" != "commit" ] || [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    return 1
  fi
  printf '%s\n' "$sha"
}

REPOSITORY="$(read_manifest_field repository)" || {
  echo "❌ 回滚清单缺少 repository" >&2
  exit 1
}
FAILED_TAG="$(read_manifest_field releaseTag)" || {
  echo "❌ 回滚清单缺少 releaseTag" >&2
  exit 1
}
PREVIOUS_TAG="$(read_manifest_field previousLatestTag)" || {
  echo "❌ 回滚清单缺少 previousLatestTag" >&2
  exit 1
}
RELEASE_COMMIT="$(read_manifest_field releaseCommit)" || {
  echo "❌ 回滚清单缺少 releaseCommit" >&2
  exit 1
}
PREVIOUS_COMMIT="$(read_manifest_field previousLatestCommit)" || {
  echo "❌ 回滚清单缺少 previousLatestCommit" >&2
  exit 1
}
SCHEMA_VERSION="$(node -e '
  const manifest = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (!Number.isInteger(manifest.schemaVersion)) process.exit(1);
  process.stdout.write(String(manifest.schemaVersion));
' "$MANIFEST")" || {
  echo "❌ 回滚清单缺少 schemaVersion" >&2
  exit 1
}

if [ "$SCHEMA_VERSION" != "1" ]; then
  echo "❌ 不支持的回滚清单版本: $SCHEMA_VERSION" >&2
  exit 1
fi
if [[ ! "$REPOSITORY" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "❌ 回滚清单中的 GitHub 仓库无效" >&2
  exit 1
fi
if [[ ! "$FAILED_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] \
  || [[ ! "$PREVIOUS_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] \
  || [ "$FAILED_TAG" = "$PREVIOUS_TAG" ]; then
  echo "❌ 回滚清单中的版本标签无效" >&2
  exit 1
fi
if [[ ! "$RELEASE_COMMIT" =~ ^[0-9a-f]{40}$ ]] \
  || [[ ! "$PREVIOUS_COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
  echo "❌ 回滚清单中的源码提交无效" >&2
  exit 1
fi

EXPECTED_CONFIRM="$FAILED_TAG->$PREVIOUS_TAG"
if [ "${NEXTYPE_ROLLBACK_CONFIRM:-}" != "$EXPECTED_CONFIRM" ]; then
  echo "❌ 这是远程变更。确认后请设置 NEXTYPE_ROLLBACK_CONFIRM='$EXPECTED_CONFIRM'" >&2
  exit 1
fi

FAILED_STATE="$(gh release view "$FAILED_TAG" --repo "$REPOSITORY" \
  --json isDraft,targetCommitish --jq '"\(.isDraft)\t\(.targetCommitish)"')"
gh release view "$PREVIOUS_TAG" --repo "$REPOSITORY" >/dev/null
# GitHub 在 Draft 阶段不创建 tag，公开时才创建。失败版本仍是 Draft 时，
# 改为核对 Draft 记录的目标提交；已公开过的版本核对 tag。
if [ "${FAILED_STATE%%$'\t'*}" = "true" ]; then
  REMOTE_RELEASE_COMMIT="${FAILED_STATE#*$'\t'}"
else
  REMOTE_RELEASE_COMMIT="$(github_tag_commit "$FAILED_TAG")"
fi
if [ "$REMOTE_RELEASE_COMMIT" != "$RELEASE_COMMIT" ]; then
  echo "❌ 远端 ${FAILED_TAG} 的目标提交与回滚清单不一致" >&2
  exit 1
fi
REMOTE_PREVIOUS_COMMIT="$(github_tag_commit "$PREVIOUS_TAG")"
if [ "$REMOTE_PREVIOUS_COMMIT" != "$PREVIOUS_COMMIT" ]; then
  echo "❌ 远端 ${PREVIOUS_TAG} 的目标提交与回滚清单不一致" >&2
  exit 1
fi

echo "↩️  收回 ${FAILED_TAG}，并恢复 ${PREVIOUS_TAG} 为 latest..."
gh release edit "$FAILED_TAG" --repo "$REPOSITORY" --draft=true --latest=false
gh release edit "$PREVIOUS_TAG" --repo "$REPOSITORY" --draft=false --latest

ACTUAL_LATEST="$(gh api "repos/$REPOSITORY/releases/latest" --jq .tag_name)"
if [ "$ACTUAL_LATEST" != "$PREVIOUS_TAG" ]; then
  echo "❌ 回滚验证失败: latest=${ACTUAL_LATEST:-unknown}，预期 $PREVIOUS_TAG" >&2
  exit 1
fi

echo "✅ GitHub latest 已恢复为 $PREVIOUS_TAG"
echo "⚠️  仍需按发布运行手册回退中继、官网及应用商店版本；本脚本不会替你修改这些生产系统。"
