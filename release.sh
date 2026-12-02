#!/bin/bash
set -euo pipefail

# 四端 2.0 统一发布：所有产物先完成版本、签名和哈希校验，再创建 Draft，最后一次性公开。
# 本脚本会修改 GitHub Release；不会构建产物，也不会代替 App Store / 应用商店审核。

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

REPO="${NEXTYPE_REPO:-bi-boo/luobi-nextype}"
VERSION="$(node -p "require('./website/version.json').version")"
EXPECTED_BUILD="$(node -p "require('./scripts/version-contract').expectedBuildNumber('$VERSION')")"
EXPECTED_BUNDLE_ID="${NEXTYPE_BUNDLE_ID:-com.nextype.app}"
EXPECTED_APPLE_TEAM_ID="${NEXTYPE_APPLE_TEAM_ID:?请设置 NEXTYPE_APPLE_TEAM_ID}"
EXPECTED_ANDROID_CERT_SHA256="${NEXTYPE_ANDROID_CERT_SHA256:?请设置 NEXTYPE_ANDROID_CERT_SHA256}"
EXPECTED_WINDOWS_CERT_THUMBPRINT="${NEXTYPE_WINDOWS_CERT_THUMBPRINT:?请设置 NEXTYPE_WINDOWS_CERT_THUMBPRINT}"
WINDOWS_ATTESTATION_PUBLIC_KEY="${NEXTYPE_WINDOWS_ATTESTATION_PUBLIC_KEY:?请设置 NEXTYPE_WINDOWS_ATTESTATION_PUBLIC_KEY}"
WINDOWS_ATTESTATION_PUBLIC_KEY_SHA256="${NEXTYPE_WINDOWS_ATTESTATION_PUBLIC_KEY_SHA256:?请设置 NEXTYPE_WINDOWS_ATTESTATION_PUBLIC_KEY_SHA256}"
TAG="${NEXTYPE_RELEASE_TAG:-v$VERSION}"
CHECK_ONLY="${NEXTYPE_RELEASE_CHECK_ONLY:-false}"

if [ "${1:-}" = "--check" ]; then
    CHECK_ONLY=true
elif [ "$#" -gt 0 ]; then
    echo "用法: bash release.sh [--check]" >&2
    exit 2
fi

MAC_DMG_DIR="${NEXTYPE_MAC_DMG_DIR:-NextypeMac/src-tauri/target/release/bundle/dmg}"
WINDOWS_BUNDLE_DIR="${NEXTYPE_WINDOWS_BUNDLE_DIR:-NextypeWindows/src-tauri/target/release/bundle/nsis}"
ANDROID_APK="${NEXTYPE_ANDROID_APK:-NextypeAndroid/app/build/outputs/apk/release/app-release.apk}"
IOS_IPA="${NEXTYPE_IOS_IPA:-NextypeApp/build/export/NextypeApp.ipa}"

for command in git node hdiutil codesign spctl unzip plutil security shasum xcrun; do
    if ! command -v "$command" >/dev/null 2>&1; then
        echo "❌ 发布机缺少命令: $command" >&2
        exit 1
    fi
done
if [ "$CHECK_ONLY" != "true" ]; then
    for command in gh; do
        if ! command -v "$command" >/dev/null 2>&1; then
            echo "❌ 发布机缺少命令: $command" >&2
            exit 1
        fi
    done

    if [ -n "$(git status --porcelain --untracked-files=normal)" ]; then
        echo "❌ 工作区存在未提交改动，禁止发布" >&2
        exit 1
    fi
    CURRENT_BRANCH="$(git branch --show-current)"
    if [ "$CURRENT_BRANCH" != "main" ]; then
        echo "❌ 必须从 main 分支发布，当前分支为 ${CURRENT_BRANCH:-detached HEAD}" >&2
        exit 1
    fi
    if [[ ! "${NEXTYPE_RELEASE_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]]; then
        echo "❌ 正式发布必须显式设置 40 位 NEXTYPE_RELEASE_COMMIT" >&2
        exit 1
    fi
    git fetch --quiet --tags origin main
    HEAD_COMMIT="$(git rev-parse HEAD)"
    ORIGIN_MAIN_COMMIT="$(git rev-parse refs/remotes/origin/main)"
    if [ "$HEAD_COMMIT" != "$ORIGIN_MAIN_COMMIT" ]; then
        echo "❌ HEAD 与最新 origin/main 不一致，禁止发布" >&2
        exit 1
    fi
    if [ "$NEXTYPE_RELEASE_COMMIT" != "$HEAD_COMMIT" ]; then
        echo "❌ NEXTYPE_RELEASE_COMMIT 与 HEAD 不一致" >&2
        exit 1
    fi
    RELEASE_COMMIT="$HEAD_COMMIT"

    WORKFLOW_RUNS="$(gh api -H 'Accept: application/vnd.github+json' \
        "repos/$REPO/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$RELEASE_COMMIT&status=completed&per_page=100" \
        --jq '.workflow_runs[] | [.id, .head_sha, .head_branch, .event, .status, (.conclusion // ""), .path] | @tsv')"
    if ! printf '%s\n' "$WORKFLOW_RUNS" | awk -F '\t' -v commit="$RELEASE_COMMIT" \
        '$1 + 0 >= latest + 0 { latest = $1; sha = $2; branch = $3; event = $4; status = $5; conclusion = $6; path = $7; found = 1 }
         END { passed = found && sha == commit && branch == "main" && event == "push" && status == "completed" && conclusion == "success" && path == ".github/workflows/ci.yml"; exit(passed ? 0 : 1) }'; then
        echo "❌ 缺少该 main 提交最新且成功的 GitHub Actions push CI: $RELEASE_COMMIT" >&2
        exit 1
    fi
else
    RELEASE_COMMIT="${NEXTYPE_RELEASE_COMMIT:-$(git rev-parse HEAD)}"
    if [[ ! "$RELEASE_COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
        echo "❌ NEXTYPE_RELEASE_COMMIT 必须是 40 位小写 Git SHA" >&2
        exit 1
    fi
fi

node scripts/version-contract.js check "$VERSION"
node scripts/sync-app-store-link.js require-configured

if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || [ "$TAG" != "v$VERSION" ]; then
    echo "❌ Release tag 必须与版本一致: v$VERSION" >&2
    exit 1
fi

find_single_artifact() {
    local explicit_path="$1"
    local search_dir="$2"
    local pattern="$3"
    local label="$4"
    local matches=()

    if [ -n "$explicit_path" ]; then
        if [ ! -f "$explicit_path" ]; then
            echo "❌ $label 不存在: $explicit_path" >&2
            return 1
        fi
        printf '%s\n' "$explicit_path"
        return
    fi

    if [ -d "$search_dir" ]; then
        while IFS= read -r candidate; do
            matches+=("$candidate")
        done < <(find "$search_dir" -maxdepth 1 -type f -name "$pattern" -print | sort)
    fi
    if [ "${#matches[@]}" -ne 1 ]; then
        echo "❌ ${label} 必须唯一匹配版本 ${VERSION}，当前找到 ${#matches[@]} 个；请显式设置产物路径" >&2
        return 1
    fi
    printf '%s\n' "${matches[0]}"
}

remote_tag_commit() {
    local tag="$1"
    local refs
    if ! refs="$(git ls-remote --tags origin "refs/tags/$tag" "refs/tags/$tag^{}")"; then
        return 2
    fi
    if [ -z "$refs" ]; then
        return 1
    fi
    local peeled
    local direct
    peeled="$(printf '%s\n' "$refs" | awk '$2 ~ /\^\{\}$/ { print $1; exit }')"
    direct="$(printf '%s\n' "$refs" | awk '$2 !~ /\^\{\}$/ { print $1; exit }')"
    printf '%s\n' "${peeled:-$direct}"
}

MAC_DMG="$(find_single_artifact "${NEXTYPE_MAC_DMG:-}" "$MAC_DMG_DIR" "*${VERSION}*.dmg" "macOS DMG")"
WINDOWS_INSTALLER="$(find_single_artifact "${NEXTYPE_WINDOWS_INSTALLER:-}" "$WINDOWS_BUNDLE_DIR" "*${VERSION}*.exe" "Windows NSIS 安装包")"

for artifact in "$ANDROID_APK" "$IOS_IPA"; do
    if [ ! -s "$artifact" ]; then
        echo "❌ 发布产物不存在或为空: $artifact" >&2
        exit 1
    fi
done
for artifact in "$MAC_DMG" "$WINDOWS_INSTALLER"; do
    if [ ! -s "$artifact" ] || [[ "$(basename "$artifact")" != *"$VERSION"* ]]; then
        echo "❌ 产物为空或文件名版本不匹配: $artifact" >&2
        exit 1
    fi
done

find_android_tool() {
    local tool_name="$1"
    local override="$2"
    if [ -n "$override" ] && [ -x "$override" ]; then
        printf '%s\n' "$override"
        return
    fi
    if command -v "$tool_name" >/dev/null 2>&1; then
        command -v "$tool_name"
        return
    fi
    local sdk_root="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
    if [ -z "$sdk_root" ] && [ -f NextypeAndroid/local.properties ]; then
        sdk_root="$(sed -n 's/^sdk\.dir=//p' NextypeAndroid/local.properties | head -1)"
    fi
    local candidate=""
    if [ -n "$sdk_root" ] && [ -d "$sdk_root/build-tools" ]; then
        candidate="$(find "$sdk_root/build-tools" -type f -name "$tool_name" -perm -111 -print | sort -r | head -1)"
    fi
    if [ -z "$candidate" ]; then
        echo "❌ 找不到 Android 工具 $tool_name" >&2
        return 1
    fi
    printf '%s\n' "$candidate"
}

AAPT="$(find_android_tool aapt "${NEXTYPE_AAPT:-}")"
APKSIGNER="$(find_android_tool apksigner "${NEXTYPE_APKSIGNER:-}")"
APK_BADGING="$($AAPT dump badging "$ANDROID_APK")"
APK_PACKAGE="$(printf '%s\n' "$APK_BADGING" | sed -n "s/^package: name='\([^']*\)'.*/\1/p" | head -1)"
APK_VERSION="$(printf '%s\n' "$APK_BADGING" | sed -n "s/.*versionName='\([^']*\)'.*/\1/p" | head -1)"
APK_BUILD="$(printf '%s\n' "$APK_BADGING" | sed -n "s/.*versionCode='\([^']*\)'.*/\1/p" | head -1)"
if [ "$APK_PACKAGE" != "$EXPECTED_BUNDLE_ID" ]; then
    echo "❌ Android APK 包名不匹配: ${APK_PACKAGE:-unknown} != $EXPECTED_BUNDLE_ID" >&2
    exit 1
fi
if [ "$APK_VERSION" != "$VERSION" ]; then
    echo "❌ Android APK 版本不匹配: ${APK_VERSION:-unknown} != $VERSION" >&2
    exit 1
fi
if [ "$APK_BUILD" != "$EXPECTED_BUILD" ]; then
    echo "❌ Android APK 构建号不匹配: ${APK_BUILD:-unknown} != $EXPECTED_BUILD" >&2
    exit 1
fi
APK_SIGNATURE_INFO="$("$APKSIGNER" verify --verbose --print-certs "$ANDROID_APK")"
if ! printf '%s\n' "$APK_SIGNATURE_INFO" \
    | grep -Eq '^Verified using v(2|3|3\.1|4) scheme .*: true$'; then
    echo "❌ Android APK 必须启用 APK Signature Scheme v2 或更高版本" >&2
    exit 1
fi
APK_CERT_SHA256="$(printf '%s\n' "$APK_SIGNATURE_INFO" | sed -n 's/^Signer #[0-9][0-9]* certificate SHA-256 digest: //p' | head -1 | tr -d ':[:space:]' | tr '[:upper:]' '[:lower:]')"
NORMALIZED_ANDROID_CERT_SHA256="$(printf '%s' "$EXPECTED_ANDROID_CERT_SHA256" | tr -d ':[:space:]' | tr '[:upper:]' '[:lower:]')"
if [[ ! "$NORMALIZED_ANDROID_CERT_SHA256" =~ ^[0-9a-f]{64}$ ]] || [ "$APK_CERT_SHA256" != "$NORMALIZED_ANDROID_CERT_SHA256" ]; then
    echo "❌ Android APK 签名证书 SHA-256 不匹配" >&2
    exit 1
fi
APK_MANIFEST_XML="$($AAPT dump xmltree "$ANDROID_APK" AndroidManifest.xml)"
APK_SOURCE_COMMIT="$(printf '%s\n' "$APK_MANIFEST_XML" \
    | sed -n '/com\.nextype\.sourceCommit/{n;p;}' \
    | sed -n 's/.*Raw: "\([0-9a-f][0-9a-f]*\)".*/\1/p' \
    | head -1)"
if [ "$APK_SOURCE_COMMIT" != "$RELEASE_COMMIT" ]; then
    echo "❌ Android APK 源码提交不匹配: ${APK_SOURCE_COMMIT:-unknown} != $RELEASE_COMMIT" >&2
    exit 1
fi

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/nextype-release.XXXXXX")"
cleanup() {
    rm -rf "$TMP_ROOT"
}
trap cleanup EXIT HUP INT TERM

node scripts/verify-apple-release.js mac \
    --dmg "$MAC_DMG" \
    --bundle-id "$EXPECTED_BUNDLE_ID" \
    --version "$VERSION" \
    --team-id "$EXPECTED_APPLE_TEAM_ID" \
    --source-commit "$RELEASE_COMMIT"

node scripts/verify-apple-release.js ios \
    --ipa "$IOS_IPA" \
    --bundle-id "$EXPECTED_BUNDLE_ID" \
    --version "$VERSION" \
    --build "$EXPECTED_BUILD" \
    --team-id "$EXPECTED_APPLE_TEAM_ID" \
    --source-commit "$RELEASE_COMMIT" \
    --channel app-store

WINDOWS_ATTESTATION="${NEXTYPE_WINDOWS_ATTESTATION:-$WINDOWS_INSTALLER.attestation.json}"
WINDOWS_ATTESTATION_SIGNATURE="${NEXTYPE_WINDOWS_ATTESTATION_SIGNATURE:-$WINDOWS_ATTESTATION.sig}"
if [ ! -s "$WINDOWS_ATTESTATION" ]; then
    echo "❌ 缺少 Windows 原生签名校验凭据；请先在 Windows 上运行 scripts/verify-windows-release.ps1" >&2
    exit 1
fi
node scripts/release-artifacts.js verify-windows \
    "$VERSION" \
    "$WINDOWS_INSTALLER" \
    "$WINDOWS_ATTESTATION" \
    "$WINDOWS_ATTESTATION_SIGNATURE" \
    "$WINDOWS_ATTESTATION_PUBLIC_KEY" \
    "$WINDOWS_ATTESTATION_PUBLIC_KEY_SHA256" \
    "$EXPECTED_WINDOWS_CERT_THUMBPRINT" \
    "$RELEASE_COMMIT"

MAC_RELEASE="$TMP_ROOT/Nextype_${VERSION}_macOS.dmg"
WINDOWS_RELEASE="$TMP_ROOT/$(basename "$WINDOWS_INSTALLER")"
WINDOWS_ATTESTATION_RELEASE="$TMP_ROOT/$(basename "$WINDOWS_ATTESTATION")"
WINDOWS_ATTESTATION_SIGNATURE_RELEASE="$TMP_ROOT/$(basename "$WINDOWS_ATTESTATION_SIGNATURE")"
ANDROID_RELEASE="$TMP_ROOT/Nextype_${VERSION}_Android.apk"
cp "$MAC_DMG" "$MAC_RELEASE"
cp "$WINDOWS_INSTALLER" "$WINDOWS_RELEASE"
cp "$WINDOWS_ATTESTATION" "$WINDOWS_ATTESTATION_RELEASE"
cp "$WINDOWS_ATTESTATION_SIGNATURE" "$WINDOWS_ATTESTATION_SIGNATURE_RELEASE"
cp "$ANDROID_APK" "$ANDROID_RELEASE"

(
    cd "$TMP_ROOT"
    shasum -a 256 \
        "$(basename "$MAC_RELEASE")" \
        "$(basename "$WINDOWS_RELEASE")" \
        "$(basename "$WINDOWS_ATTESTATION_RELEASE")" \
        "$(basename "$WINDOWS_ATTESTATION_SIGNATURE_RELEASE")" \
        "$(basename "$ANDROID_RELEASE")" > SHA256SUMS
)

RELEASE_NOTES="$TMP_ROOT/release-notes.md"
node - <<'NODE' > "$RELEASE_NOTES"
const release = require('./website/version.json');
console.log(`落笔 Nextype ${release.version}`);
console.log('');
console.log(release.releaseNotes || '');
console.log('');
console.log('升级说明：2.0 为协议强切版本，四端均需升级，升级后需要重新配对。');
NODE

echo "🏷️  版本：$VERSION"
echo "📦 macOS：$(basename "$MAC_RELEASE")"
echo "📦 Windows：$(basename "$WINDOWS_RELEASE")"
echo "📦 Android：$(basename "$ANDROID_RELEASE")"
echo "📱 iOS：App Store IPA 已验证（不上传 GitHub Release）"

if [ "$CHECK_ONLY" = "true" ]; then
    echo "✅ 四端发布产物校验通过；未创建或修改 GitHub Release"
    exit 0
fi

if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
    echo "❌ Release $TAG 已存在，请提升版本号后重试" >&2
    exit 1
fi

set +e
EXISTING_TAG_COMMIT="$(remote_tag_commit "$TAG")"
TAG_LOOKUP_STATUS=$?
set -e
if [ "$TAG_LOOKUP_STATUS" -eq 0 ]; then
    echo "❌ 远端 tag $TAG 已存在并指向 ${EXISTING_TAG_COMMIT}，禁止复用" >&2
    exit 1
fi
if [ "$TAG_LOOKUP_STATUS" -ne 1 ]; then
    echo "❌ 无法核对远端 tag $TAG" >&2
    exit 1
fi

PREVIOUS_LATEST_TAG="$(gh api "repos/$REPO/releases/latest" --jq .tag_name)"
if [[ ! "$PREVIOUS_LATEST_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || [ "$PREVIOUS_LATEST_TAG" = "$TAG" ]; then
    echo "❌ 无法确定可回退的上一版 latest: ${PREVIOUS_LATEST_TAG:-unknown}" >&2
    exit 1
fi
set +e
PREVIOUS_LATEST_COMMIT="$(remote_tag_commit "$PREVIOUS_LATEST_TAG")"
PREVIOUS_TAG_STATUS=$?
set -e
if [ "$PREVIOUS_TAG_STATUS" -ne 0 ] || [[ ! "$PREVIOUS_LATEST_COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
    echo "❌ 无法确定上一版源码提交: $PREVIOUS_LATEST_TAG" >&2
    exit 1
fi

ROLLBACK_MANIFEST="$TMP_ROOT/ROLLBACK.json"
REPOSITORY="$REPO" \
RELEASE_TAG="$TAG" \
RELEASE_VERSION="$VERSION" \
RELEASE_COMMIT="$RELEASE_COMMIT" \
PREVIOUS_LATEST_TAG="$PREVIOUS_LATEST_TAG" \
PREVIOUS_LATEST_COMMIT="$PREVIOUS_LATEST_COMMIT" \
node - <<'NODE' > "$ROLLBACK_MANIFEST"
const manifest = {
    schemaVersion: 1,
    repository: process.env.REPOSITORY,
    releaseTag: process.env.RELEASE_TAG,
    releaseVersion: process.env.RELEASE_VERSION,
    releaseCommit: process.env.RELEASE_COMMIT,
    previousLatestTag: process.env.PREVIOUS_LATEST_TAG,
    previousLatestCommit: process.env.PREVIOUS_LATEST_COMMIT,
    generatedAt: new Date().toISOString()
};
console.log(JSON.stringify(manifest, null, 2));
NODE

echo "🔄 远程写入前重新核对源码状态..."
git fetch --quiet origin main
if [ -n "$(git status --porcelain --untracked-files=normal)" ] \
    || [ "$(git branch --show-current)" != "main" ] \
    || [ "$(git rev-parse HEAD)" != "$RELEASE_COMMIT" ] \
    || [ "$(git rev-parse refs/remotes/origin/main)" != "$RELEASE_COMMIT" ]; then
    echo "❌ 产物验证期间源码或 origin/main 已变化，禁止创建 Release" >&2
    exit 1
fi

CREATE_STATUS=0
gh release create "$TAG" \
    "$MAC_RELEASE" "$WINDOWS_RELEASE" \
    "$WINDOWS_ATTESTATION_RELEASE" "$WINDOWS_ATTESTATION_SIGNATURE_RELEASE" \
    "$ANDROID_RELEASE" \
    "$TMP_ROOT/SHA256SUMS" "$ROLLBACK_MANIFEST" \
    --repo "$REPO" \
    --target "$RELEASE_COMMIT" \
    --title "落笔 Nextype v$VERSION" \
    --notes-file "$RELEASE_NOTES" \
    --draft \
    --latest=false || CREATE_STATUS=$?

if [ "$CREATE_STATUS" -ne 0 ]; then
    echo "❌ GitHub Draft 创建命令失败，正在核对远端是否已实际创建" >&2
    if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
        if ! NEXTYPE_ROLLBACK_CONFIRM="$TAG->$PREVIOUS_LATEST_TAG" \
            bash scripts/rollback-release.sh "$ROLLBACK_MANIFEST"; then
            echo "🚨 Draft 创建结果不确定且自动回滚失败，请立即检查 GitHub Release" >&2
        fi
    fi
    exit "$CREATE_STATUS"
fi

set +e
CREATED_TAG_COMMIT="$(remote_tag_commit "$TAG")"
CREATED_TAG_STATUS=$?
set -e
if [ "$CREATED_TAG_STATUS" -ne 0 ] || [ "$CREATED_TAG_COMMIT" != "$RELEASE_COMMIT" ]; then
    echo "❌ GitHub Draft 创建后的 tag 提交不匹配，禁止公开" >&2
    gh release edit "$TAG" --repo "$REPO" --draft=true --latest=false >/dev/null 2>&1 || true
    exit 1
fi

PUBLISH_STATUS=0
gh release edit "$TAG" --repo "$REPO" --draft=false --latest || PUBLISH_STATUS=$?
ACTUAL_LATEST="$(gh api "repos/$REPO/releases/latest" --jq .tag_name 2>/dev/null || true)"
set +e
FINAL_TAG_COMMIT="$(remote_tag_commit "$TAG")"
FINAL_TAG_STATUS=$?
set -e
if [ "$PUBLISH_STATUS" -ne 0 ] || [ "$ACTUAL_LATEST" != "$TAG" ] \
    || [ "$FINAL_TAG_STATUS" -ne 0 ] || [ "$FINAL_TAG_COMMIT" != "$RELEASE_COMMIT" ]; then
    echo "❌ 新版本公开或 latest 校验失败，立即恢复上一版 $PREVIOUS_LATEST_TAG" >&2
    if [ "$FINAL_TAG_STATUS" -eq 0 ] && [ "$FINAL_TAG_COMMIT" != "$RELEASE_COMMIT" ]; then
        set +e
        CURRENT_PREVIOUS_COMMIT="$(remote_tag_commit "$PREVIOUS_LATEST_TAG")"
        CURRENT_PREVIOUS_STATUS=$?
        set -e
        WITHDRAW_STATUS=0
        gh release edit "$TAG" --repo "$REPO" --draft=true --latest=false >/dev/null 2>&1 \
            || WITHDRAW_STATUS=$?
        RESTORE_STATUS=1
        RESTORED_LATEST=""
        if [ "$CURRENT_PREVIOUS_STATUS" -eq 0 ] \
            && [ "$CURRENT_PREVIOUS_COMMIT" = "$PREVIOUS_LATEST_COMMIT" ]; then
            RESTORE_STATUS=0
            gh release edit "$PREVIOUS_LATEST_TAG" --repo "$REPO" --draft=false --latest >/dev/null 2>&1 \
                || RESTORE_STATUS=$?
            RESTORED_LATEST="$(gh api "repos/$REPO/releases/latest" --jq .tag_name 2>/dev/null || true)"
        fi
        if [ "$WITHDRAW_STATUS" -ne 0 ] || [ "$RESTORE_STATUS" -ne 0 ] \
            || [ "$RESTORED_LATEST" != "$PREVIOUS_LATEST_TAG" ]; then
            echo "🚨 tag 异常且受保护的自动恢复未完成，请立即人工检查 GitHub Release" >&2
        fi
    elif ! NEXTYPE_ROLLBACK_CONFIRM="$TAG->$PREVIOUS_LATEST_TAG" \
        bash scripts/rollback-release.sh "$ROLLBACK_MANIFEST"; then
        echo "🚨 自动回滚也失败，请立即按 ROLLBACK.json 手工恢复 GitHub latest" >&2
    fi
    exit 1
fi
echo "✅ 四端产物已发布，并将 $TAG 切换为 latest"
