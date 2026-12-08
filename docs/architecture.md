# 落笔 Nextype 2.0 架构总览

## 系统边界

落笔采用“移动端 ↔ 公网中继 ↔ 桌面端”的星型拓扑。macOS 和 Windows 为 `server` 角色，Android 和 iOS 为 `client` 角色。所有生产连接必须使用 WSS。

```text
Android / iOS
      │ WSS + 加密业务信封
      ▼
中继服务器 ── 身份校验、配对、在线状态、密文转发
      ▲
      │ WSS + 加密业务信封
macOS / Windows
```

中继服务器可见设备 ID、设备名称、平台、角色、在线状态和配对关系。它不接收端侧私钥或共享密钥，不持久化业务消息。

## 协议 v2

### 设备身份

每台设备首次启动时生成高强度 `authToken`。主设备 ID 固定为 `SHA-256(UTF-8("nextype-device-v2\0" + authToken))` 的小写十六进制前 32 位。客户端在 `register` 消息中提交：

- `protocolVersion: 2`
- `deviceId`
- `deviceName`
- `role`
- `platform`
- `authToken`

服务端校验设备 ID 的派生关系，只保存 `authToken` 的 SHA-256 哈希。同一 `deviceId` 之后必须提交相同凭据，防止第三方通过伪造设备 ID 接管身份。未完成注册的连接无法转发、查询或修改配对数据。

### 配对与密钥协商

1. 桌面端生成 6 位随机配对码和临时 P-256 密钥对。
2. 桌面端只向中继注册配对码和公钥，私钥仅留在内存；中继返回随机 `pairingSessionId`。
3. 移动端输入配对码，同样生成临时 P-256 密钥对，并为本次 `verify_code` 生成独立的 16–128 位 Base64URL 顶层 `messageId`；该 ID 与本次临时私钥一起保存后提交公钥。
4. 中继校验配对码、角色、速率限制和连接状态后，向两端分别发送 `pairing_prepare_client` 和 `pairing_prepare_server`，交换双方公钥、同一 `pairingSessionId`、原请求 `messageId` 和事务过期时间。移动端只接受与当前请求匹配的准备消息；桌面端还必须精确匹配会话 ID 和本机公钥，不能回退使用最近生成的私钥。
5. 双方在本地执行 P-256 ECDH，用 HKDF-SHA256 和双方设备 ID 派生 256 位共享密钥，并把新密钥和配对记录写入持久化的预提交区。预提交不会出现在公开设备列表，也不会触发成功提示。
6. 本地预提交落盘成功后，桌面端发送 `pairing_commit_server`，移动端发送 `pairing_commit_client`；任一端写入失败会发送 `pairing_abort`，中继不会建立信任关系。
7. 中继只在收到同一会话的双方提交且确认两条 WebSocket 仍是当前主连接后，才原子写入信任库并向两端发送最终 `pairing_committed`。两端收到匹配的最终消息后才把预提交转为正式配对并显示成功。

配对码有效期为 60 秒，准备事务有效期为 30 秒，中继同时按设备和 IP 限制尝试频率。断线或最终消息丢失时，两端重连后用权威 `trust_list` 收敛预提交：若精确匹配的事务仍出现在 `pendingPairings` 中则继续保留并退避轮询；事务消失后，正式设备列表存在关系则确认，不存在则清理。这样可以区分「存储仍在提交」和「配对已经失败」。已配对双方不能直接覆盖密钥，必须先解除配对再重新配对。首次配对依赖中继正确传递公钥；对这一信任边界有更高要求时，应自建中继服务。

### 业务消息加密

所有 `relay.data` 都是 AES-256-GCM 认证加密信封：

```json
{
  "version": 2,
  "algorithm": "A256GCM",
  "messageId": "随机唯一值",
  "sentAt": 1783785600000,
  "nonce": "Base64",
  "ciphertext": "Base64"
}
```

附加认证数据为 `nextype-relay-v2|from|to|messageId|sentAt`。接收端校验发送方是否已配对、密钥是否属于协议 v2、GCM 标签、五分钟时间窗口和 `messageId` 重放缓存。旧版 CBC 密文、明文 `relay.data` 和旧密钥全部被拒绝。

中继返回的 `relay_accepted` 只表示密文已写入目标 WebSocket。桌面端处理业务内容成功后，再发送加密 `ack`，其中 `replyTo` 必须等于原信封 `messageId`。移动端只有收到该最终回执后才能清空用户输入。桌面端处理失败时发送加密的 `delivery_failed`，同样携带 `replyTo`，并用 `code` 说明原因：`ACCESSIBILITY_DENIED`（未开启辅助功能权限）、`PASTE_FAILED`（粘贴未完成）或 `UNSUPPORTED_ACTION`。移动端收到后立即提示失败并保留输入；不认识该消息的旧版移动端会忽略它，按 15 秒超时处理。

## 稳定性与资源保护

- WebSocket 设置最大负载、Origin 白名单和每 IP 连接数上限。
- 当目标连接写入缓冲过高时拒绝继续转发，避免慢消费者拖垮进程。
- 信任库的所有变更串行化，通过临时文件、文件 `fsync`、原子重命名和目录 `fsync` 落盘。目录持久性有限重试后仍无法确认时，中继不发送配对终态，而是 fail-stop 并以非零状态重启，再由重启后的权威信任库和端上 `trust_list` 收敛。
- 服务启动时校验数据结构；主文件损坏时从经验证的备份恢复，无可用备份时停止启动。
- 客户端通过连接代次隔离过期回调，在显式断开或进入后台时取消重连与心跳。
- 协议或身份认证出现终止性错误时停止自动重连，避免形成认证失败循环。
- 部署使用 staging 目录、锁定依赖、应用级健康检查和失败回滚。

## 版本兼容性

2.0 是安全性破坏性升级：

- 服务端只接受 `protocolVersion: 2`。
- 1.x 保存的共享密钥没有 v2 版本标记，客户端不会继续使用。
- 升级所有设备后，用户必须重新配对。
- v2 使用独立的中继信任库和端侧配对存储，不读取 1.x 数据。

官方中继在过渡期内新旧并行：1.x 服务留在 8443 端口，v2 服务运行在 8444 端口，2.0 客户端默认连接 `wss://nextypeapi.yuanfengai.cn:8444`。两个服务互不相通，电脑端和手机端必须同为 1.x 或同为 2.0。桌面端升级时会把本地配置中保存的官方 1.x 地址改为 v2 地址，自建中继地址不变。过渡期结束后 1.x 服务下线，步骤见 [2.0 发布手册](2.0-release-runbook.md)。

## 实现索引

| 范围 | 主要实现 |
|------|----------|
| 中继协议 | `relay-server/protocol.js` |
| 信任库 | `relay-server/trust-store.js` |
| macOS / Windows 密码学 | `desktop-shared/src/services/relay_crypto.rs` |
| Android 密码学 | `NextypeAndroid/.../RelaySecurity.kt` |
| iOS 密码学 | `NextypeApp/NextypeApp/RelaySecurity.swift` |
| 中继测试 | `relay-server/test/` |
