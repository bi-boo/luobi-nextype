# 落笔 Nextype — Agent 入口

本文件是各 Agent 客户端共用的唯一项目入口，随仓库公开，不写服务器 IP 和凭据。当前实现以源码为准；协议与安全模型见 `docs/architecture.md`，中继消息见 `docs/relay-server.md`，发布流程见 `docs/2.0-release-runbook.md`。

## 目录

| 目录 | 说明 |
|------|------|
| `NextypeMac/` | macOS 桌面端，Tauri 2 + Rust + 原生 HTML/JS。Mac 端踩坑记录见 `NextypeMac/CLAUDE.md` |
| `NextypeWindows/` | Windows 桌面端，与 Mac 端结构相同；平台专属的是剪贴板、热键、托盘和启动入口 |
| `desktop-shared/` | Mac 和 Windows 共用的 Rust 源码：中继客户端、加密、凭据存储、设备管理、日志、测试模式和大部分命令。两个工程在各自的 `mod.rs` 里用 `#[path]` 引用同一份文件 |
| `NextypeAndroid/` | Android 端，Kotlin + XML 布局 |
| `NextypeApp/` | iOS 端，SwiftUI |
| `relay-server/` | 中继服务器，Node.js 22 + WebSocket |
| `website/` | 官网静态页 |
| `electron-app/` | 已废弃的旧桌面端，分析和修改时一律忽略 |
| `vote/` | 与本项目无关的原型，忽略 |

## 开发约定

- `desktop-shared/src/` 下的 Rust 文件只有一份，改一处两端都生效；平台差异在文件内用 `#[cfg(target_os = ...)]` 区分。两端都需要的新逻辑放这里，不要在 `NextypeMac/` 和 `NextypeWindows/` 各写一份。
- 前端（`src/` 下的 HTML/JS/CSS）和 `clipboard.rs`、`hotkey_manager.rs`、`tray.rs`、`utils/config.rs`、`lib.rs` 等文件两端仍各有一份。修改其中 Mac 与 Windows 共有的逻辑时，检查另一端的同名文件是否需要同步修改，并在交付说明里写明是否已同步。
- 改动 `desktop-shared/` 或 Windows 端后，在 Mac 上可以对 Windows 目标做编译检查：`cd NextypeWindows/src-tauri && cargo check --lib --tests --target x86_64-pc-windows-msvc`。需要先 `rustup target add x86_64-pc-windows-msvc`，并在 `PATH` 里提供 `llvm-rc`（`brew install llvm`）。这只检查能否编译，不能运行测试，Windows 的测试由 CI 执行。
- 桌面端前端直接使用 `window.__TAURI__.core.invoke` 和 `window.__TAURI__.event.listen`，没有中间适配层。
- 桌面端 `tauri.conf.json` 的 `security.csp` 必须保持 `null`，原因见 `NextypeMac/CLAUDE.md`。
- 协议 v2 的改动要同时覆盖四端和中继，并补 `relay-server/test/` 的测试。
- `relay-server/test/e2e.test.js` 是端到端测试：启动真实中继，用 `test/support/scripted-peer.js` 里的脚本客户端扮演手机和电脑，走配对、加密收发和回执。改动配对流程、信封格式或回执消息时，先在这里补用例。其中的固定向量与 `desktop-shared/src/services/relay_crypto.rs` 的测试共用，改一处要同步另一处。

## 设备身份

- 每台设备首次启动时生成 `authToken`，设备 ID 由它派生：`SHA-256("nextype-device-v2\0" + authToken)` 的前 32 位十六进制。中继按设备 ID 路由，并校验派生关系。
- 桌面端的 `authToken` 存在系统凭据库（macOS Keychain / Windows 凭据管理器），服务名 `com.nextype.desktop.relay.v2`。凭据丢失或被替换后设备 ID 会变，用户必须重新配对。
- 桌面端 `tauri.conf.json` 的 `identifier` 是 `com.nextype.app`，它决定本地配置目录（macOS 为 `~/Library/Application Support/com.nextype.app/`）。不要修改 `identifier`。
- 排查「手机发了电脑没收到」时，先核对手机端发送的目标设备 ID 与电脑端当前设备 ID 是否一致，再查中继信任库。

## 连接恢复

四端断线后都持续重连、不设次数上限，间隔为 1、2、4、8 秒，之后固定 15 秒（手机端只在前台重连）。改动其中一端的节奏时同步其余几端。

- 桌面端每 10 秒发一次心跳。超过 35 秒没收到服务端任何消息、心跳发送失败、或两次心跳之间系统时间走了 30 秒以上（说明电脑休眠过），都会立即重建连接。
- iOS 回到前台或网络变化时，连接看似正常也会探测一次，3 秒内没有回应就重建；握手 10 秒内没完成注册也会放弃并重连。
- Android 进后台时主动断开全部连接，回到前台重连；前台期间默认网络切换时立即重建连接。

## 版本更新提示

官网的 `website/version.json` 是各端判断有没有新版本的唯一来源，发版时由 `bump-version.sh` 更新。桌面端和 Android 只在用户打开设置时请求一次，有更新就在设置里显示一行可点的提示（桌面端在「关于」页，Android 在设置页底部），不弹窗、不在后台检查。下载地址固定为 GitHub Releases，不取自 `version.json`。iOS 没有分发渠道，不做提示。

## 构建

- Mac 正式包：在 `NextypeMac/` 下执行 `bash build.sh`。签名身份通过环境变量 `APPLE_SIGNING_IDENTITY` 传入，脚本会签名并提交公证，公证凭据取自钥匙串里名为 `nextype-notary` 的 notarytool 配置（保存方法见 `NextypeMac/README.md`），不需要在命令行传密码；`tauri.conf.json` 里的 `signingIdentity` 为 `null`，直接运行 `npm run tauri build` 得不到正式签名包。
- Android 装到真机：`cd NextypeAndroid && bash build-and-install.sh`，需要手机通过 USB 连接并开启 USB 调试。系统 Java 不可用时先执行 `export JAVA_HOME="$(brew --prefix openjdk@17)"`。
- iOS：用 Xcode 打开 `NextypeApp/NextypeApp.xcodeproj`，最低系统版本 iOS 17。
- 中继测试与端到端测试：`cd relay-server && npm test`，几秒内跑完，CI 每次提交都会执行。
- iOS 真实 App 端到端测试：`bash test/e2e-app/run-ios.sh`，约两分钟。脚本会在名为 `Nextype-E2E` 的专用模拟器上安装 App，启动本地中继和脚本电脑端（`test/e2e-app/stub-desktop.js`），再用 Maestro 跑 `test/e2e-app/ios-flows/` 里的流程：配对、发送、失败回执、草稿恢复、电脑离线与恢复、中继停机后恢复。运行期间本机 8444 和 8445 端口不能被占用。只在本机运行，未接入 CI。
- Android 真实 App 端到端测试：`bash test/e2e-app/run-android.sh`，约两分钟。脚本用 `-PnextypeE2eRelayUrl=ws://10.0.2.2:8444` 构建一份连本地中继的调试包，装到 Android 模拟器（没有运行中的模拟器时自动启动第一台 AVD），再用 Maestro 跑 `test/e2e-app/android-flows/` 里的流程。Maestro 在 Android 上不能输入中文，流程里的输入用英文，中文内容由脚本写进调试包的草稿存储后发送。Android 的提示是 Toast，流程不断言提示文字，只断言输入框内容和脚本电脑端实际收到的内容。运行期间本机 8444 和 8445 端口不能被占用。只在本机运行，未接入 CI。
- Mac 真实应用端到端测试：`bash test/e2e-app/run-mac.sh`，首次构建约一分钟，之后几秒。脚本构建一份独立标识 `com.nextype.app.e2e` 的调试版应用，让它连本地中继（8446 端口），由脚本手机端完成配对、收发、失败回执，并验证应用重启后配对仍有效。只在本机运行，未接入 CI。
- 桌面端测试模式（`desktop-shared/src/utils/e2e.rs`）只在调试构建里生效，由环境变量 `NEXTYPE_E2E_DIR` 打开：设备身份和密钥存到该目录而不是系统凭据库，收到的内容写入 `received.jsonl` 而不是粘贴，并跳过辅助功能授权的重置。真实的按键粘贴和辅助功能授权不在自动化范围内，改动 `clipboard.rs` 的粘贴逻辑后仍需真机验证。

## 服务器与部署

| 项目 | 值 |
|------|-----|
| SSH 目标 | `nextype`（以本机 `~/.ssh/config` 为准，IP 不写入本文件） |
| v2 中继 | 目录 `/home/ubuntu/relay-server-v2/`，PM2 进程 `nextype-relay-v2`，端口 8444，使用 `/home/ubuntu/.local/node22` 下的 Node 22 |
| v2 信任库 | `/home/ubuntu/relay-server-v2/trust_relationships_v2.json` |
| 1.x 中继 | 目录 `/home/ubuntu/relay-server/`，PM2 进程 `nextype-relay`，端口 8443，使用系统 Node 18；过渡期内不改动 |
| 官网目录 | `/var/www/nextype-website/` |
| 域名 | `nextypeapi.yuanfengai.cn`（中继）、`yuanfengai.cn`（官网） |

- 同一台服务器上还运行着其他项目的 PM2 服务。不要升级系统 Node，不要执行 `pm2 restart all` 这类影响全部进程的命令。
- 部署脚本只允许在干净且与 `origin/main` 一致的 `main` 上执行。部署和发布属于远程变更，执行前向用户确认。

部署 v2 中继：

```bash
NEXTYPE_DEPLOY_COMMIT="$(git rev-parse HEAD)" NEXTYPE_SSH_TARGET=nextype NEXTYPE_RELAY_NODE_BIN_DIR=/home/ubuntu/.local/node22/bin bash relay-server/deploy.sh
```

部署官网：

```bash
NEXTYPE_DEPLOY_COMMIT="$(git rev-parse HEAD)" NEXTYPE_SSH_TARGET=nextype bash website/deploy.sh
```

## Gotchas

- macOS 全局 Fn 热键不要使用单独 Fn、Fn+Shift、Fn+Ctrl、Fn+Enter、Fn+Delete；这类组合会迫使应用长期处理纯修饰键或特殊键事件，容易影响系统交互流畅度。正确做法：只支持 Fn+普通按键，并保留非 Fn 备用快捷键。
- `relay-server/manage.js` 修改信任库时会停掉中继并整份写回，执行期间所有用户断线，且读取之后新建的配对会被覆盖。只在确认没有用户正在配对时使用。
