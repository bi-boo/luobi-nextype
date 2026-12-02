#!/bin/bash
# 官网版本化部署：上传 staging，生成不可变 release 目录，用软链接原子切换。

set -euo pipefail

SSH_TARGET="${NEXTYPE_SSH_TARGET:-}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
WEB_ROOT="${NEXTYPE_WEBSITE_ROOT:-/var/www/nextype-website}"
RELEASES_DIR="${NEXTYPE_WEBSITE_RELEASES_DIR:-/var/www/nextype-website-releases}"
STAGING_ROOT="${NEXTYPE_WEBSITE_STAGING_ROOT:-/home/ubuntu/website-staging}"
HEALTH_URL="${NEXTYPE_WEBSITE_HEALTH_URL:-https://yuanfengai.cn/}"
RELEASE_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
REMOTE_STAGE="$STAGING_ROOT/$RELEASE_ID"
WEBSITE_FILES=(
  index.html
  style.css
  privacy.html
  terms.html
  robots.txt
  sitemap.xml
  favicon.ico
  version.json
  assets
)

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

for file in "${WEBSITE_FILES[@]}"; do
  if [ ! -e "$SCRIPT_DIR/$file" ]; then
    echo "❌ 缺少官网文件: $SCRIPT_DIR/$file"
    exit 1
  fi
done


"$PROJECT_ROOT/scripts/release-source-guard.sh"
node "$PROJECT_ROOT/scripts/sync-app-store-link.js" require-configured

EXPECTED_VERSION="$(node -p "require(process.argv[1]).version" "$SCRIPT_DIR/version.json")"
EXPECTED_MIN_VERSION="$(node -p "require(process.argv[1]).minVersion" "$SCRIPT_DIR/version.json")"
EXPECTED_BUILD_NUMBER="$(node -p "require(process.argv[1]).buildNumber" "$SCRIPT_DIR/version.json")"
if ! [[ "$EXPECTED_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
  || ! [[ "$EXPECTED_MIN_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
  || ! [[ "$EXPECTED_BUILD_NUMBER" =~ ^[1-9][0-9]*$ ]]; then
  echo "❌ version.json 的 version、minVersion 或 buildNumber 无效" >&2
  exit 1
fi

echo "📦 创建官网 staging: $REMOTE_STAGE"
ssh "${SSH_OPTIONS[@]}" "$DESTINATION" bash -s -- "$REMOTE_STAGE" <<'REMOTE_PREPARE'
set -euo pipefail
stage="$1"
rm -rf -- "$stage"
mkdir -p -- "$stage"
REMOTE_PREPARE

scp -r "${SSH_OPTIONS[@]}" \
  "${WEBSITE_FILES[@]/#/$SCRIPT_DIR/}" \
  "$DESTINATION:$REMOTE_STAGE/"

echo "🔄 创建 release 并原子切换..."
ssh "${SSH_OPTIONS[@]}" "$DESTINATION" bash -s -- \
  "$REMOTE_STAGE" "$WEB_ROOT" "$RELEASES_DIR" "$RELEASE_ID" "$HEALTH_URL" \
  "$EXPECTED_VERSION" "$EXPECTED_MIN_VERSION" "$EXPECTED_BUILD_NUMBER" <<'REMOTE_ACTIVATE'
set -euo pipefail

stage="$1"
web_root="$2"
releases_dir="$3"
release_id="$4"
health_url="$5"
expected_version="$6"
expected_min_version="$7"
expected_build_number="$8"
new_release="$releases_dir/$release_id"
legacy_release="$releases_dir/legacy-$release_id"
link_candidate="${web_root}.next-$release_id"
previous_kind="none"
previous_target=""
rollback_needed=0

health_check() {
  test -L "$web_root"
  test -s "$web_root/index.html"
  health_root="${health_url%/}"
  version_response="$(mktemp)"
  page_response="$(mktemp)"
  if ! curl --fail --silent --show-error --location --max-time 10 \
    --header 'Cache-Control: no-cache' \
    --output "$version_response" \
    "$health_root/version.json?deploy=$release_id"; then
    rm -f -- "$version_response" "$page_response"
    return 1
  fi
  if ! curl --fail --silent --show-error --location --max-time 10 \
    --header 'Cache-Control: no-cache' \
    --output "$page_response" \
    "$health_root/?deploy=$release_id"; then
    rm -f -- "$version_response" "$page_response"
    return 1
  fi
  if ! node - "$version_response" "$expected_version" "$expected_min_version" "$expected_build_number" <<'NODE_VERSION_CHECK'
const fs = require('node:fs');
const [file, expectedVersion, expectedMinVersion, expectedBuildNumber] = process.argv.slice(2);
try {
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  const valid = payload.version === expectedVersion
    && payload.minVersion === expectedMinVersion
    && String(payload.buildNumber) === expectedBuildNumber;
  process.exit(valid ? 0 : 1);
} catch {
  process.exit(1);
}
NODE_VERSION_CHECK
  then
    rm -f -- "$version_response" "$page_response"
    return 1
  fi
  if grep -Eiq '敬请期待|coming[[:space:]-]*soon' "$page_response"; then
    rm -f -- "$version_response" "$page_response"
    return 1
  fi
  rm -f -- "$version_response" "$page_response"
}

rollback() {
  set +e
  echo "⚠️ 官网健康检查失败，正在回滚..." >&2
  sudo rm -f -- "$link_candidate"
  case "$previous_kind" in
    symlink)
      sudo ln -s -- "$previous_target" "$link_candidate"
      sudo mv -Tf -- "$link_candidate" "$web_root"
      ;;
    directory)
      sudo rm -f -- "$web_root"
      sudo mv -- "$legacy_release" "$web_root"
      ;;
    none)
      sudo rm -f -- "$web_root"
      ;;
  esac
  if test -s "$web_root/index.html" \
    && curl --fail --silent --show-error --location --max-time 10 "$health_url" >/dev/null; then
    echo "✅ 官网已回滚到上一版本" >&2
  else
    echo "❌ 官网回滚后仍未通过健康检查，请立即人工介入" >&2
  fi
}

on_exit() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ] && [ "$rollback_needed" -eq 1 ]; then
    rollback
  fi
  exit "$status"
}
trap on_exit EXIT

sudo -n true
sudo mkdir -p -- "$releases_dir"
sudo rm -rf -- "$new_release"
sudo mkdir -p -- "$new_release"
sudo cp -a -- "$stage/." "$new_release/"
sudo chown -R www-data:www-data "$new_release"
test -s "$new_release/index.html"
test -s "$new_release/style.css"

if [ -L "$web_root" ]; then
  previous_kind="symlink"
  previous_target=$(readlink -f "$web_root")
elif [ -d "$web_root" ]; then
  previous_kind="directory"
elif [ -e "$web_root" ]; then
  echo "❌ $web_root 既不是目录也不是软链接" >&2
  exit 1
fi
# 首次切换时把旧目录整体保留为回滚 release；后续部署只替换软链接。
if [ "$previous_kind" = "directory" ]; then
  sudo mv -- "$web_root" "$legacy_release"
fi
rollback_needed=1
sudo rm -f -- "$link_candidate"
sudo ln -s -- "$new_release" "$link_candidate"
sudo mv -Tf -- "$link_candidate" "$web_root"

health_check
rollback_needed=0
rm -rf -- "$stage"
echo "✅ 官网健康检查通过"
echo "🛡️ 当前 release: $new_release"
if [ "$previous_kind" = "symlink" ]; then
  echo "🛡️ 上一 release: $previous_target"
elif [ "$previous_kind" = "directory" ]; then
  echo "🛡️ 上一 release: $legacy_release"
fi
REMOTE_ACTIVATE

echo "✅ 官网部署完成"
