# 落笔 Nextype — 中继服务器

WebSocket 中继服务器，负责协议 v2 设备身份校验、配对管理、在线状态和密文转发。完整协议见 [docs/relay-server.md](../docs/relay-server.md)。

## 技术栈

- 运行时: Node.js 22+
- WebSocket: ws 库
- 进程管理: pm2 (生产环境)
- 传输: 生产环境强制 TLS 1.2+
- 存储: 原子写入的 JSON 信任库 + 轮换备份

v2 默认使用 `trust_relationships_v2.json` 和 `backups-v2/`。原 v1 的
`trust_relationships.json` 和 `backups/` 不会被读写，可在服务端代码回滚时直接恢复。

## 协议 v2 身份与回执约定

四端必须用同一条规则从本机 `authToken` 派生设备 ID：

```text
baseDeviceId = lowercase_hex(
  SHA-256(UTF-8("nextype-device-v2\0" + authToken))
).slice(0, 32)
```

`authToken` 是 43–128 个 Base64URL 字符。主连接使用 `baseDeviceId`，其他通道分别使用
`baseDeviceId_sync`、`baseDeviceId_ctrl` 和 `baseDeviceId_query`。中继会去掉通道后缀，并严格校验
主设备 ID 是否与 `authToken` 匹配。

固定测试向量：

```text
authToken = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
baseDeviceId = 822b8f6d9b2a5c90775c01f60eb4fc97
```

配对码注册成功后，`code_registered` 返回 `pairingSessionId`。手机端每次
`verify_code` 必须携带 16–128 个 Base64URL 字符的顶层 `messageId`。已经配对的两台设备
不能直接覆盖密钥，必须先解除配对再重新配对。

有效验证不会立即写入信任关系。中继创建 30 秒的 pending transaction，分别发送
`pairing_prepare_client` 和 `pairing_prepare_server`。两端校验 `messageId`、`pairingSessionId`、
对端公钥和原 WebSocket 会话，安全落盘 provisional 配对状态后，分别返回
`pairing_commit_client` 和 `pairing_commit_server`。中继只在两个 commit 都到齐、两端仍是原始
primary socket 时原子写入信任关系，然后向双方发送 `pairing_committed`。

任一端预提交失败时发送 `pairing_abort`。中继在超时、断线、取消或存储失败时向可发送端返回
`pairing_aborted`，且不留下活跃关系。信任关系持久化成功后即进入提交态；若 final 因断线没有送达，
端上重连后以 `trust_list` 收敛 provisional 状态。`trust_list.pendingPairings`
仅返回当前身份参与的未决事务，字段为 `messageId`、`pairingSessionId`、`peerDeviceId`、
`status` 和 `expiresAt`。精确匹配的事务仍存在时必须保留 provisional；事务消失后，
`devices` 包含对端则确认提交，否则回滚。迟到、重复或与当前
`messageId` / `pairingSessionId` 不匹配的 commit、abort 和 final 都必须忽略或拒绝。

信任库写入会先 `fsync` 临时文件、原子替换正式文件，再有限重试目录
`fsync`。如果目录持久性仍无法确认，即使正式文件当前回读匹配，中继也不会下发
`pairing_committed` 或 `pairing_aborted`。服务立即进入 fail-stop，关闭当前会话并以非零状态
交给 PM2 重启；重启后以重新加载的信任库为权威结果，端上通过 `trust_list` 收敛。

密文成功写入目标 WebSocket 发送队列后，中继返回
`relay_accepted { messageId }`。该消息只表示中继已接收，不表示目标设备已处理。最终成功以目标端返回的
加密 `ack { replyTo: messageId }` 为准。可关联的服务端 `error` 也会带回同一个 `messageId`。

## 快速启动

```bash
cd relay-server
npm ci
npm start
```

服务默认在 `0.0.0.0:8444` 启动 HTTPS/WSS，需要有效证书文件。低于 Node.js 22 时启动会直接失败。启动后可通过 `GET /healthz` 检查应用和存储层状态；响应包含实际运行进程的 `nodeVersion` 和 `nodeMajor`，便于发现 PM2 与 SSH PATH 不一致。持久性无法确认时返回 HTTP 503 和 `status: "fatal"`。

官方中继的 v2 服务与 1.x 服务并行运行：v2 部署在独立目录 `/home/ubuntu/relay-server-v2`、PM2 进程 `nextype-relay-v2`、端口 8444；1.x 服务留在 8443，过渡期结束后下线。首次部署前需要在该目录准备 `ssl/` 证书，步骤见 [2.0 发布手册](../docs/2.0-release-runbook.md)。

生产部署只允许从已同步的干净 `main` 提交执行：

```bash
NEXTYPE_DEPLOY_COMMIT="$(git rev-parse HEAD)" \
  NEXTYPE_SSH_TARGET=nextype \
  bash relay-server/deploy.sh
```

## 自建部署

### 1. 服务器要求

- Node.js 22+
- 公网 IP 或域名
- SSL 证书（生产环境必需）

### 2. 部署步骤

```bash
# 上传代码到服务器
scp -r relay-server/ user@your-server:/path/to/

# 在服务器上安装依赖并启动
ssh user@your-server
cd /path/to/relay-server
npm ci --omit=dev
pm2 start server.js --name nextype-relay-v2
```

### 3. 配置客户端

各端目前都没有修改中继地址的设置界面，需要按下面的方式指向你的服务器：

- macOS / Windows：退出应用后，编辑配置目录下 `config.json` 里的 `relayServerUrl`（macOS 位于 `~/Library/Application Support/com.nextype.app/`），再重新启动。
- Android：修改 `NextypeAndroid/app/build.gradle.kts` 中的 `RELAY_URL` 后重新构建。
- iOS：修改 `NextypeApp/NextypeApp/ConnectionManager.swift` 中的 `serverUrl` 后重新构建。

## 环境变量

部署脚本支持以下环境变量：

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `NEXTYPE_SSH_TARGET` | SSH config 别名或 `user@host`，优先使用 | 无 |
| `NEXTYPE_SERVER_IP` | 未设置 SSH 别名时的备用服务器 IP | 无 |
| `NEXTYPE_SERVER_USER` | IP 模式的 SSH 用户名 | ubuntu |
| `NEXTYPE_SSH_KEY` | IP 模式的 SSH 密钥路径 | 无（IP 模式必须设置） |
| `NEXTYPE_RELAY_TLS_SERVER_NAME` | 部署健康检查校验的 TLS 域名 | `nextypeapi.yuanfengai.cn` |
| `NEXTYPE_RELAY_REMOTE_DIR` | 远程部署目录 | `/home/ubuntu/relay-server-v2` |
| `NEXTYPE_RELAY_PM2_NAME` | PM2 进程名 | `nextype-relay-v2` |
| `NEXTYPE_RELAY_NODE_BIN_DIR` | 远程并排安装的 Node 22 的 bin 目录；系统 Node 已满足要求时留空 | 无 |
| `NEXTYPE_RELAY_HEALTH_PORT` | 部署时传给进程的监听端口，也是健康检查端口 | 8444 |
| `PORT` | 监听端口 | 8444 |
| `HOST` | 监听地址 | 0.0.0.0 |
| `SSL_CERT_PATH` | TLS 证书链路径 | `ssl/fullchain.pem` |
| `SSL_KEY_PATH` | TLS 私钥路径 | `ssl/privkey.pem` |
| `ALLOWED_ORIGINS` | 允许的 WebSocket Origin，逗号分隔 | 官网两个 HTTPS Origin |
| `DB_CORRUPTION_POLICY` | 主库损坏时 `recover` 或 `fail-fast` | `recover` |
| `NEXTYPE_RELAY_DATA_FILE` | v2 信任库路径 | `trust_relationships_v2.json` |
| `NEXTYPE_RELAY_BACKUP_DIR` | v2 备份目录 | `backups-v2/` |
| `ALLOW_INSECURE_WS` | 仅本地开发允许明文 WS | `false` |
| `NEXTYPE_DEPLOY_COMMIT` | 待部署的完整 Git HEAD，必须等于最新 `origin/main` | 无（必须设置） |

`NODE_ENV=production` 时设置 `ALLOW_INSECURE_WS=true` 会直接拒绝启动。

## 验证

```bash
npm test
npm audit --omit=dev
```

## 许可证

[AGPL-3.0](../LICENSE)
