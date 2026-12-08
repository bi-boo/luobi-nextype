#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MAC_DIR="$ROOT_DIR/NextypeMac"
INFO_PLIST="$MAC_DIR/src-tauri/Info.plist"
BUILD_MODE="${NEXTYPE_BUILD_MODE:-release}"
SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:-}"
TEAM_ID="${APPLE_TEAM_ID:-}"

cd "$MAC_DIR"
source "$HOME/.cargo/env"

case "$BUILD_MODE" in
    release|development) ;;
    *)
        echo "❌ NEXTYPE_BUILD_MODE 只能是 release 或 development" >&2
        exit 2
        ;;
esac

SOURCE_COMMIT="${NEXTYPE_SOURCE_COMMIT:-$(git -C "$ROOT_DIR" rev-parse HEAD)}"
if [[ ! "$SOURCE_COMMIT" =~ ^[0-9a-fA-F]{40}$ ]]; then
    echo "❌ NEXTYPE_SOURCE_COMMIT 必须是 40 位 Git commit" >&2
    exit 1
fi
SOURCE_COMMIT="$(printf '%s' "$SOURCE_COMMIT" | tr '[:upper:]' '[:lower:]')"
WORKTREE_STATUS="$(git -C "$ROOT_DIR" status --porcelain --untracked-files=normal)"

PLIST_BACKUP="$(mktemp "${TMPDIR:-/tmp}/nextype-mac-info.XXXXXX")"
cp -p "$INFO_PLIST" "$PLIST_BACKUP"
cleanup() {
    cp -p "$PLIST_BACKUP" "$INFO_PLIST"
    rm -f "$PLIST_BACKUP"
}
trap cleanup EXIT
plutil -replace NextypeSourceCommit -string "$SOURCE_COMMIT" "$INFO_PLIST"

if [ "$BUILD_MODE" = "development" ]; then
    echo "[build] 使用 ad-hoc 签名构建，产物仅供本机测试"
    APPLE_SIGNING_IDENTITY="-" npx tauri build
    exit 0
fi

if [ -n "$WORKTREE_STATUS" ]; then
    echo "❌ 正式构建要求工作区干净" >&2
    exit 1
fi
HEAD_COMMIT="$(git -C "$ROOT_DIR" rev-parse HEAD)"
if [ "$SOURCE_COMMIT" != "$HEAD_COMMIT" ]; then
    echo "❌ sourceCommit 与当前 HEAD 不一致" >&2
    exit 1
fi
if [[ ! "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then
    echo "❌ 正式构建必须设置 10 位 APPLE_TEAM_ID" >&2
    exit 1
fi
if [[ "$SIGNING_IDENTITY" != "Developer ID Application:"* ]]; then
    echo "❌ 正式构建必须设置 Developer ID Application 证书" >&2
    exit 1
fi
if ! security find-identity -v -p codesigning | grep -Fq "$SIGNING_IDENTITY"; then
    echo "❌ Keychain 中未找到指定的 Developer ID Application 证书，已终止正式构建" >&2
    exit 1
fi
# 公证凭据：默认使用钥匙串里的 notarytool 配置，密码不出现在命令行和环境变量里。
# 配置用 `xcrun notarytool store-credentials` 保存一次即可，见 NextypeMac/README.md。
# 同时设置了 APPLE_ID 和 APP_SPECIFIC_PASSWORD 时改用这两个环境变量。
NOTARY_PROFILE="${NEXTYPE_NOTARY_PROFILE:-nextype-notary}"
if [ -n "${APPLE_ID:-}" ] && [ -n "${APP_SPECIFIC_PASSWORD:-}" ]; then
    NOTARY_AUTH=(--apple-id "$APPLE_ID" --password "$APP_SPECIFIC_PASSWORD" --team-id "$TEAM_ID")
else
    # 构建前先确认凭据可用，避免构建完才发现无法公证
    if ! xcrun notarytool history --keychain-profile "$NOTARY_PROFILE" >/dev/null 2>&1; then
        echo "❌ 钥匙串配置「${NOTARY_PROFILE}」不可用，无法公证。请先保存公证凭据，见 NextypeMac/README.md" >&2
        exit 1
    fi
    NOTARY_AUTH=(--keychain-profile "$NOTARY_PROFILE")
fi

echo "[build] 使用 Developer ID Application 证书构建"
export APPLE_SIGNING_IDENTITY="$SIGNING_IDENTITY"
npx tauri build

shopt -s nullglob
DMGS=(src-tauri/target/release/bundle/dmg/*.dmg)
shopt -u nullglob
if [ "${#DMGS[@]}" -ne 1 ]; then
    echo "❌ 正式构建必须且只能生成一个 DMG，实际为 ${#DMGS[@]} 个" >&2
    exit 1
fi
DMG="${DMGS[0]}"

echo "[notarize] 提交 DMG 至 Apple Notary Service"
xcrun notarytool submit "$DMG" "${NOTARY_AUTH[@]}" --wait
xcrun stapler staple "$DMG"

VERSION="$(node -p "require('./package.json').version")"
BUNDLE_ID="$(node -p "require('./src-tauri/tauri.conf.json').identifier")"
node "$ROOT_DIR/scripts/verify-apple-release.js" mac \
    --dmg "$DMG" \
    --bundle-id "$BUNDLE_ID" \
    --version "$VERSION" \
    --team-id "$TEAM_ID" \
    --source-commit "$SOURCE_COMMIT"
