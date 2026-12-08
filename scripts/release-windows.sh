#!/bin/bash
# 给已公开的 GitHub Release 补传 Windows 安装包。
#
# 用法：bash scripts/release-windows.sh v2.0.1
#
# 流程：在 GitHub Actions 上按该 tag 构建未签名的安装包 → 等待完成 → 下载 →
# 核对构建所用的源码提交与安装包哈希 → 上传到 Release → 把哈希追加进 SHA256SUMS。
# 这是远程变更：会触发一次 CI 构建，并修改该 Release 的附件。
# 任何一步核对不通过都不会上传；已经有同名安装包时拒绝执行。
#
# 构建已经触发过、只是脚本中途断了时，用环境变量接管那次构建，不重复触发：
#   NEXTYPE_WINDOWS_RUN_ID=<运行编号> bash scripts/release-windows.sh v2.0.1
set -euo pipefail

TAG="${1:-}"
if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "用法: bash scripts/release-windows.sh v2.0.1" >&2
    exit 2
fi
VERSION="${TAG#v}"
REPO="${NEXTYPE_REPO:-bi-boo/luobi-nextype}"
WORKFLOW="windows-installer.yml"
ASSET="Nextype_${VERSION}_Windows_setup.exe"

for command in gh git shasum; do
    command -v "$command" >/dev/null 2>&1 || { echo "❌ 缺少命令: $command" >&2; exit 1; }
done

RELEASE_STATE="$(gh release view "$TAG" --repo "$REPO" --json isDraft,assets \
    --jq '"\(.isDraft)\t\([.assets[].name] | join(","))"')" || {
    echo "❌ 找不到 Release ${TAG}，请先运行 release.sh 发布" >&2
    exit 1
}
if [ "${RELEASE_STATE%%$'\t'*}" != "false" ]; then
    echo "❌ Release $TAG 还是 Draft，请先公开" >&2
    exit 1
fi
ASSET_NAMES=",${RELEASE_STATE#*$'\t'},"
if [[ "$ASSET_NAMES" == *",$ASSET,"* ]]; then
    echo "❌ Release ${TAG} 已经有 ${ASSET}，拒绝覆盖" >&2
    exit 1
fi
if [[ "$ASSET_NAMES" != *",SHA256SUMS,"* ]]; then
    echo "❌ Release $TAG 缺少 SHA256SUMS" >&2
    exit 1
fi

TAG_REFS="$(git ls-remote --tags "https://github.com/$REPO.git" "refs/tags/$TAG" "refs/tags/$TAG^{}")"
TAG_COMMIT="$(printf '%s\n' "$TAG_REFS" | awk '$2 ~ /\^\{\}$/ { print $1; exit }')"
[ -n "$TAG_COMMIT" ] || TAG_COMMIT="$(printf '%s\n' "$TAG_REFS" | awk '{ print $1; exit }')"
if [[ ! "$TAG_COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
    echo "❌ 无法确定 tag $TAG 指向的提交" >&2
    exit 1
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

RUN_ID="${NEXTYPE_WINDOWS_RUN_ID:-}"
if [ -n "$RUN_ID" ]; then
    echo "🔗 接管已有的构建：运行编号 ${RUN_ID}"
else
    echo "🏗️  触发 Windows 安装包构建：$TAG ($TAG_COMMIT)"
    TRIGGER_OUTPUT="$(gh workflow run "$WORKFLOW" --repo "$REPO" -f "ref=$TAG" 2>&1)"
    RUN_ID="$(printf '%s\n' "$TRIGGER_OUTPUT" | sed -nE 's#.*/actions/runs/([0-9]+).*#\1#p' | head -1)"
    if [ -z "$RUN_ID" ]; then
        # 旧版 gh 不返回运行编号：等它出现在列表里，取最新的一次手动触发
        for _ in $(seq 1 10); do
            sleep "${NEXTYPE_RUN_LOOKUP_INTERVAL:-3}"
            RUN_ID="$(gh run list --repo "$REPO" --workflow "$WORKFLOW" --event workflow_dispatch \
                --limit 1 --json databaseId --jq '.[0].databaseId // empty')"
            [ -n "$RUN_ID" ] && break
        done
    fi
fi
if [[ ! "$RUN_ID" =~ ^[0-9]+$ ]]; then
    echo "❌ 没有找到刚触发的构建，请到 GitHub Actions 页面确认" >&2
    exit 1
fi

# 刚触发的运行要过几秒才能查询到；查询不到时立刻去等待会被当成构建失败
RUN_VISIBLE=false
for _ in $(seq 1 20); do
    if gh run view "$RUN_ID" --repo "$REPO" --json status >/dev/null 2>&1; then
        RUN_VISIBLE=true
        break
    fi
    sleep "${NEXTYPE_RUN_LOOKUP_INTERVAL:-3}"
done
if [ "$RUN_VISIBLE" != "true" ]; then
    echo "❌ 查询不到运行编号 ${RUN_ID}，请到 GitHub Actions 页面确认" >&2
    exit 1
fi

echo "⏳ 等待构建完成（运行编号 ${RUN_ID}，通常 10 到 15 分钟）"
if ! gh run watch "$RUN_ID" --repo "$REPO" --exit-status --interval 30 >/dev/null; then
    echo "❌ Windows 构建失败：https://github.com/$REPO/actions/runs/$RUN_ID" >&2
    exit 1
fi

gh run download "$RUN_ID" --repo "$REPO" --name windows-installer --dir "$WORK_DIR/artifact"
INSTALLER="$WORK_DIR/artifact/Nextype-Windows-setup.exe"
if [ ! -s "$INSTALLER" ]; then
    echo "❌ 构建产物里没有安装包" >&2
    exit 1
fi

BUILT_COMMIT="$(tr -d '[:space:]' < "$WORK_DIR/artifact/SOURCE_COMMIT.txt")"
if [ "$BUILT_COMMIT" != "$TAG_COMMIT" ]; then
    echo "❌ 安装包构建自 ${BUILT_COMMIT:-未知}，与 $TAG 指向的 $TAG_COMMIT 不一致，拒绝上传" >&2
    exit 1
fi
RECORDED_HASH="$(tr -d '[:space:]' < "$WORK_DIR/artifact/SHA256.txt")"
ACTUAL_HASH="$(shasum -a 256 "$INSTALLER" | awk '{ print $1 }')"
if [ "$RECORDED_HASH" != "$ACTUAL_HASH" ]; then
    echo "❌ 下载到的安装包哈希与构建机记录的不一致，拒绝上传" >&2
    exit 1
fi

mkdir "$WORK_DIR/upload" "$WORK_DIR/sums"
cp "$INSTALLER" "$WORK_DIR/upload/$ASSET"
gh release download "$TAG" --repo "$REPO" --pattern SHA256SUMS --dir "$WORK_DIR/sums"
if grep -q " $ASSET\$" "$WORK_DIR/sums/SHA256SUMS"; then
    echo "❌ SHA256SUMS 里已经有 $ASSET 的记录，拒绝重复追加" >&2
    exit 1
fi

echo "⬆️  上传 $ASSET"
gh release upload "$TAG" "$WORK_DIR/upload/$ASSET" --repo "$REPO"
printf '%s  %s\n' "$ACTUAL_HASH" "$ASSET" >> "$WORK_DIR/sums/SHA256SUMS"
gh release upload "$TAG" "$WORK_DIR/sums/SHA256SUMS" --repo "$REPO" --clobber

echo "✅ ${ASSET} 已补传到 ${TAG}，SHA-256: ${ACTUAL_HASH}"
echo "⚠️  这个安装包没有代码签名，也没有在 Windows 真机上验证过。"
