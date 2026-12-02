# 落笔 Nextype — iOS 端

Swift 原生 iOS 客户端。

## 技术栈

- 语言: Swift
- IDE: Xcode
- 最低版本: iOS 17.0+
- 加密: CryptoKit P-256 ECDH + HKDF-SHA256 + AES-256-GCM

## 前置条件

- Xcode 15+
- iOS 17.0+ 设备或模拟器

## 开发

1. 用 Xcode 打开 `NextypeApp/` 目录下的项目文件
2. 选择目标设备
3. Command + R 运行

## 构建

开发构建可直接通过 Xcode 运行。正式版必须从干净的 Git HEAD 创建 Archive，并把当前 40 位 commit 写入已签名的 `Info.plist`：

```bash
cd ..
export NEXTYPE_APPLE_TEAM_ID="YOUR_TEAM_ID"
SOURCE_COMMIT="$(git rev-parse HEAD)"
test -z "$(git status --porcelain --untracked-files=normal)"

xcodebuild \
  -project NextypeApp/NextypeApp.xcodeproj \
  -scheme NextypeApp \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath NextypeApp/build/NextypeApp.xcarchive \
  DEVELOPMENT_TEAM="$NEXTYPE_APPLE_TEAM_ID" \
  NEXTYPE_SOURCE_COMMIT="$SOURCE_COMMIT" \
  archive

xcodebuild -exportArchive \
  -archivePath NextypeApp/build/NextypeApp.xcarchive \
  -exportPath NextypeApp/build/export \
  -exportOptionsPlist NextypeApp/ExportOptions-AppStore.plist
```

`ExportOptions-AppStore.plist` 固定使用 `app-store-connect` 渠道，且禁止 Xcode 在导出时改写构建号。导出的 IPA 只用于本地门禁校验和 App Store Connect 提交，不通过 GitHub 公开分发。

### 验证 App Store IPA

```bash
node scripts/verify-apple-release.js ios \
  --ipa NextypeApp/build/export/NextypeApp.ipa \
  --bundle-id com.nextype.app \
  --version 2.0.0 \
  --build 20000 \
  --team-id "$NEXTYPE_APPLE_TEAM_ID" \
  --source-commit "$SOURCE_COMMIT" \
  --channel app-store
```

验证会检查 Bundle ID、版本、构建号、Team ID、`sourceCommit`、Apple Distribution 签名和 `embedded.mobileprovision`。公开发布要求 profile 未过期、`application-identifier` 匹配、`get-task-allow=false`，且不得包含 `ProvisionedDevices` 或 `ProvisionsAllDevices`。

## 许可证

[AGPL-3.0](../LICENSE)
