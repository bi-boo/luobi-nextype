# 落笔 Nextype — macOS 端

基于 Tauri 2.x 的 macOS 桌面客户端。

## 技术栈

- 后端: Rust (Tauri 2.x)
- 前端: 原生 HTML / CSS / JavaScript
- 系统要求: macOS 11.0+

## 前置条件

- [Rust](https://rustup.rs/) (最新稳定版)
- [Node.js](https://nodejs.org/) 22（与 CI 一致）
- Xcode Command Line Tools: `xcode-select --install`

## 开发

```bash
cd NextypeMac
npm install
npm run tauri dev
```

## 构建

```bash
# ad-hoc 签名，仅供本机测试
NEXTYPE_BUILD_MODE=development bash build.sh

# 正式构建：必须从干净的 Git HEAD 执行
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAM_ID)"
export APPLE_TEAM_ID="YOUR_TEAM_ID"
NEXTYPE_BUILD_MODE=release bash build.sh
```

公证凭据保存在钥匙串里，只需保存一次。下面的命令会提示输入 Apple ID 和 App 专用密码，密码不会出现在命令行或环境变量中：

```bash
xcrun notarytool store-credentials nextype-notary --team-id YOUR_TEAM_ID
```

配置名默认是 `nextype-notary`，可用环境变量 `NEXTYPE_NOTARY_PROFILE` 指定别的名称。不想用钥匙串时，同时设置 `APPLE_ID` 和 `APP_SPECIFIC_PASSWORD` 两个环境变量，构建脚本会改用它们。

正式模式会将当前 40 位 Git commit 写入 App 已签名的 `Info.plist`，然后完成 Developer ID 签名、公证、票据装订和产物验证。证书或公证凭据缺失时会终止，不会降级为 ad-hoc 签名。

构建产物位于 `src-tauri/target/release/bundle/`。

### 独立验证正式 DMG

```bash
SOURCE_COMMIT="$(git rev-parse HEAD)"
node ../scripts/verify-apple-release.js mac \
  --dmg "src-tauri/target/release/bundle/dmg/落笔 Nextype_2.0.0_aarch64.dmg" \
  --bundle-id com.nextype.app \
  --version 2.0.0 \
  --team-id "$APPLE_TEAM_ID" \
  --source-commit "$SOURCE_COMMIT"
```

验证内容包括 Bundle ID、版本、Team ID、`sourceCommit`、Developer ID Application 签名、`codesign`、`spctl` 和 DMG 的 `xcrun stapler validate`。

## 项目结构

```
NextypeMac/
├── src/                  # 前端代码 (HTML/CSS/JS)
├── src-tauri/
│   ├── src/
│   │   ├── commands/     # Tauri 命令处理
│   │   ├── services/     # 核心服务 (中继、剪贴板、快捷键)
│   │   └── utils/        # 工具模块
│   ├── Cargo.toml
│   └── tauri.conf.json
├── build.sh              # 签名构建脚本
└── package.json
```

## 许可证

[AGPL-3.0](../LICENSE)
