# 中继服务器协议 v2

本文档描述 2.0 客户端和中继服务器的对外协议。安全模型和端到端加密细节见 [architecture.md](architecture.md)。

## 连接与注册

生产环境只接受 WSS。官方 v2 中继地址为 `wss://nextypeapi.yuanfengai.cn:8444`；8443 端口在过渡期内仍由 1.x 中继使用，两者互不相通。连接建立后，服务端首先发送 `connected`，客户端必须立即注册：

```json
{
  "type": "register",
  "protocolVersion": 2,
  "deviceId": "32-character-hex-id",
  "deviceName": "My Device",
  "role": "client",
  "platform": "ios",
  "channel": "primary",
  "authToken": "base64url-random-token"
}
```

`role` 只能是 `server` 或 `client`；`platform` 与 `channel` 用于运维识别和会话归一。同一设备的多通道使用同一主身份和凭据。身份被绑定到 WebSocket 会话，后续消息中的 `from` 字段不被信任。

主设备 ID 必须等于以下结果的小写十六进制前 32 位：

```text
SHA-256(UTF-8("nextype-device-v2\0" + authToken))
```

固定向量：`authToken` 为 43 个 `A` 时，设备 ID 为 `822b8f6d9b2a5c90775c01f60eb4fc97`。服务端会同时校验该派生关系和认证令牌哈希，任一不符都拒绝注册。

## 上行消息

| 类型 | 关键字段 | 约束 |
|------|----------|------|
| `register_code` | `code`, `pairingPublicKey` | 仅 `server`；6 位数字；60 秒过期 |
| `verify_code` | `messageId`, `code`, `pairingPublicKey` | 仅 `client`；`messageId` 为每次请求独立的 16–128 位 Base64URL；按设备和 IP 限流 |
| `pairing_commit_server` / `pairing_commit_client` | `messageId`, `pairingSessionId` | 只接受原配对事务绑定的桌面端或移动端主连接；重复或迟到提交被拒绝 |
| `pairing_abort` | `messageId`, `pairingSessionId`, `reasonCode` | 任一端本地预提交失败时取消整个事务 |
| `relay` | `to`, `data` | 双方必须已配对；`data` 必须是 v2 加密信封 |
| `heartbeat` | `idleTime` | 更新会话活跃时间 |
| `sync_trust_list` | 无 | 只返回当前设备的配对关系 |
| `unpair_device` | `targetDeviceId` | 只能撤销自己的配对关系 |
| `set_device_alias` | `targetDeviceId`, `alias` | 备注按当前设备隔离 |
| `check_online_status` | `deviceIds` | 只能查询已配对设备 |
| `discover` | 无 | 只向已配对设备返回可见状态 |

## 下行消息

| 类型 | 说明 |
|------|------|
| `registered` | 设备身份校验完成 |
| `code_registered` / `code_conflict` | 配对码注册结果；成功结果带 `pairingSessionId` |
| `pairing_prepare_client` | 向移动端返回桌面端公钥、设备信息、`messageId`、`pairingSessionId` 和 `expiresAt`，要求本地预提交 |
| `pairing_prepare_server` | 向桌面端返回移动端公钥、`messageId`、`pairingSessionId`、`serverPairingPublicKey` 和 `expiresAt`，要求本地预提交 |
| `pairing_committed` | 双方预提交完成且中继信任库原子落盘后的最终成功；两端只有收到匹配消息后才能对外显示成功 |
| `pairing_aborted` | 配对保存失败、超时、断线或主动取消；带原 `messageId`、`pairingSessionId` 和 `reasonCode` |
| `relay` | 服务端附上经会话校验的 `from`，原样转发加密信封 |
| `relay_accepted` | 中继已写入目标 WebSocket，带原信封 `messageId`；不是业务完成回执 |
| `trust_list` | 当前设备可见的正式配对设备，以及仅与当前身份相关的 `pendingPairings[]` 事务状态 |
| `client_online` / `server_online` | 已配对设备上线 |
| `client_offline` / `server_offline` | 已配对设备离线 |
| `online_status_result` | 已配对设备的在线查询结果 |
| `device_unpaired` | 对端撤销配对 |
| `error` | 结构化错误，可带 `code` 和触发请求或原加密信封的 `messageId` |

同一配对码只允许消费一次，并绑定创建它的桌面端 WebSocket。桌面端重连后旧码立即失效。配对准备、提交、最终成功和失败均绑定本次 `verify_code.messageId` 与 `pairingSessionId`，客户端必须忽略不匹配的迟到消息。中继收到双方提交前不写入信任库；任一端本地落盘失败、断线或超时都会取消事务。`trust_list.pendingPairings` 只返回当前身份参与的 `pending`、`committing` 或 `cancelling` 事务，端上在事务仍存在时不能根据空设备列表猜测失败。双方已配对时返回 `ALREADY_PAIRED` 且不消费有效配对码，用户必须先解除配对。桌面端处理业务消息成功后，通过新的加密 `relay` 信封发送 `{"type":"ack","replyTo":"原信封 messageId"}`；移动端只有收到并解密该 ACK 后，才能把发送操作标记为成功并清空输入内容。

## 错误原则

- 协议版本不符返回 `UPGRADE_REQUIRED`。
- 凭据不符返回 `AUTH_FAILED`并关闭连接。
- 未注册、越权、未配对和无效密文会被拒绝；负载、队列或背压超过安全上限时关闭连接。任何情况都不降级到明文或旧协议。
- 连接错误和单条消息错误分开处理，避免恶意负载使进程崩溃。
- 原子替换信任库后会有限重试目录 `fsync`。重试后仍无法确认持久性时，无论当前回读是否匹配，都不下发配对 final 或 abort；中继进入 fail-stop，关闭会话并以非零状态重启。

## 持久化结构

```json
{
  "devices": {
    "device-id": {
      "name": "My Device",
      "role": "client",
      "platform": "ios",
      "firstSeen": "ISO-8601",
      "lastSeen": "ISO-8601",
      "authTokenHash": "sha256-hex"
    }
  },
  "pairings": [
    {
      "id": "uuid",
      "deviceA": "desktop-id",
      "deviceB": "mobile-id",
      "status": "active",
      "createdAt": "ISO-8601",
      "updatedAt": "ISO-8601",
      "aliases": {}
    }
  ]
}
```

协议 v2 默认使用 `trust_relationships_v2.json` 和 `backups-v2/`。1.x 数据文件不迁移、不覆盖，只用于整体回滚。信任库不保存配对码、私钥、共享密钥或业务内容。

## 健康检查

`GET /healthz` 在存储层已就绪时返回 HTTP 200，并包含 `status: "ok"`、
`protocolVersion: 2`、实际进程的 `nodeVersion` 和 `nodeMajor`。持久性无法确认时立即返回
HTTP 503 和 `status: "fatal"`，直到进程退出并由 PM2 重启。部署脚本同时校验 TLS 证书、协议版本和
`nodeMajor >= 22`，避免 SSH 预检使用的 Node 与 PM2 实际解释器不一致。
