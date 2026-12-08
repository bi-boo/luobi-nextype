// ============================================================
// 中继客户端 - WebSocket 连接管理
// ============================================================

use futures_util::{SinkExt, StreamExt};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_store::StoreExt;
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::time::{interval, timeout};
use tokio_tungstenite::{
    connect_async, tungstenite::protocol::Message, MaybeTlsStream, WebSocketStream,
};

use crate::state::SharedAppState;
use crate::utils::config::{AppConfig, TrustedDevice};

const PROTOCOL_VERSION: u8 = 2;
/// 注册到中继时上报的平台名。本文件由 Mac 和 Windows 两个工程共用。
const PLATFORM: &str = if cfg!(target_os = "windows") {
    "windows"
} else {
    "macos"
};
const MAX_PENDING_PAIRING_SESSIONS: usize = 8;
const PENDING_PAIRING_SESSION_TTL: Duration = Duration::from_secs(5 * 60);
const PAIRING_PRECOMMIT_TIMEOUT: Duration = Duration::from_secs(35);
const LEGACY_V1_CONFIG_BACKUP_KEY: &str = "legacyV1ConfigBackup";
const PAIRING_PRECOMMITS_STORE_KEY: &str = "pairingPrecommitsV2";

/// WebSocket 消息类型
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsMessage {
    // 注册
    Register {
        #[serde(rename = "protocolVersion")]
        protocol_version: u8,
        role: String,
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "deviceName")]
        device_name: String,
        #[serde(rename = "authToken")]
        auth_token: String,
        platform: String,
    },
    // 心跳
    Heartbeat {
        #[serde(rename = "idleTime")]
        idle_time: u64,
    },
    // 转发消息
    Relay {
        to: String,
        data: serde_json::Value,
    },
    // 注册配对码
    RegisterCode {
        code: String,
        #[serde(rename = "pairingPublicKey")]
        pairing_public_key: String,
    },
    PairingCommitServer {
        #[serde(rename = "messageId")]
        message_id: String,
        #[serde(rename = "pairingSessionId")]
        pairing_session_id: String,
    },
    PairingAbort {
        #[serde(rename = "messageId")]
        message_id: String,
        #[serde(rename = "pairingSessionId")]
        pairing_session_id: String,
        #[serde(rename = "reasonCode")]
        reason_code: String,
    },
    // 解除配对
    UnpairDevice {
        #[serde(rename = "targetDeviceId")]
        target_device_id: String,
    },
    // 请求同步信任列表
    SyncTrustList,
}

/// 服务器响应消息
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    Connected,
    Registered {
        #[serde(rename = "deviceId")]
        device_id: String,
    },
    CodeRegistered {
        code: String,
        #[serde(rename = "pairingSessionId")]
        pairing_session_id: String,
    },
    CodeConflict {
        code: String,
    },
    Relay {
        from: String,
        data: serde_json::Value,
    },
    ClientOnline {
        #[serde(rename = "clientId")]
        client_id: String,
        #[serde(rename = "deviceName")]
        device_name: Option<String>,
    },
    ClientOffline {
        #[serde(rename = "clientId")]
        client_id: String,
    },
    ClientHeartbeat {
        #[serde(rename = "clientId")]
        client_id: String,
    },
    HeartbeatAck,
    Error {
        #[serde(default)]
        code: Option<String>,
        #[serde(rename = "messageId", default)]
        message_id: Option<String>,
        message: String,
    },
    TrustList {
        devices: Vec<TrustListDevice>,
        #[serde(rename = "pendingPairings")]
        pending_pairings: Vec<PendingTrustPairing>,
    },
    DeviceUnpaired {
        from: String,
    },
    PairingPrepareServer {
        #[serde(rename = "protocolVersion")]
        protocol_version: u8,
        #[serde(rename = "messageId")]
        message_id: String,
        client: PairedClient,
        #[serde(rename = "pairingSessionId")]
        pairing_session_id: String,
        #[serde(rename = "expiresAt")]
        expires_at: i64,
        #[serde(rename = "serverPairingPublicKey")]
        server_pairing_public_key: String,
    },
    PairingCommitted {
        #[serde(rename = "protocolVersion")]
        protocol_version: u8,
        #[serde(rename = "messageId")]
        message_id: String,
        #[serde(rename = "pairingSessionId")]
        pairing_session_id: String,
        #[serde(rename = "serverPairingPublicKey")]
        server_pairing_public_key: String,
        client: PairedClient,
    },
    PairingAborted {
        #[serde(rename = "protocolVersion")]
        protocol_version: u8,
        #[serde(rename = "messageId")]
        message_id: String,
        #[serde(rename = "pairingSessionId")]
        pairing_session_id: String,
        code: String,
        #[serde(rename = "reasonCode")]
        reason_code: String,
        message: String,
    },
    UnpairSuccess {
        #[serde(rename = "targetDeviceId", default)]
        target_device_id: Option<String>,
    },
    RelayAccepted {
        #[serde(rename = "messageId")]
        message_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrustListDevice {
    pub id: String,
    pub name: String,
    pub role: String,
    #[serde(rename = "pairedAt", default)]
    pub paired_at: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingTrustPairing {
    #[serde(rename = "messageId")]
    pub message_id: String,
    #[serde(rename = "pairingSessionId")]
    pub pairing_session_id: String,
    #[serde(rename = "peerDeviceId")]
    pub peer_device_id: String,
    pub status: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairedClient {
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "deviceName")]
    pub device_name: String,
    #[serde(rename = "pairingPublicKey")]
    pub pairing_public_key: String,
    pub role: String,
}

/// 中继客户端状态
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayClientState {
    Disconnected,
    Connecting,
    Connected,
}

/// 中继客户端命令
#[derive(Debug)]
pub enum RelayCommand {
    Connect {
        url: String,
        clear_terminal_error: bool,
    },
    Disconnect,
    Send(WsMessage),
    CommitPairing {
        message_id: String,
        pairing_session_id: String,
    },
    RegisterPairingCode(String),
    UnpairDevice(String),
}

/// 设备会话信息（如屏幕尺寸等）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceSession {
    #[serde(rename = "screenWidth")]
    pub screen_width: u32,
    #[serde(rename = "screenHeight")]
    pub screen_height: u32,
    #[serde(rename = "lastSeen")]
    pub last_seen: i64,
    #[serde(default)]
    pub platform: Option<String>,
}

#[derive(Debug)]
struct PendingPairingSession {
    code: String,
    private_key: String,
    public_key: String,
    session_id: Option<String>,
    created_at: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum PairingPrecommitStatus {
    Staged,
    CommitAttempted,
    AwaitingTrustList,
    PromotedCleanupPending,
}

#[derive(Debug, Clone)]
struct PairingPrecommit {
    message_id: String,
    pairing_session_id: String,
    server_pairing_public_key: String,
    client: PairedClient,
    expires_at_millis: i64,
    expires_at: Instant,
    status: PairingPrecommitStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistentPairingPrecommit {
    protocol_version: u8,
    message_id: String,
    pairing_session_id: String,
    server_pairing_public_key: String,
    client: PairedClient,
    expires_at: i64,
    status: PairingPrecommitStatus,
}

/// 中继客户端内部状态
pub struct RelayClientInner {
    pub state: RelayClientState,
    pub server_url: Option<String>,
    pub online_clients: HashSet<String>,
    pub client_last_seen: HashMap<String, i64>,
    pub device_sessions: HashMap<String, DeviceSession>,
    pub reconnect_attempts: u32,
    /// WebSocket 已建立不代表已通过身份认证。
    pub registered: bool,
    /// 认证/协议级错误不能靠重连自愈，必须等用户显式重试。
    pub terminal_error: Option<String>,
    /// 临时 P-256 私钥按服务端会话精确关联，绝不回退使用“最新一枚”。
    pending_pairing_sessions: HashMap<String, PendingPairingSession>,
    active_pairing_public_key: Option<String>,
    /// 已本地落盘、但尚未收到 relay 全局提交确认的配对事务。
    pairing_precommits: HashMap<String, PairingPrecommit>,
    pending_trust_sync_scheduled: bool,
    pending_trust_sync_delay_secs: u64,
    pub replay_cache: crate::services::relay_crypto::ReplayCache,
}

impl Default for RelayClientInner {
    fn default() -> Self {
        Self {
            state: RelayClientState::Disconnected,
            server_url: None,
            online_clients: HashSet::new(),
            client_last_seen: HashMap::new(),
            device_sessions: HashMap::new(),
            reconnect_attempts: 0,
            registered: false,
            terminal_error: None,
            pending_pairing_sessions: HashMap::new(),
            active_pairing_public_key: None,
            pairing_precommits: HashMap::new(),
            pending_trust_sync_scheduled: false,
            pending_trust_sync_delay_secs: 2,
            replay_cache: crate::services::relay_crypto::ReplayCache::default(),
        }
    }
}

/// 中继客户端
pub struct RelayClient {
    inner: Arc<RwLock<RelayClientInner>>,
    command_tx: Option<mpsc::Sender<RelayCommand>>,
}

impl RelayClient {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(RwLock::new(RelayClientInner::default())),
            command_tx: None,
        }
    }

    /// 启动中继客户端
    pub fn start(&mut self, app: AppHandle) -> Result<(), String> {
        load_pairing_precommits(&app, &self.inner)?;
        let (tx, rx) = mpsc::channel::<RelayCommand>(32);
        self.command_tx = Some(tx);

        let inner = self.inner.clone();

        // 启动后台任务 - 使用 tauri::async_runtime::spawn 而不是 tokio::spawn
        tauri::async_runtime::spawn(async move {
            relay_client_task(app, inner, rx).await;
        });

        tracing::info!("🌐 中继客户端已启动");
        Ok(())
    }

    /// 连接到服务器
    pub fn connect(&self, server_url: String) -> Result<(), String> {
        if let Some(tx) = &self.command_tx {
            tx.try_send(RelayCommand::Connect {
                url: server_url,
                clear_terminal_error: false,
            })
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// 只有用户显式操作才能解除认证/协议级的自动重连禁止。
    pub fn connect_explicitly(&self, server_url: String) -> Result<(), String> {
        if let Some(tx) = &self.command_tx {
            tx.try_send(RelayCommand::Connect {
                url: server_url,
                clear_terminal_error: true,
            })
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// 断开连接
    pub fn disconnect(&self) -> Result<(), String> {
        if let Some(tx) = &self.command_tx {
            tx.try_send(RelayCommand::Disconnect)
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// 发送消息
    pub fn send(&self, message: WsMessage) -> Result<(), String> {
        if let Some(tx) = &self.command_tx {
            tx.try_send(RelayCommand::Send(message))
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// 注册配对码
    pub fn register_pairing_code(&self, code: String) -> Result<(), String> {
        let tx = self
            .command_tx
            .as_ref()
            .ok_or_else(|| "中继客户端尚未启动".to_string())?;
        tx.try_send(RelayCommand::RegisterPairingCode(code))
            .map_err(|error| error.to_string())
    }

    fn commit_pairing(&self, message_id: String, pairing_session_id: String) -> Result<(), String> {
        let tx = self
            .command_tx
            .as_ref()
            .ok_or_else(|| "中继客户端尚未启动".to_string())?;
        tx.try_send(RelayCommand::CommitPairing {
            message_id,
            pairing_session_id,
        })
        .map_err(|error| error.to_string())
    }

    fn abort_pairing(
        &self,
        message_id: String,
        pairing_session_id: String,
        reason_code: &str,
    ) -> Result<(), String> {
        self.send(WsMessage::PairingAbort {
            message_id,
            pairing_session_id,
            reason_code: reason_code.to_string(),
        })
    }

    /// 解除配对
    pub fn unpair_device(&self, device_id: String) -> Result<(), String> {
        if !self.inner.read().registered {
            return Err("当前未连接到中继服务器，无法解除配对".to_string());
        }
        let tx = self
            .command_tx
            .as_ref()
            .ok_or_else(|| "中继客户端尚未启动".to_string())?;
        tx.try_send(RelayCommand::UnpairDevice(device_id))
            .map_err(|error| error.to_string())
    }

    /// 获取在线客户端列表
    pub fn get_online_clients(&self) -> Vec<String> {
        self.inner.read().online_clients.iter().cloned().collect()
    }

    /// 检查是否已连接
    pub fn is_connected(&self) -> bool {
        let inner = self.inner.read();
        inner.state == RelayClientState::Connected && inner.registered
    }

    /// 获取设备会话信息
    pub fn get_device_session(&self, device_id: &str) -> Option<DeviceSession> {
        self.inner.read().device_sessions.get(device_id).cloned()
    }

    pub fn get_device_platform(&self, device_id: &str) -> Option<String> {
        self.inner
            .read()
            .device_sessions
            .get(device_id)
            .and_then(|s| s.platform.clone())
    }

    /// 重置重连计数器（网络变化时调用，与 Electron 的 resetReconnectAttempts 对齐）
    pub fn reset_reconnect_attempts(&self) {
        self.inner.write().reconnect_attempts = 0;
    }
}

/// 中继客户端后台任务
async fn relay_client_task(
    app: AppHandle,
    inner: Arc<RwLock<RelayClientInner>>,
    mut command_rx: mpsc::Receiver<RelayCommand>,
) {
    let mut ws_stream: Option<WebSocketStream<MaybeTlsStream<TcpStream>>> = None;
    let mut heartbeat_interval = interval(Duration::from_secs(10));
    let mut timeout_check_interval = interval(Duration::from_secs(60)); // 每60秒检查一次超时
    let mut pairing_timeout_interval = interval(Duration::from_secs(1));
    // 最近一次收到服务端任何消息的时刻，用来发现「看似连着、实际已死」的连接
    let mut last_inbound = Instant::now();
    // 上一次心跳时的系统时间，用来发现电脑休眠过
    let mut last_heartbeat_wall = SystemTime::now();
    // 下一次重连的时刻。用时刻而不是原地 sleep，等待期间仍能处理命令
    let mut next_reconnect_at: Option<Instant> = None;

    loop {
        tokio::select! {
            // 处理命令
            Some(cmd) = command_rx.recv() => {
                match cmd {
                    RelayCommand::Connect {
                        url,
                        clear_terminal_error,
                    } => {
                        if inner.read().terminal_error.is_some() && !clear_terminal_error {
                            tracing::warn!("⛔ 认证/协议错误已禁止自动重连，等待用户显式重试");
                            continue;
                        }
                        if clear_terminal_error {
                            inner.write().terminal_error = None;
                        }
                        if let Some(mut existing_stream) = ws_stream.take() {
                            let _ = existing_stream.close(None).await;
                            on_relay_disconnected(&app, &inner);
                        }
                        inner.write().server_url = Some(url.clone());
                        inner.write().state = RelayClientState::Connecting;
                        inner.write().registered = false;

                        match connect_to_server(&url).await {
                            Ok(stream) => {
                                ws_stream = Some(stream);
                                last_inbound = Instant::now();
                                next_reconnect_at = None;
                                inner.write().state = RelayClientState::Connected;
                                inner.write().reconnect_attempts = 0;
                                tracing::info!("✅ 中继服务器连接成功");

                                // 只发送身份注册；其他命令必须等 registered 回执。
                                let register_msg = match build_register_message(&app, PLATFORM) {
                                    Ok(message) => message,
                                    Err(error) => {
                                        tracing::error!("❌ 无法准备设备身份: {}", error);
                                        inner.write().state = RelayClientState::Disconnected;
                                        continue;
                                    }
                                };
                                if let Some(stream) = &mut ws_stream {
                                    if let Err(error) = send_message(stream, &register_msg).await {
                                        tracing::error!("❌ 发送注册请求失败: {}", error);
                                        inner.write().state = RelayClientState::Disconnected;
                                    } else {
                                        tracing::info!("📝 已发送注册请求，等待认证回执");
                                    }
                                }
                            }
                            Err(e) => {
                                tracing::error!("❌ 连接中继服务器失败: {}", e);
                                inner.write().state = RelayClientState::Disconnected;
                            }
                        }
                    }
                    RelayCommand::Disconnect => {
                        if let Some(mut stream) = ws_stream.take() {
                            let _ = stream.close(None).await;
                        }
                        inner.write().state = RelayClientState::Disconnected;
                        inner.write().registered = false;
                        inner.write().server_url = None;
                        inner.write().reconnect_attempts = 0;
                        on_relay_disconnected(&app, &inner);
                        tracing::info!("👋 已断开中继服务器连接");
                    }
                    RelayCommand::Send(msg) => {
                        if !inner.read().registered {
                            tracing::warn!("⚠️ 设备尚未完成身份注册，拒绝发送业务消息");
                            continue;
                        }
                        if let Some(stream) = &mut ws_stream {
                            let secured = secure_outgoing_message(&app, msg);
                            if let Err(e) = secured.as_ref().map_err(|e| e.as_str()) {
                                tracing::error!("❌ 拒绝发送不安全消息: {}", e);
                                continue;
                            }
                            if let Err(e) = send_message(stream, &secured.expect("checked above")).await {
                                tracing::error!("❌ 发送消息失败: {}", e);
                            }
                        }
                    }
                    RelayCommand::CommitPairing {
                        message_id,
                        pairing_session_id,
                    } => {
                        let can_commit = {
                            let guard = inner.read();
                            guard.registered
                                && guard
                                    .pairing_precommits
                                    .get(&pairing_session_id)
                                    .is_some_and(|precommit| {
                                        precommit.message_id == message_id
                                            && precommit.status == PairingPrecommitStatus::Staged
                                            && precommit.expires_at > Instant::now()
                                    })
                        };
                        if !can_commit || ws_stream.is_none() {
                            if let Err(error) = clear_pairing_precommit(
                                &app,
                                &inner,
                                &pairing_session_id,
                                true,
                            )
                            {
                                tracing::error!("清理未尝试提交的配对事务失败: {}", error);
                            }
                            send_pairing_abort(
                                &app,
                                &message_id,
                                &pairing_session_id,
                                "COMMIT_NOT_ATTEMPTED",
                            );
                            emit_pairing_failure(&app, "配对提交时连接已失效，请重试");
                            continue;
                        }

                        match mark_pairing_commit_attempted(
                            &app,
                            &inner,
                            &pairing_session_id,
                            &message_id,
                        ) {
                            Ok(true) => {}
                            Ok(false) => {
                                tracing::warn!("配对事务状态已变化，未发送 commit");
                                continue;
                            }
                            Err(error) => {
                                tracing::error!("持久化 commit-attempted 状态失败: {}", error);
                                if let Err(cleanup_error) = clear_pairing_precommit(
                                    &app,
                                    &inner,
                                    &pairing_session_id,
                                    true,
                                ) {
                                    tracing::error!("清理未尝试提交的配对事务失败: {}", cleanup_error);
                                }
                                send_pairing_abort(
                                    &app,
                                    &message_id,
                                    &pairing_session_id,
                                    "COMMIT_STATE_PERSIST_FAILED",
                                );
                                emit_pairing_failure(&app, "无法保存配对提交状态，请重试");
                                continue;
                            }
                        }

                        let message = WsMessage::PairingCommitServer {
                            message_id: message_id.clone(),
                            pairing_session_id: pairing_session_id.clone(),
                        };
                        let stream = ws_stream.as_mut().expect("checked above");
                        if let Err(error) = send_message(stream, &message).await {
                            tracing::error!("发送桌面端配对提交失败: {}", error);
                            if let Some(precommit) = inner
                                .write()
                                .pairing_precommits
                                .get_mut(&pairing_session_id)
                            {
                                precommit.status = PairingPrecommitStatus::AwaitingTrustList;
                            }
                            if let Err(persist_error) =
                                persist_pairing_precommits(&app, &inner)
                            {
                                tracing::error!("持久化 commit 发送结果不确定状态失败: {}", persist_error);
                            }
                            schedule_pending_trust_sync(&app, &inner);
                            emit_pairing_failure(&app, "配对提交结果待确认，将自动与中继对账");
                        }
                    }
                    RelayCommand::RegisterPairingCode(code) => {
                        let (private_key, pairing_public_key) =
                            crate::services::relay_crypto::generate_pairing_keypair();
                        remember_pending_pairing(
                            &inner,
                            code.clone(),
                            private_key,
                            pairing_public_key.clone(),
                        );
                        if inner.read().registered {
                            let Some(stream) = &mut ws_stream else {
                                continue;
                            };
                            let msg = WsMessage::RegisterCode {
                                code: code.clone(),
                                pairing_public_key,
                            };
                            if let Err(e) = send_message(stream, &msg).await {
                                tracing::error!("❌ 注册配对码失败: {}", e);
                            } else {
                                tracing::info!("🔢 已向中继服务器注册配对码");
                            }
                        } else {
                            tracing::info!("🔢 配对码已在本机安全等待，将在身份注册成功后发送");
                        }
                    }
                    RelayCommand::UnpairDevice(device_id) => {
                        if !inner.read().registered {
                            tracing::warn!("⚠️ 设备尚未完成身份注册，拒绝发送解除配对请求");
                            continue;
                        }
                        if let Some(stream) = &mut ws_stream {
                            let msg = WsMessage::UnpairDevice {
                                target_device_id: device_id.clone(),
                            };
                            if let Err(e) = send_message(stream, &msg).await {
                                tracing::error!("❌ 发送解除配对请求失败: {}", e);
                            } else {
                                tracing::info!("💔 发送解除配对请求: {}", device_id);
                            }
                        }
                    }
                }
            }

            // 处理接收消息
            connection_closed = async {
                if let Some(stream) = &mut ws_stream {
                    match stream.next().await {
                        Some(msg) => match msg {
                            Ok(Message::Text(text)) => {
                                handle_server_message(&app, &inner, &text).await;
                                false
                            }
                            Ok(Message::Close(_)) => {
                                tracing::warn!("⚠️ 中继服务器连接关闭");
                                true
                            }
                            Err(e) => {
                                tracing::error!("❌ WebSocket 错误: {}", e);
                                true
                            }
                            _ => false,
                        },
                        None => {
                            tracing::warn!("⚠️ 中继服务器消息流已结束");
                            true
                        }
                    }
                } else {
                    // 没有连接时等待
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    false
                }
            } => {
                if !connection_closed && ws_stream.is_some() {
                    last_inbound = Instant::now();
                }
                if connection_closed {
                    ws_stream = None;
                    inner.write().state = RelayClientState::Disconnected;
                    inner.write().registered = false;
                    on_relay_disconnected(&app, &inner);
                }
            }

            // 心跳（P2-9: 获取实际系统闲置时间）
            _ = heartbeat_interval.tick() => {
                let wall_now = SystemTime::now();
                let wall_gap = wall_now
                    .duration_since(last_heartbeat_wall)
                    .unwrap_or_default();
                last_heartbeat_wall = wall_now;

                if ws_stream.is_some() {
                    // 休眠唤醒或服务端长时间无回应时，连接多半已死但系统还没报错，主动重建
                    let mut dead_reason = if system_was_asleep(wall_gap) {
                        Some("电脑休眠后唤醒")
                    } else if server_went_silent(last_inbound.elapsed()) {
                        Some("服务端长时间无回应")
                    } else {
                        None
                    };
                    if dead_reason.is_none()
                        && inner.read().state == RelayClientState::Connected
                        && inner.read().registered
                    {
                        if let Some(stream) = &mut ws_stream {
                            let idle_time = get_system_idle_time();
                            let msg = WsMessage::Heartbeat { idle_time };
                            if send_message(stream, &msg).await.is_err() {
                                dead_reason = Some("心跳发送失败");
                            }
                        }
                    }
                    if let Some(reason) = dead_reason {
                        tracing::warn!("⚠️ {}，重建中继连接", reason);
                        if let Some(mut stream) = ws_stream.take() {
                            let _ = timeout(Duration::from_secs(1), stream.close(None)).await;
                        }
                        {
                            let mut guard = inner.write();
                            guard.state = RelayClientState::Disconnected;
                            guard.registered = false;
                            guard.reconnect_attempts = 0;
                        }
                        next_reconnect_at = None;
                        on_relay_disconnected(&app, &inner);
                    }
                }
            }

            // 客户端超时检查（与 Electron 的 startClientTimeoutChecker 对齐）
            // 每60秒扫描一次，120秒无活动标记为离线
            _ = timeout_check_interval.tick() => {
                if inner.read().state == RelayClientState::Connected {
                    let now = chrono::Utc::now().timestamp();
                    let timeout_threshold = 120; // 120秒超时

                    let was_empty = inner.read().online_clients.is_empty();
                    let timed_out_clients: Vec<String> = {
                        let guard = inner.read();
                        guard.client_last_seen.iter()
                            .filter(|(_, last_seen)| now - **last_seen > timeout_threshold)
                            .map(|(id, _)| id.clone())
                            .collect()
                    };

                    for client_id in timed_out_clients {
                        tracing::info!("⏰ 客户端 {} 超时离线 (120秒无活动)", client_id);
                        inner.write().online_clients.remove(&client_id);
                        inner.write().client_last_seen.remove(&client_id);
                        inner.write().device_sessions.remove(&client_id);

                        let state = app.state::<crate::state::SharedAppState>();
                        state.remove_online_device(&client_id);
                        let _ = app.emit("relay:client_offline", &client_id);

                        if let Err(e) = crate::services::tray::update_tray_menu(&app) {
                            tracing::error!("更新托盘菜单失败: {}", e);
                        }
                    }
                    // 如果没有设备在线了，切换为未连接图标
                    if inner.read().online_clients.is_empty() {
                        let _ = crate::services::tray::update_tray_icon(
                            &app,
                            crate::services::tray::TrayIconType::Disconnected,
                        );
                    }
                    sync_hotkeys_with_online_status(&app, was_empty, inner.read().online_clients.is_empty());
                }
            }

            _ = pairing_timeout_interval.tick() => {
                let actions = advance_expired_pairing_precommits(&inner, Instant::now());
                for pairing_session_id in actions.rollback_sessions {
                    match clear_pairing_precommit(&app, &inner, &pairing_session_id, true) {
                        Ok(Some(precommit)) => {
                            if inner.read().registered {
                                if let Some(stream) = &mut ws_stream {
                                    let abort = WsMessage::PairingAbort {
                                        message_id: precommit.message_id,
                                        pairing_session_id: precommit.pairing_session_id,
                                        reason_code: "LOCAL_TIMEOUT".to_string(),
                                    };
                                    if let Err(error) = send_message(stream, &abort).await {
                                        tracing::warn!("发送配对超时取消失败: {}", error);
                                    }
                                }
                            }
                            emit_pairing_failure(&app, "配对在 commit 前超时，待定状态已清理");
                        }
                        Ok(None) => {}
                        Err(error) => tracing::error!("清理超时配对事务失败: {}", error),
                    }
                }
                if actions.request_trust_sync {
                    if let Err(error) = persist_pairing_precommits(&app, &inner) {
                        tracing::error!("持久化配对超时对账状态失败: {}", error);
                    }
                }
                if actions.request_trust_sync && inner.read().registered {
                    if let Some(stream) = &mut ws_stream {
                        if let Err(error) = send_message(stream, &WsMessage::SyncTrustList).await {
                            tracing::warn!("配对 final 等待超时后请求信任列表失败: {}", error);
                        } else {
                            tracing::info!("配对 final 等待超时，已请求服务端信任列表对账");
                        }
                    }
                }
                if actions.request_trust_sync {
                    schedule_pending_trust_sync(&app, &inner);
                }
            }
        }

        // 检查是否需要重连：不设次数上限，间隔逐步拉长到 15 秒
        if !should_auto_reconnect(&inner.read()) {
            next_reconnect_at = None;
            continue;
        }
        let Some(url) = inner.read().server_url.clone() else {
            continue;
        };
        let now = Instant::now();
        match next_reconnect_at {
            None => {
                let delay = reconnect_delay(inner.read().reconnect_attempts);
                tracing::info!("🔄 {}秒后尝试重连", delay.as_secs());
                next_reconnect_at = Some(now + delay);
                continue;
            }
            Some(at) if now < at => continue,
            Some(_) => next_reconnect_at = None,
        }

        {
            let mut guard = inner.write();
            guard.reconnect_attempts = guard.reconnect_attempts.saturating_add(1);
            guard.state = RelayClientState::Connecting;
            guard.registered = false;
        }
        match connect_to_server(&url).await {
            Ok(stream) => {
                ws_stream = Some(stream);
                last_inbound = Instant::now();
                inner.write().state = RelayClientState::Connected;
                inner.write().reconnect_attempts = 0;
                tracing::info!("✅ 重连成功");

                // 重连后仍只先发送身份注册。
                let register_msg = match build_register_message(&app, PLATFORM) {
                    Ok(message) => message,
                    Err(error) => {
                        tracing::error!("❌ 无法准备设备身份: {}", error);
                        inner.write().state = RelayClientState::Disconnected;
                        continue;
                    }
                };
                if let Some(stream) = &mut ws_stream {
                    if let Err(error) = send_message(stream, &register_msg).await {
                        tracing::error!("❌ 重连后发送注册请求失败: {}", error);
                        inner.write().state = RelayClientState::Disconnected;
                    }
                }
            }
            Err(e) => {
                tracing::error!("❌ 重连失败: {}", e);
                inner.write().state = RelayClientState::Disconnected;
            }
        }
    }
}

/// 获取系统闲置时间（秒）- Windows 实现
#[cfg(target_os = "windows")]
fn get_system_idle_time() -> u64 {
    use windows::Win32::System::SystemInformation::GetTickCount64;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    unsafe {
        let mut last_input = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if GetLastInputInfo(&mut last_input).as_bool() {
            // GetTickCount64 不溢出；dwTime 是 u32，转 u32 再 wrapping_sub 处理 49 天回绕
            let tick_count = GetTickCount64() as u32;
            let idle_ms = tick_count.wrapping_sub(last_input.dwTime);
            return (idle_ms / 1000) as u64;
        }
    }
    0
}

/// 获取系统闲置时间（秒）- macOS 实现
/// 通过 IOKit FFI 直接读取 HIDIdleTime，避免每 10 秒 fork+exec ioreg 子进程
#[cfg(target_os = "macos")]
fn get_system_idle_time() -> u64 {
    use core_foundation::base::TCFType;
    use core_foundation::string::CFString;
    use std::ffi::c_void;

    type IOObject = u32;

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOServiceMatching(name: *const i8) -> *mut c_void;
        fn IOServiceGetMatchingService(main_port: u32, matching: *mut c_void) -> IOObject;
        fn IORegistryEntryCreateCFProperty(
            entry: IOObject,
            key: *const c_void,
            allocator: *const c_void,
            options: u32,
        ) -> *const c_void;
        fn IOObjectRelease(object: IOObject) -> i32;
    }

    extern "C" {
        fn CFNumberGetValue(number: *const c_void, the_type: i32, value_ptr: *mut c_void) -> bool;
        fn CFRelease(cf: *const c_void);
    }

    const K_CF_NUMBER_SINT64_TYPE: i32 = 4;

    unsafe {
        let matching = IOServiceMatching(c"IOHIDSystem".as_ptr());
        if matching.is_null() {
            return 0;
        }

        // IOServiceGetMatchingService consumes the matching dictionary
        let service = IOServiceGetMatchingService(0, matching);
        if service == 0 {
            return 0;
        }

        let key = CFString::new("HIDIdleTime");
        let property = IORegistryEntryCreateCFProperty(
            service,
            key.as_concrete_TypeRef() as *const c_void,
            std::ptr::null(),
            0,
        );
        IOObjectRelease(service);

        if property.is_null() {
            return 0;
        }

        let mut nanos: i64 = 0;
        let ok = CFNumberGetValue(
            property,
            K_CF_NUMBER_SINT64_TYPE,
            &mut nanos as *mut i64 as *mut c_void,
        );
        CFRelease(property);

        if ok && nanos > 0 {
            (nanos as u64) / 1_000_000_000
        } else {
            0
        }
    }
}

/// 连接到服务器
async fn connect_to_server(
    url: &str,
) -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>, Box<dyn std::error::Error + Send + Sync>> {
    validate_relay_url(url, cfg!(debug_assertions))
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    let connect_timeout = Duration::from_secs(10);
    let (ws_stream, _) = timeout(connect_timeout, connect_async(url)).await??;
    Ok(ws_stream)
}

fn validate_relay_url(url: &str, allow_local_debug_ws: bool) -> Result<(), String> {
    if url.starts_with("wss://") {
        return Ok(());
    }
    if allow_local_debug_ws
        && (url.starts_with("ws://localhost:")
            || url.starts_with("ws://127.0.0.1:")
            || url.starts_with("ws://[::1]:"))
    {
        return Ok(());
    }
    Err("正式环境仅允许使用 wss:// 安全中继地址".to_string())
}

fn get_or_create_auth_token(app: &AppHandle) -> Result<String, String> {
    if let Some(token) = crate::services::credential_store::get_auth_token()? {
        if is_valid_auth_token(&token) {
            return Ok(token);
        }
    }

    // 一次性迁移旧版 credentials.json，成功写入系统凭据库后立即删除明文副本。
    let store = app
        .store("credentials.json")
        .map_err(|error| error.to_string())?;
    if let Some(token) = store
        .get("relayAuthToken")
        .and_then(|value| value.as_str().map(str::to_owned))
    {
        if is_valid_auth_token(&token) {
            crate::services::credential_store::set_auth_token(&token)?;
            store.delete("relayAuthToken");
            store.save().map_err(|error| error.to_string())?;
            return Ok(token);
        }
    }

    let token = crate::services::relay_crypto::generate_auth_token();
    crate::services::credential_store::set_auth_token(&token)?;
    store.delete("relayAuthToken");
    store.save().map_err(|error| error.to_string())?;
    Ok(token)
}

fn is_valid_auth_token(token: &str) -> bool {
    (43..=128).contains(&token.len())
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn is_terminal_server_error(code: Option<&str>) -> bool {
    matches!(
        code,
        Some("AUTH_FAILED" | "UPGRADE_REQUIRED" | "INVALID_REGISTRATION")
    )
}

fn should_auto_reconnect(inner: &RelayClientInner) -> bool {
    inner.state == RelayClientState::Disconnected
        && inner.server_url.is_some()
        && inner.terminal_error.is_none()
}

/// 第 N 次重连前等待多久：1、2、4、8 秒，之后固定 15 秒。
/// 不设次数上限：中继重启或断网再久，恢复后电脑端都能自己连回来。
fn reconnect_delay(attempts: u32) -> Duration {
    Duration::from_secs(match attempts {
        0 => 1,
        1 => 2,
        2 => 4,
        3 => 8,
        _ => 15,
    })
}

/// 心跳每 10 秒一次且服务端每次都回应，超过 35 秒没收到任何消息即视为连接已死。
fn server_went_silent(since_last_inbound: Duration) -> bool {
    since_last_inbound > Duration::from_secs(35)
}

/// 两次心跳之间系统时间走了 30 秒以上，说明电脑休眠过（心跳间隔只有 10 秒）。
/// 休眠期间连接通常已被对端或路由器丢弃，但本机要很久才会报错。
fn system_was_asleep(wall_gap_between_heartbeats: Duration) -> bool {
    wall_gap_between_heartbeats > Duration::from_secs(30)
}

/// 在任何中继注册之前固化 v2 身份。身份发生变化时，旧配置与密钥仅作
/// 1.x 手工回滚备份，v2 强制重新配对。
pub fn prepare_v2_identity(app: &AppHandle) -> Result<String, String> {
    let auth_token = get_or_create_auth_token(app)?;
    let derived_device_id = crate::services::relay_crypto::derive_device_id(&auth_token);
    let state = app.state::<SharedAppState>();
    let current = state.get_config();
    if current.device_id == derived_device_id {
        return Ok(auth_token);
    }

    let store = app
        .store("config.json")
        .map_err(|error| error.to_string())?;
    if store.get(LEGACY_V1_CONFIG_BACKUP_KEY).is_none() {
        let snapshot = store
            .get("config")
            .unwrap_or(serde_json::to_value(&current).map_err(|error| error.to_string())?);
        store.set(LEGACY_V1_CONFIG_BACKUP_KEY, snapshot);
        store.save().map_err(|error| error.to_string())?;
    }

    for device in &current.trusted_devices {
        if let Some(key) = device.encryption_key.as_deref() {
            crate::services::credential_store::backup_legacy_peer_key(&device.id, key)?;
        }
        if let Some(key) = crate::services::credential_store::get_peer_key(&device.id)? {
            crate::services::credential_store::backup_legacy_peer_key(&device.id, &key)?;
            crate::services::credential_store::delete_peer_key(&device.id)?;
        }
    }

    let mut v2_config = current;
    v2_config.device_id = derived_device_id;
    v2_config.trusted_devices.clear();
    let value = serde_json::to_value(&v2_config).map_err(|error| error.to_string())?;
    store.set("config", value);
    store.save().map_err(|error| error.to_string())?;
    state.update_config(|config| *config = v2_config);
    tracing::info!("🔐 已将本机身份绑定到系统认证令牌，旧配对已转入回滚备份");
    Ok(auth_token)
}

fn build_register_message(app: &AppHandle, platform: &str) -> Result<WsMessage, String> {
    let auth_token = prepare_v2_identity(app)?;
    let config = app.state::<SharedAppState>().get_config();
    Ok(WsMessage::Register {
        protocol_version: PROTOCOL_VERSION,
        role: "server".to_string(),
        device_id: config.device_id,
        device_name: config.device_name,
        auth_token,
        platform: platform.to_string(),
    })
}

fn load_peer_key(device: &TrustedDevice) -> Result<String, String> {
    if let Some(key) = crate::services::credential_store::get_peer_key(&device.id)? {
        return Ok(key);
    }
    Err("目标设备需要使用新版客户端重新配对".to_string())
}

fn remember_pending_pairing(
    inner: &Arc<RwLock<RelayClientInner>>,
    code: String,
    private_key: String,
    public_key: String,
) {
    let mut guard = inner.write();
    guard
        .pending_pairing_sessions
        .retain(|_, session| session.created_at.elapsed() < PENDING_PAIRING_SESSION_TTL);
    while guard.pending_pairing_sessions.len() >= MAX_PENDING_PAIRING_SESSIONS {
        let Some(oldest_key) = guard
            .pending_pairing_sessions
            .iter()
            .min_by_key(|(_, session)| session.created_at)
            .map(|(key, _)| key.clone())
        else {
            break;
        };
        guard.pending_pairing_sessions.remove(&oldest_key);
    }
    guard.active_pairing_public_key = Some(public_key.clone());
    guard.pending_pairing_sessions.insert(
        public_key.clone(),
        PendingPairingSession {
            code,
            private_key,
            public_key,
            session_id: None,
            created_at: Instant::now(),
        },
    );
}

fn active_pairing_message(inner: &RelayClientInner) -> Option<WsMessage> {
    let public_key = inner.active_pairing_public_key.as_ref()?;
    let session = inner.pending_pairing_sessions.get(public_key)?;
    Some(WsMessage::RegisterCode {
        code: session.code.clone(),
        pairing_public_key: session.public_key.clone(),
    })
}

fn bind_pairing_session(
    inner: &Arc<RwLock<RelayClientInner>>,
    code: &str,
    pairing_session_id: &str,
) -> bool {
    if !is_valid_pairing_session_id(pairing_session_id) {
        return false;
    }
    let mut guard = inner.write();
    let matches: Vec<String> = guard
        .pending_pairing_sessions
        .iter()
        .filter(|(_, session)| session.code == code)
        .map(|(key, _)| key.clone())
        .collect();
    let matching_key = (matches.len() == 1).then(|| matches[0].clone());
    let Some(matching_key) = matching_key else {
        return false;
    };
    if let Some(session) = guard.pending_pairing_sessions.get_mut(&matching_key) {
        session.session_id = Some(pairing_session_id.to_string());
        true
    } else {
        false
    }
}

fn take_matching_pairing_session(
    inner: &Arc<RwLock<RelayClientInner>>,
    pairing_session_id: &str,
    server_public_key: &str,
) -> Result<PendingPairingSession, String> {
    if !is_valid_pairing_session_id(pairing_session_id) || server_public_key.is_empty() {
        return Err("配对完成消息缺少会话标识或本机公钥".to_string());
    }
    let mut guard = inner.write();
    let matching_key = guard
        .pending_pairing_sessions
        .iter()
        .find(|(key, session)| {
            session.session_id.as_deref() == Some(pairing_session_id)
                && key.as_str() == server_public_key
        })
        .map(|(key, _)| key.clone())
        .ok_or_else(|| "配对会话与本机临时密钥不匹配".to_string())?;
    let session = guard
        .pending_pairing_sessions
        .remove(&matching_key)
        .ok_or_else(|| "配对会话已失效".to_string())?;
    if guard.active_pairing_public_key.as_deref() == Some(matching_key.as_str()) {
        guard.active_pairing_public_key = None;
    }
    Ok(session)
}

fn remove_pending_pairing_session_by_id(
    inner: &Arc<RwLock<RelayClientInner>>,
    pairing_session_id: &str,
) -> bool {
    let mut guard = inner.write();
    let matching_key = guard
        .pending_pairing_sessions
        .iter()
        .find(|(_, session)| session.session_id.as_deref() == Some(pairing_session_id))
        .map(|(key, _)| key.clone());
    let Some(matching_key) = matching_key else {
        return false;
    };
    guard.pending_pairing_sessions.remove(&matching_key);
    if guard.active_pairing_public_key.as_deref() == Some(matching_key.as_str()) {
        guard.active_pairing_public_key = None;
    }
    true
}

fn is_valid_message_id(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn is_valid_pairing_session_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn is_valid_base_device_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn is_valid_pairing_client(client: &PairedClient) -> bool {
    let name = client.device_name.trim();
    is_valid_base_device_id(&client.device_id)
        && client.role == "client"
        && !name.is_empty()
        && name != "Unknown Device"
        && name.chars().count() <= 64
        && !name.chars().any(char::is_control)
        && !client.pairing_public_key.is_empty()
        && client.pairing_public_key.len() <= 128
}

fn pairing_precommit_deadline(expires_at: i64) -> Result<Instant, String> {
    let remaining_ms = expires_at.saturating_sub(chrono::Utc::now().timestamp_millis());
    if remaining_ms <= 0 || remaining_ms > PENDING_PAIRING_SESSION_TTL.as_millis() as i64 {
        return Err("配对预提交已过期或过期时间异常".to_string());
    }
    let server_remaining_with_grace =
        Duration::from_millis(remaining_ms as u64).saturating_add(Duration::from_secs(5));
    Ok(Instant::now() + server_remaining_with_grace.max(PAIRING_PRECOMMIT_TIMEOUT))
}

fn insert_pairing_precommit(
    inner: &Arc<RwLock<RelayClientInner>>,
    precommit: PairingPrecommit,
) -> Result<(), Box<PairingPrecommit>> {
    let mut guard = inner.write();
    if !guard.pairing_precommits.is_empty() {
        return Err(Box::new(precommit));
    }
    guard
        .pairing_precommits
        .insert(precommit.pairing_session_id.clone(), precommit);
    Ok(())
}

fn persistent_pairing_precommit(precommit: &PairingPrecommit) -> PersistentPairingPrecommit {
    PersistentPairingPrecommit {
        protocol_version: PROTOCOL_VERSION,
        message_id: precommit.message_id.clone(),
        pairing_session_id: precommit.pairing_session_id.clone(),
        server_pairing_public_key: precommit.server_pairing_public_key.clone(),
        client: precommit.client.clone(),
        expires_at: precommit.expires_at_millis,
        status: precommit.status,
    }
}

fn decode_persistent_pairing_precommits(
    value: Option<serde_json::Value>,
) -> Result<HashMap<String, PairingPrecommit>, String> {
    let Some(value) = value else {
        return Ok(HashMap::new());
    };
    let persisted: Vec<PersistentPairingPrecommit> =
        serde_json::from_value(value).map_err(|error| error.to_string())?;
    if persisted.len() > 1 {
        return Err("待定配对事务数量超出安全上限".to_string());
    }
    let mut restored = HashMap::new();
    for pending in persisted {
        if pending.protocol_version != PROTOCOL_VERSION
            || !is_valid_message_id(&pending.message_id)
            || !is_valid_pairing_session_id(&pending.pairing_session_id)
            || !is_valid_pairing_client(&pending.client)
            || pending.server_pairing_public_key.is_empty()
            || pending.server_pairing_public_key.len() > 128
            || pending.expires_at <= 0
        {
            return Err("待定配对事务元数据无效".to_string());
        }
        let session_id = pending.pairing_session_id.clone();
        let expires_at = if pending.expires_at <= chrono::Utc::now().timestamp_millis() {
            Instant::now()
        } else {
            pairing_precommit_deadline(pending.expires_at)?
        };
        let precommit = PairingPrecommit {
            message_id: pending.message_id,
            pairing_session_id: pending.pairing_session_id,
            server_pairing_public_key: pending.server_pairing_public_key,
            client: pending.client,
            expires_at_millis: pending.expires_at,
            expires_at,
            status: pending.status,
        };
        if restored.insert(session_id, precommit).is_some() {
            return Err("待定配对事务会话标识重复".to_string());
        }
    }
    Ok(restored)
}

fn normalize_restored_pairing_precommits(
    config: &AppConfig,
    formal_key_device_ids: &HashSet<String>,
    restored: &mut HashMap<String, PairingPrecommit>,
) -> bool {
    let mut changed = false;
    for precommit in restored.values_mut() {
        let formal_config_exists = config.trusted_devices.iter().any(|device| {
            device.id == precommit.client.device_id
                && device.key_protocol_version == PROTOCOL_VERSION
        });
        let formal_commit_exists =
            formal_config_exists && formal_key_device_ids.contains(&precommit.client.device_id);
        let normalized_status = if formal_commit_exists {
            PairingPrecommitStatus::PromotedCleanupPending
        } else if precommit.status == PairingPrecommitStatus::PromotedCleanupPending {
            PairingPrecommitStatus::AwaitingTrustList
        } else {
            precommit.status
        };
        if precommit.status != normalized_status {
            precommit.status = normalized_status;
            changed = true;
        }
    }
    changed
}

fn remove_restored_staged_pairing_precommits(
    restored: &mut HashMap<String, PairingPrecommit>,
) -> Vec<String> {
    let staged_sessions: Vec<String> = restored
        .iter()
        .filter(|(_, precommit)| precommit.status == PairingPrecommitStatus::Staged)
        .map(|(session_id, _)| session_id.clone())
        .collect();
    for session_id in &staged_sessions {
        restored.remove(session_id);
    }
    staged_sessions
}

fn persist_pairing_precommits(
    app: &AppHandle,
    inner: &Arc<RwLock<RelayClientInner>>,
) -> Result<(), String> {
    let mut pending: Vec<PersistentPairingPrecommit> = inner
        .read()
        .pairing_precommits
        .values()
        .map(persistent_pairing_precommit)
        .collect();
    pending.sort_by(|left, right| left.pairing_session_id.cmp(&right.pairing_session_id));
    let value = serde_json::to_value(pending).map_err(|error| error.to_string())?;
    let store = app
        .store("config.json")
        .map_err(|error| error.to_string())?;
    let previous = store.get(PAIRING_PRECOMMITS_STORE_KEY);
    store.set(PAIRING_PRECOMMITS_STORE_KEY, value);
    if let Err(error) = store.save() {
        if let Some(previous) = previous {
            store.set(PAIRING_PRECOMMITS_STORE_KEY, previous);
        } else {
            store.delete(PAIRING_PRECOMMITS_STORE_KEY);
        }
        if let Err(rollback_error) = store.save() {
            tracing::error!("回滚待定配对元数据失败: {}", rollback_error);
        }
        return Err(error.to_string());
    }
    Ok(())
}

fn load_pairing_precommits(
    app: &AppHandle,
    inner: &Arc<RwLock<RelayClientInner>>,
) -> Result<(), String> {
    let store = app
        .store("config.json")
        .map_err(|error| error.to_string())?;
    let mut restored =
        decode_persistent_pairing_precommits(store.get(PAIRING_PRECOMMITS_STORE_KEY))?;
    let staged_sessions = remove_restored_staged_pairing_precommits(&mut restored);
    for session_id in &staged_sessions {
        if let Err(error) = crate::services::credential_store::delete_pending_peer_key(session_id) {
            tracing::warn!("清理重启前未尝试提交的待定密钥失败: {}", error);
        }
    }
    let state = app.state::<SharedAppState>();
    let formal_key_device_ids = restored
        .values()
        .map(|precommit| precommit.client.device_id.clone())
        .filter_map(
            |device_id| match crate::services::credential_store::get_peer_key(&device_id) {
                Ok(Some(_)) => Some(device_id),
                Ok(None) => None,
                Err(error) => {
                    tracing::warn!("读取正式配对密钥失败，暂时保持隐藏并等待对账: {}", error);
                    None
                }
            },
        )
        .collect::<HashSet<_>>();
    let normalized = normalize_restored_pairing_precommits(
        &state.get_config(),
        &formal_key_device_ids,
        &mut restored,
    );
    if !restored.is_empty() {
        tracing::warn!("检测到重启前未完成的配对事务，将在连接中继后对账");
    }
    inner.write().pairing_precommits = restored;
    if normalized || !staged_sessions.is_empty() {
        if let Err(error) = persist_pairing_precommits(app, inner) {
            tracing::warn!("刷新启动恢复后的待定配对元数据失败: {}", error);
        }
    }
    Ok(())
}

fn mark_pairing_commit_attempted(
    app: &AppHandle,
    inner: &Arc<RwLock<RelayClientInner>>,
    pairing_session_id: &str,
    message_id: &str,
) -> Result<bool, String> {
    {
        let mut guard = inner.write();
        let Some(precommit) = guard.pairing_precommits.get_mut(pairing_session_id) else {
            return Ok(false);
        };
        if precommit.message_id != message_id || precommit.status != PairingPrecommitStatus::Staged
        {
            return Ok(false);
        }
        precommit.status = PairingPrecommitStatus::CommitAttempted;
    }
    if let Err(error) = persist_pairing_precommits(app, inner) {
        if let Some(precommit) = inner.write().pairing_precommits.get_mut(pairing_session_id) {
            precommit.status = PairingPrecommitStatus::Staged;
        }
        return Err(error);
    }
    Ok(true)
}

#[derive(Debug, Default, PartialEq, Eq)]
struct PairingExpiryActions {
    rollback_sessions: Vec<String>,
    request_trust_sync: bool,
}

fn advance_expired_pairing_precommits(
    inner: &Arc<RwLock<RelayClientInner>>,
    now: Instant,
) -> PairingExpiryActions {
    let mut actions = PairingExpiryActions::default();
    let mut guard = inner.write();
    for (session_id, precommit) in &mut guard.pairing_precommits {
        if precommit.expires_at > now {
            continue;
        }
        match precommit.status {
            PairingPrecommitStatus::Staged => {
                actions.rollback_sessions.push(session_id.clone());
            }
            PairingPrecommitStatus::CommitAttempted => {
                precommit.status = PairingPrecommitStatus::AwaitingTrustList;
                actions.request_trust_sync = true;
            }
            PairingPrecommitStatus::AwaitingTrustList => {}
            PairingPrecommitStatus::PromotedCleanupPending => {
                actions.request_trust_sync = true;
            }
        }
    }
    actions
}

fn validate_confirmed_pairing_precommit(
    inner: &Arc<RwLock<RelayClientInner>>,
    protocol_version: u8,
    message_id: &str,
    pairing_session_id: &str,
    server_pairing_public_key: &str,
    client: &PairedClient,
) -> Result<PairingPrecommit, String> {
    if protocol_version != PROTOCOL_VERSION
        || !is_valid_message_id(message_id)
        || !is_valid_pairing_session_id(pairing_session_id)
    {
        return Err("配对提交确认的协议绑定无效".to_string());
    }
    let guard = inner.read();
    let precommit = guard
        .pairing_precommits
        .get(pairing_session_id)
        .ok_or_else(|| "配对提交确认已过期或重复".to_string())?;
    if precommit.message_id != message_id
        || precommit.server_pairing_public_key != server_pairing_public_key
        || precommit.client != *client
        || !matches!(
            precommit.status,
            PairingPrecommitStatus::CommitAttempted | PairingPrecommitStatus::AwaitingTrustList
        )
    {
        return Err("配对提交确认与当前事务不匹配".to_string());
    }
    Ok(precommit.clone())
}

fn hide_formal_pairing(app: &AppHandle, precommit: &PairingPrecommit) -> Result<(), String> {
    let state = app.state::<SharedAppState>();
    let mut candidate = state.get_config();
    candidate.remove_trusted_device(&precommit.client.device_id);
    commit_config_transaction(state.inner(), candidate, || {
        persist_config_to_store_silent(app)
    })?;
    crate::services::credential_store::delete_peer_key(&precommit.client.device_id)
}

fn clear_pairing_precommit(
    app: &AppHandle,
    inner: &Arc<RwLock<RelayClientInner>>,
    pairing_session_id: &str,
    hide_formal: bool,
) -> Result<Option<PairingPrecommit>, String> {
    let Some(precommit) = inner
        .read()
        .pairing_precommits
        .get(pairing_session_id)
        .cloned()
    else {
        crate::services::credential_store::delete_pending_peer_key(pairing_session_id)?;
        return Ok(None);
    };
    if hide_formal {
        hide_formal_pairing(app, &precommit)?;
    }
    take_pairing_precommit_from_memory(inner, pairing_session_id);
    if let Err(error) = persist_pairing_precommits(app, inner) {
        inner
            .write()
            .pairing_precommits
            .insert(precommit.pairing_session_id.clone(), precommit.clone());
        return Err(format!("清理待定配对元数据失败: {error}"));
    }
    if let Err(error) =
        crate::services::credential_store::delete_pending_peer_key(pairing_session_id)
    {
        inner
            .write()
            .pairing_precommits
            .insert(precommit.pairing_session_id.clone(), precommit.clone());
        if let Err(restore_error) = persist_pairing_precommits(app, inner) {
            tracing::error!("恢复待定配对元数据失败: {}", restore_error);
        }
        return Err(format!("清理待定配对密钥失败: {error}"));
    }
    Ok(Some(precommit))
}

fn mark_pairing_promoted_cleanup_pending(
    inner: &Arc<RwLock<RelayClientInner>>,
    pairing_session_id: &str,
) -> Option<PairingPrecommit> {
    let mut guard = inner.write();
    let precommit = guard.pairing_precommits.get_mut(pairing_session_id)?;
    precommit.status = PairingPrecommitStatus::PromotedCleanupPending;
    Some(precommit.clone())
}

fn take_pairing_precommit_from_memory(
    inner: &Arc<RwLock<RelayClientInner>>,
    pairing_session_id: &str,
) -> Option<PairingPrecommit> {
    inner.write().pairing_precommits.remove(pairing_session_id)
}

fn promote_pairing_precommit(
    app: &AppHandle,
    inner: &Arc<RwLock<RelayClientInner>>,
    pairing_session_id: &str,
) -> Result<Option<PairingPrecommit>, String> {
    let Some(precommit) = inner
        .read()
        .pairing_precommits
        .get(pairing_session_id)
        .cloned()
    else {
        return Ok(None);
    };
    let state = app.state::<SharedAppState>();
    let current_config = state.get_config();
    let already_promoted = current_config.trusted_devices.iter().any(|device| {
        device.id == precommit.client.device_id && device.key_protocol_version == PROTOCOL_VERSION
    }) && crate::services::credential_store::get_peer_key(
        &precommit.client.device_id,
    )?
    .is_some();

    if !already_promoted {
        let pending_key =
            crate::services::credential_store::get_pending_peer_key(pairing_session_id)?
                .ok_or_else(|| "待定配对密钥不存在".to_string())?;
        crate::services::credential_store::set_peer_key(&precommit.client.device_id, &pending_key)?;

        let now = chrono::Utc::now().timestamp();
        let mut candidate = current_config;
        candidate.add_trusted_device(TrustedDevice {
            id: precommit.client.device_id.clone(),
            name: precommit.client.device_name.clone(),
            last_ip: String::new(),
            last_seen: now,
            device_type: "client".to_string(),
            paired_at: now.to_string(),
            encryption_key: None,
            key_protocol_version: PROTOCOL_VERSION,
        });
        if let Err(error) = commit_config_transaction(state.inner(), candidate, || {
            persist_config_to_store_silent(app)
        }) {
            return Err(format!("提升正式配对配置失败: {error}"));
        }
    }

    mark_pairing_promoted_cleanup_pending(inner, pairing_session_id);
    if let Err(error) = persist_pairing_precommits(app, inner) {
        tracing::warn!("正式配对已落盘，但待清理状态持久化失败: {}", error);
    }
    take_pairing_precommit_from_memory(inner, pairing_session_id);
    let cleanup_result = persist_pairing_precommits(app, inner).and_then(|_| {
        crate::services::credential_store::delete_pending_peer_key(pairing_session_id)
    });
    if let Err(error) = cleanup_result {
        let mut cleanup_pending = precommit.clone();
        cleanup_pending.status = PairingPrecommitStatus::PromotedCleanupPending;
        inner
            .write()
            .pairing_precommits
            .insert(cleanup_pending.pairing_session_id.clone(), cleanup_pending);
        if let Err(restore_error) = persist_pairing_precommits(app, inner) {
            tracing::error!("恢复待定配对元数据失败: {}", restore_error);
        }
        tracing::warn!("正式配对已成功，待定状态将稍后重试清理: {}", error);
    }
    Ok(Some(precommit))
}

fn handle_pairing_transport_disconnected(app: &AppHandle, inner: &Arc<RwLock<RelayClientInner>>) {
    let (staged_sessions, status_changed) = {
        let mut guard = inner.write();
        let mut staged = Vec::new();
        let mut changed = false;
        for (session_id, precommit) in &mut guard.pairing_precommits {
            match precommit.status {
                PairingPrecommitStatus::Staged => staged.push(session_id.clone()),
                PairingPrecommitStatus::CommitAttempted => {
                    precommit.status = PairingPrecommitStatus::AwaitingTrustList;
                    changed = true;
                }
                PairingPrecommitStatus::AwaitingTrustList
                | PairingPrecommitStatus::PromotedCleanupPending => {}
            }
        }
        (staged, changed)
    };
    if status_changed {
        if let Err(error) = persist_pairing_precommits(app, inner) {
            tracing::error!("持久化断线配对对账状态失败: {}", error);
        }
    }
    for session_id in staged_sessions {
        match clear_pairing_precommit(app, inner, &session_id, true) {
            Ok(_) => emit_pairing_failure(app, "配对提交前连接中断，待定状态已清理"),
            Err(error) => tracing::error!("清理断线配对事务失败: {}", error),
        }
    }
}

fn reconcile_pairing_precommits_from_trust_list(
    app: &AppHandle,
    inner: &Arc<RwLock<RelayClientInner>>,
    server_ids: &HashSet<String>,
    pending_pairings: &[PendingTrustPairing],
) {
    let decisions = pairing_trust_reconciliation_decisions(inner, server_ids, pending_pairings);
    for (session_id, decision) in decisions {
        match decision {
            PairingTrustDecision::KeepPending => {}
            PairingTrustDecision::Confirm => {
                let should_emit_success = inner
                    .read()
                    .pairing_precommits
                    .get(&session_id)
                    .is_some_and(|precommit| {
                        precommit.status != PairingPrecommitStatus::PromotedCleanupPending
                    });
                match promote_pairing_precommit(app, inner, &session_id) {
                    Ok(Some(precommit)) => {
                        tracing::info!(
                            "配对 final 在断线期间丢失，已通过服务端信任列表提升正式配对"
                        );
                        if should_emit_success {
                            emit_pairing_success(app, &precommit);
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        tracing::error!("对账后提升正式配对失败: {}", error);
                        emit_pairing_failure(app, "配对已由中继确认，本地保存失败，将自动重试");
                    }
                }
            }
            PairingTrustDecision::Rollback => {
                match clear_pairing_precommit(app, inner, &session_id, true) {
                    Ok(_) => emit_pairing_failure(app, "中继未确认配对关系，待定状态已清理"),
                    Err(error) => tracing::error!("对账时清理待定配对失败: {}", error),
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PairingTrustDecision {
    KeepPending,
    Confirm,
    Rollback,
}

fn pairing_trust_reconciliation_decisions(
    inner: &Arc<RwLock<RelayClientInner>>,
    server_ids: &HashSet<String>,
    pending_pairings: &[PendingTrustPairing],
) -> Vec<(String, PairingTrustDecision)> {
    let guard = inner.read();
    guard
        .pairing_precommits
        .iter()
        .map(|(session_id, precommit)| {
            let is_still_pending = pending_pairings.iter().any(|pending| {
                pending.pairing_session_id == precommit.pairing_session_id
                    && pending.message_id == precommit.message_id
                    && pending.peer_device_id == precommit.client.device_id
            });
            let decision = if precommit.status == PairingPrecommitStatus::Staged || is_still_pending
            {
                PairingTrustDecision::KeepPending
            } else if server_ids.contains(&precommit.client.device_id) {
                PairingTrustDecision::Confirm
            } else {
                PairingTrustDecision::Rollback
            };
            (session_id.clone(), decision)
        })
        .collect()
}

fn unresolved_pairing_device_ids(
    inner: &Arc<RwLock<RelayClientInner>>,
    pending_pairings: &[PendingTrustPairing],
) -> HashSet<String> {
    let guard = inner.read();
    let promoted_device_ids: HashSet<String> = guard
        .pairing_precommits
        .values()
        .filter(|precommit| precommit.status == PairingPrecommitStatus::PromotedCleanupPending)
        .map(|precommit| precommit.client.device_id.clone())
        .collect();
    let mut protected: HashSet<String> = guard
        .pairing_precommits
        .values()
        .filter(|precommit| precommit.status != PairingPrecommitStatus::PromotedCleanupPending)
        .map(|precommit| precommit.client.device_id.clone())
        .collect();
    protected.extend(
        pending_pairings
            .iter()
            .filter(|pending| !promoted_device_ids.contains(&pending.peer_device_id))
            .map(|pending| pending.peer_device_id.clone()),
    );
    protected
}

fn is_valid_pending_trust_pairing(pending: &PendingTrustPairing) -> bool {
    is_valid_message_id(&pending.message_id)
        && is_valid_pairing_session_id(&pending.pairing_session_id)
        && is_valid_base_device_id(&pending.peer_device_id)
        && matches!(
            pending.status.as_str(),
            "pending" | "committing" | "cancelling"
        )
        && pending.expires_at > 0
}

fn advance_trust_sync_backoff(current_delay_secs: u64) -> (u64, u64) {
    let current = current_delay_secs.clamp(2, 10);
    (current, current.saturating_mul(2).min(10))
}

fn has_pairing_precommits(inner: &Arc<RwLock<RelayClientInner>>) -> bool {
    !inner.read().pairing_precommits.is_empty()
}

fn schedule_pending_trust_sync(app: &AppHandle, inner: &Arc<RwLock<RelayClientInner>>) {
    let delay_secs = {
        let mut guard = inner.write();
        if guard.pending_trust_sync_scheduled || !guard.registered {
            return;
        }
        guard.pending_trust_sync_scheduled = true;
        let (delay, next_delay) = advance_trust_sync_backoff(guard.pending_trust_sync_delay_secs);
        guard.pending_trust_sync_delay_secs = next_delay;
        delay
    };
    let app = app.clone();
    let inner = inner.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(delay_secs)).await;
        inner.write().pending_trust_sync_scheduled = false;
        if !inner.read().registered {
            return;
        }
        let relay = app.state::<crate::commands::SharedRelayClient>();
        let result = {
            let guard = relay.read();
            guard.send(WsMessage::SyncTrustList)
        };
        if let Err(error) = result {
            tracing::warn!("请求待定配对对账失败: {}", error);
        }
        if has_pairing_precommits(&inner) {
            schedule_pending_trust_sync(&app, &inner);
        }
    });
}

fn emit_pairing_failure(app: &AppHandle, message: &str) {
    let _ = app.emit(
        "relay:pairing_failed",
        serde_json::json!({ "message": message }),
    );
}

fn emit_pairing_success(app: &AppHandle, precommit: &PairingPrecommit) {
    let config = app.state::<SharedAppState>().get_config();
    let _ = app.emit("config_updated", &config);
    let _ = app.emit(
        "relay:pairing_completed",
        serde_json::json!({
            "deviceName": precommit.client.device_name,
            "deviceId": precommit.client.device_id
        }),
    );

    use tauri_plugin_notification::NotificationExt;
    let _ = app
        .notification()
        .builder()
        .title("配对成功")
        .body(format!("设备 {} 已成功配对", precommit.client.device_name))
        .show();
}

fn send_pairing_abort(
    app: &AppHandle,
    message_id: &str,
    pairing_session_id: &str,
    reason_code: &str,
) {
    let relay = app.state::<crate::commands::SharedRelayClient>();
    let result = {
        let guard = relay.read();
        guard.abort_pairing(
            message_id.to_string(),
            pairing_session_id.to_string(),
            reason_code,
        )
    };
    if let Err(error) = result {
        tracing::warn!("发送配对取消失败: {}", error);
    }
}

fn secure_outgoing_message(app: &AppHandle, message: WsMessage) -> Result<WsMessage, String> {
    let WsMessage::Relay { to, data } = message else {
        return Ok(message);
    };
    let state = app.state::<SharedAppState>();
    let config = state.get_config();
    let trusted = config
        .trusted_devices
        .iter()
        .find(|device| device.id == to)
        .ok_or_else(|| "目标设备未配对".to_string())?;
    if trusted.key_protocol_version != PROTOCOL_VERSION {
        return Err("目标设备需要使用新版客户端重新配对".to_string());
    }
    let key = load_peer_key(trusted)?;
    let encrypted =
        crate::services::relay_crypto::encrypt_payload(&key, &config.device_id, &to, &data)?;
    Ok(WsMessage::Relay {
        to,
        data: encrypted,
    })
}

/// 发送消息
async fn send_message(
    stream: &mut WebSocketStream<MaybeTlsStream<TcpStream>>,
    message: &WsMessage,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let json = serde_json::to_string(message)?;
    stream.send(Message::Text(json)).await?;
    Ok(())
}

/// 处理服务器消息
async fn handle_server_message(app: &AppHandle, inner: &Arc<RwLock<RelayClientInner>>, text: &str) {
    let message: ServerMessage = match serde_json::from_str(text) {
        Ok(msg) => msg,
        Err(e) => {
            tracing::warn!("⚠️ 解析服务器消息失败: {} - {}", e, text);
            return;
        }
    };

    match message {
        ServerMessage::Connected => {
            tracing::debug!("✅ 已连接到中继服务器");
        }
        ServerMessage::Registered { device_id } => {
            inner.write().registered = true;
            tracing::info!("✅ 本机已后台登录: {}", device_id);
            let _ = app.emit("relay:registered", &device_id);

            let relay = app.state::<crate::commands::SharedRelayClient>();
            let _ = relay.read().send(WsMessage::SyncTrustList);
            tracing::info!("📋 已自动请求同步信任列表");
            if has_pairing_precommits(inner) {
                schedule_pending_trust_sync(app, inner);
            }
            let pending = {
                let guard = inner.read();
                active_pairing_message(&guard)
            };
            if let Some(message) = pending {
                let _ = relay.read().send(message);
                tracing::info!("🔢 身份注册成功后已发送等待中的配对码");
            }
        }
        ServerMessage::CodeRegistered {
            code,
            pairing_session_id,
        } => {
            if !bind_pairing_session(inner, &code, &pairing_session_id) {
                tracing::error!("❌ 服务端确认的配对码与本机临时密钥不匹配");
                return;
            }
            tracing::info!("✅ 配对码注册成功");
            let _ = app.emit(
                "relay:code_registered",
                serde_json::json!({
                    "code": code,
                    "expiresIn": 60
                }),
            );
        }
        ServerMessage::CodeConflict { code } => {
            let mut guard = inner.write();
            let keys: Vec<String> = guard
                .pending_pairing_sessions
                .iter()
                .filter(|(_, session)| session.code == code)
                .map(|(key, _)| key.clone())
                .collect();
            for key in keys {
                guard.pending_pairing_sessions.remove(&key);
                if guard.active_pairing_public_key.as_deref() == Some(key.as_str()) {
                    guard.active_pairing_public_key = None;
                }
            }
            drop(guard);
            tracing::warn!("⚠️ 配对码冲突，需要重新生成");
            let _ = app.emit("relay:code_conflict", code);
        }
        ServerMessage::Relay { from, data } => {
            tracing::info!("[中继消息] 📥 收到来自 {} 的消息", from);
            let state = app.state::<SharedAppState>();
            let config = state.get_config();
            let Some(trusted) = config
                .trusted_devices
                .iter()
                .find(|device| device.id == from)
            else {
                tracing::warn!("[中继消息] 拒绝未配对设备 {} 的消息", from);
                return;
            };
            if trusted.key_protocol_version != PROTOCOL_VERSION {
                tracing::warn!("[中继消息] 设备 {} 仍使用旧版密钥，要求重新配对", from);
                return;
            }
            let key = match load_peer_key(trusted) {
                Ok(key) => key,
                Err(error) => {
                    tracing::warn!("[中继消息] 无法读取设备 {} 的安全密钥: {}", from, error);
                    return;
                }
            };
            let Some(envelope_message_id) = data
                .get("messageId")
                .and_then(|value| value.as_str())
                .map(str::to_owned)
            else {
                tracing::warn!("[中继消息] 加密信封缺少 messageId");
                return;
            };
            let parsed_data = {
                let mut guard = inner.write();
                match crate::services::relay_crypto::decrypt_payload(
                    &key,
                    &from,
                    &config.device_id,
                    &data,
                    &mut guard.replay_cache,
                ) {
                    Ok(value) => value,
                    Err(error) => {
                        tracing::warn!("[中继消息] 拒绝认证失败的消息: {}", error);
                        return;
                    }
                }
            };

            let msg_type = parsed_data.get("type").and_then(|v| v.as_str());
            tracing::info!("[中继消息] 消息类型: {:?}", msg_type);

            // 忽略 ping 消息
            if msg_type == Some("ping") {
                return;
            }

            // 处理错误消息
            if msg_type == Some("error") {
                let error_title = parsed_data
                    .get("errorTitle")
                    .and_then(|v| v.as_str())
                    .unwrap_or("未知错误");
                let error_message = parsed_data
                    .get("errorMessage")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                tracing::error!(
                    "[中继消息] 来自 {} 的错误: {} - {}",
                    from,
                    error_title,
                    error_message
                );
                return;
            }

            // 处理设备信息/屏幕变化
            if msg_type == Some("device_info") || msg_type == Some("screen_changed") {
                let width = parsed_data
                    .get("screenWidth")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32;
                let height = parsed_data
                    .get("screenHeight")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32;
                let platform = parsed_data
                    .get("platform")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_lowercase());

                if width > 0 && height > 0 {
                    let mut inner_write = inner.write();
                    // 仅更新已在线（已配对上线）设备的 session，防止陌生设备写入后无法清理
                    if inner_write.online_clients.contains(&from) {
                        inner_write.device_sessions.insert(
                            from.clone(),
                            DeviceSession {
                                screen_width: width,
                                screen_height: height,
                                last_seen: chrono::Utc::now().timestamp(),
                                platform: platform.clone(),
                            },
                        );
                        tracing::info!(
                            "[中继通知] 📱 设备 {} 屏幕尺寸更新: {}x{}",
                            from,
                            width,
                            height
                        );
                    } else {
                        tracing::warn!("[中继通知] ⚠️ 忽略未在线设备 {} 的屏幕信息上报", from);
                    }
                    // 字段名与 Electron 前端期望对齐: clientId, width, height
                    let _ = app.emit(
                        "device_screen_info",
                        serde_json::json!({
                            "clientId": from,
                            "width": width,
                            "height": height,
                            "platform": platform.as_deref().unwrap_or("")
                        }),
                    );
                }
                return;
            }

            // 处理剪贴板同步消息（Android 发 "clipboard"，也兼容 "content"）
            if msg_type == Some("clipboard") || msg_type == Some("content") {
                let content = parsed_data
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let action = parsed_data
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("copy")
                    .to_string();
                tracing::info!(
                    "[中继消息] 📋 收到已认证剪贴板内容: {} 字符, action={}",
                    content.len(),
                    action
                );

                // 直接处理剪贴板内容（不通过事件系统，避免 Tauri 2 事件路由问题）
                let app_clone = app.clone();
                let from_device = from.clone();
                tauri::async_runtime::spawn(async move {
                    tracing::info!("[后端中心] 正在处理剪贴板内容 (action: {})", action);
                    if let Err(e) = crate::services::clipboard::handle_clipboard_content(
                        &app_clone, &content, &action,
                    )
                    .await
                    {
                        tracing::error!("[后端中心] 处理剪贴板内容失败: {}", e);
                        // 把失败原因立即告诉手机端，避免它等到回执超时
                        let failure_msg = WsMessage::Relay {
                            to: from_device,
                            data: serde_json::json!({
                                "type": "delivery_failed",
                                "replyTo": envelope_message_id,
                                "code": e.code,
                                "timestamp": chrono::Utc::now().timestamp_millis()
                            }),
                        };
                        let send_result = app_clone
                            .state::<crate::commands::SharedRelayClient>()
                            .read()
                            .send(failure_msg);
                        if let Err(send_error) = send_result {
                            tracing::warn!("[后端中心] 发送失败回执失败: {}", send_error);
                        }
                    } else {
                        // 发送确认回执（与 Electron 的 ACK 机制对齐）
                        let ack_msg = WsMessage::Relay {
                            to: from_device,
                            data: serde_json::json!({
                                "type": "ack",
                                "replyTo": envelope_message_id,
                                "timestamp": chrono::Utc::now().timestamp_millis()
                            }),
                        };
                        let send_result = app_clone
                            .state::<crate::commands::SharedRelayClient>()
                            .read()
                            .send(ack_msg);
                        if let Err(e) = send_result {
                            tracing::warn!("[后端中心] 发送 ACK 回执失败: {}", e);
                        } else {
                            tracing::debug!("[后端中心] 📤 已向手机端发送接收确认回执");
                        }
                    }
                });
                return;
            }

            // 其他未识别的 relay 消息，转发到前端
            tracing::debug!("[中继消息] 未识别的消息类型: {:?}, 转发到前端", msg_type);
            let _ = app.emit(
                "relay:message",
                serde_json::json!({
                    "from": from,
                    "data": parsed_data
                }),
            );
        }
        ServerMessage::ClientOnline {
            client_id,
            device_name,
        } => {
            // 只将主通道加入在线列表
            if !client_id.contains('_') {
                let state = app.state::<crate::state::SharedAppState>();
                let is_trusted = state.get_config().is_device_trusted(&client_id);

                // 只处理已配对的设备
                if is_trusted {
                    let was_empty = inner.read().online_clients.is_empty();
                    inner.write().online_clients.insert(client_id.clone());
                    inner
                        .write()
                        .client_last_seen
                        .insert(client_id.clone(), chrono::Utc::now().timestamp());

                    let display_name = device_name.as_deref().unwrap_or(&client_id);
                    tracing::info!("📱 {} 已连接", display_name);

                    // 同步到全局状态
                    state.add_online_device(client_id.clone());

                    // 更新设备的 last_seen
                    state.update_config(|config| {
                        config.add_trusted_device(TrustedDevice {
                            id: client_id.clone(),
                            name: device_name.clone().unwrap_or_default(),
                            last_ip: String::new(),
                            last_seen: chrono::Utc::now().timestamp(),
                            device_type: String::new(),
                            paired_at: String::new(),
                            encryption_key: None,
                            key_protocol_version: 0,
                        });
                    });

                    // 持久化到 store
                    if let Err(error) = persist_config_to_store(app) {
                        tracing::error!("持久化设备在线状态失败: {}", error);
                    }

                    let _ = app.emit(
                        "relay:client_online",
                        serde_json::json!({
                            "clientId": client_id,
                            "deviceName": device_name
                        }),
                    );

                    // 更新托盘菜单和图标
                    if let Err(e) = crate::services::tray::update_tray_menu(app) {
                        tracing::error!("更新托盘菜单失败: {}", e);
                    }
                    // 有设备在线时切换为已连接图标
                    let _ = crate::services::tray::update_tray_icon(
                        app,
                        crate::services::tray::TrayIconType::Connected,
                    );
                    sync_hotkeys_with_online_status(
                        app,
                        was_empty,
                        inner.read().online_clients.is_empty(),
                    );
                } else {
                    tracing::debug!("设备 {} 未配对，忽略上线消息", client_id);
                }
            }
        }
        ServerMessage::ClientOffline { client_id } => {
            let was_empty = inner.read().online_clients.is_empty();
            inner.write().online_clients.remove(&client_id);
            inner.write().client_last_seen.remove(&client_id);
            inner.write().device_sessions.remove(&client_id);

            if !client_id.contains('_') {
                tracing::info!("📱 {} 已断开", client_id);

                // 同步从全局状态移除
                let state = app.state::<crate::state::SharedAppState>();
                state.remove_online_device(&client_id);

                let _ = app.emit("relay:client_offline", &client_id);

                // 更新托盘菜单
                if let Err(e) = crate::services::tray::update_tray_menu(app) {
                    tracing::error!("更新托盘菜单失败: {}", e);
                }
                // 如果没有设备在线了，切换为未连接图标
                if inner.read().online_clients.is_empty() {
                    let _ = crate::services::tray::update_tray_icon(
                        app,
                        crate::services::tray::TrayIconType::Disconnected,
                    );
                }
                sync_hotkeys_with_online_status(
                    app,
                    was_empty,
                    inner.read().online_clients.is_empty(),
                );
            }
        }
        ServerMessage::ClientHeartbeat { client_id } => {
            // 客户端心跳通知：更新 client_last_seen，防止误判超时离线
            if inner.read().online_clients.contains(&client_id) {
                inner
                    .write()
                    .client_last_seen
                    .insert(client_id, chrono::Utc::now().timestamp());
            }
        }
        ServerMessage::HeartbeatAck => {
            // 心跳响应，不需要处理
        }
        ServerMessage::Error {
            code,
            message_id,
            message,
        } => {
            tracing::error!(
                "❌ 服务器错误 [{}] messageId={}: {}",
                code.as_deref().unwrap_or("UNKNOWN"),
                message_id.as_deref().unwrap_or("-"),
                message
            );
            let related_pairing_session = message_id.as_deref().and_then(|error_message_id| {
                let mut guard = inner.write();
                guard
                    .pairing_precommits
                    .iter_mut()
                    .find(|(_, precommit)| {
                        precommit.message_id == error_message_id
                            && matches!(
                                precommit.status,
                                PairingPrecommitStatus::CommitAttempted
                                    | PairingPrecommitStatus::AwaitingTrustList
                            )
                    })
                    .map(|(session_id, precommit)| {
                        precommit.status = PairingPrecommitStatus::AwaitingTrustList;
                        session_id.clone()
                    })
            });
            if let Some(session_id) = related_pairing_session {
                if let Err(error) = persist_pairing_precommits(app, inner) {
                    tracing::error!("持久化配对错误对账状态失败: {}", error);
                }
                tracing::warn!(
                    "配对事务 {} 收到通用错误，保留待定密钥并改用权威列表对账",
                    session_id
                );
                schedule_pending_trust_sync(app, inner);
            }
            if is_terminal_server_error(code.as_deref()) {
                let terminal_code = code.clone().unwrap_or_else(|| "UNKNOWN".to_string());
                {
                    let mut guard = inner.write();
                    guard.registered = false;
                    guard.state = RelayClientState::Disconnected;
                    guard.terminal_error = Some(terminal_code.clone());
                }
                on_relay_disconnected(app, inner);
                let _ = app.emit(
                    "relay:terminal_error",
                    serde_json::json!({
                        "code": terminal_code,
                        "message": &message
                    }),
                );
            }
            let _ = app.emit("relay:error", message);
        }
        ServerMessage::TrustList {
            devices,
            pending_pairings,
        } => {
            tracing::info!("📋 收到信任列表同步: {}个设备", devices.len());

            if pending_pairings
                .iter()
                .any(|pending| !is_valid_pending_trust_pairing(pending))
            {
                tracing::error!("信任列表包含无效的待定配对事务，为避免误删密钥已拒绝本次同步");
                schedule_pending_trust_sync(app, inner);
                return;
            }

            let state = app.state::<SharedAppState>();
            let was_empty = inner.read().online_clients.is_empty();

            // 收集服务器端设备 ID 集合（用于后续双向同步）
            let server_ids: std::collections::HashSet<String> =
                devices.iter().map(|d| d.id.clone()).collect();

            // commit 已发出但 final 因断线丢失时，以 relay 信任列表作为全局提交点。
            reconcile_pairing_precommits_from_trust_list(
                app,
                inner,
                &server_ids,
                &pending_pairings,
            );
            let unresolved_pairing_ids = unresolved_pairing_device_ids(inner, &pending_pairings);

            // 添加/更新服务器端的设备（保留已有 encryption_key）
            for device in &devices {
                if unresolved_pairing_ids.contains(&device.id) {
                    continue;
                }
                // pairedAt 可能是 i64 或 ISO 字符串，统一处理
                let paired_at_str = device
                    .paired_at
                    .as_ref()
                    .map(|v| match v {
                        serde_json::Value::Number(n) => n.to_string(),
                        serde_json::Value::String(s) => s.clone(),
                        _ => String::new(),
                    })
                    .unwrap_or_default();
                let last_seen = device
                    .paired_at
                    .as_ref()
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);

                state.update_config(|config| {
                    config.add_trusted_device(TrustedDevice {
                        id: device.id.clone(),
                        name: device.name.clone(),
                        last_ip: String::new(),
                        last_seen,
                        device_type: device.role.clone(),
                        paired_at: paired_at_str.clone(),
                        encryption_key: None,
                        key_protocol_version: 0,
                    });
                });
            }

            let removed_ids: Vec<String> = state
                .get_config()
                .trusted_devices
                .iter()
                .filter(|device| {
                    !server_ids.contains(&device.id) || unresolved_pairing_ids.contains(&device.id)
                })
                .map(|device| device.id.clone())
                .collect();

            // 服务端是 v2 信任关系的唯一事实源，空列表同样要覆盖本地。
            state.update_config(|config| {
                let before = config.trusted_devices.len();
                config.trusted_devices.retain(|d| {
                    server_ids.contains(&d.id) && !unresolved_pairing_ids.contains(&d.id)
                });
                let removed = before - config.trusted_devices.len();
                if removed > 0 {
                    tracing::info!("[TrustList] 移除本地多余设备 {} 台", removed);
                }
            });
            for removed_id in removed_ids {
                if let Err(error) = crate::services::credential_store::delete_peer_key(&removed_id)
                {
                    tracing::warn!("删除已失效配对密钥失败: {}", error);
                }
                inner.write().online_clients.remove(&removed_id);
                inner.write().client_last_seen.remove(&removed_id);
                inner.write().device_sessions.remove(&removed_id);
                state.remove_online_device(&removed_id);
                let _ = app.emit("relay:client_offline", &removed_id);
            }
            sync_hotkeys_with_online_status(app, was_empty, inner.read().online_clients.is_empty());
            let _ = crate::services::tray::update_tray_menu(app);

            // 持久化到 store
            if let Err(error) = persist_config_to_store(app) {
                tracing::error!("持久化信任列表失败: {}", error);
            }

            let _ = app.emit("relay:trust_list", &devices);
            if pending_pairings.is_empty() && inner.read().pairing_precommits.is_empty() {
                inner.write().pending_trust_sync_delay_secs = 2;
            } else {
                schedule_pending_trust_sync(app, inner);
            }
        }
        ServerMessage::DeviceUnpaired { from } => {
            tracing::info!("💔 收到解除配对通知: 来自 {}", from);
            if let Err(error) = crate::services::credential_store::delete_peer_key(&from) {
                tracing::warn!("删除系统凭据库中的配对密钥失败: {}", error);
            }
            let state = app.state::<SharedAppState>();
            state.update_config(|config| {
                config.remove_trusted_device(&from);
            });
            let was_empty = inner.read().online_clients.is_empty();
            inner.write().online_clients.remove(&from);
            inner.write().client_last_seen.remove(&from);
            inner.write().device_sessions.remove(&from);
            state.remove_online_device(&from);
            sync_hotkeys_with_online_status(app, was_empty, inner.read().online_clients.is_empty());
            let _ = crate::services::tray::update_tray_menu(app);
            if let Err(error) = persist_config_to_store(app) {
                tracing::error!("持久化解除配对状态失败: {}", error);
            }
            let _ = app.emit("relay:device_unpaired", from);
        }
        ServerMessage::PairingPrepareServer {
            protocol_version,
            message_id,
            client,
            pairing_session_id,
            expires_at,
            server_pairing_public_key,
        } => {
            if protocol_version != PROTOCOL_VERSION
                || !is_valid_message_id(&message_id)
                || !is_valid_pairing_session_id(&pairing_session_id)
                || !is_valid_pairing_client(&client)
            {
                tracing::error!("❌ 拒绝协议绑定无效的配对预提交");
                return;
            }
            let deadline = match pairing_precommit_deadline(expires_at) {
                Ok(deadline) => deadline,
                Err(error) => {
                    tracing::error!("❌ 拒绝已过期的配对预提交: {}", error);
                    send_pairing_abort(app, &message_id, &pairing_session_id, "PREPARE_EXPIRED");
                    return;
                }
            };
            if !inner.read().pairing_precommits.is_empty() {
                send_pairing_abort(app, &message_id, &pairing_session_id, "LOCAL_BUSY");
                emit_pairing_failure(app, "另一个配对正在等待服务端确认，请稍后重试");
                return;
            }

            let pending = match take_matching_pairing_session(
                inner,
                &pairing_session_id,
                &server_pairing_public_key,
            ) {
                Ok(session) => session,
                Err(error) => {
                    tracing::error!("❌ 拒绝无法关联的配对预提交: {}", error);
                    return;
                }
            };

            let state = app.state::<SharedAppState>();
            let current_config = state.get_config();
            if current_config.is_device_trusted(&client.device_id) {
                send_pairing_abort(
                    app,
                    &message_id,
                    &pairing_session_id,
                    "ALREADY_PAIRED_LOCAL",
                );
                emit_pairing_failure(app, "该设备已配对，如需重新配对请先解除旧关系");
                return;
            }
            let local_device_id = current_config.device_id;
            let encryption_key = match crate::services::relay_crypto::derive_shared_key(
                &pending.private_key,
                &client.pairing_public_key,
                &local_device_id,
                &client.device_id,
            ) {
                Ok(key) => key,
                Err(error) => {
                    tracing::error!("❌ 端到端密钥协商失败: {}", error);
                    send_pairing_abort(
                        app,
                        &message_id,
                        &pairing_session_id,
                        "KEY_DERIVATION_FAILED",
                    );
                    emit_pairing_failure(app, "端到端密钥协商失败，请重试");
                    return;
                }
            };
            if let Err(error) = crate::services::credential_store::set_pending_peer_key(
                &pairing_session_id,
                &encryption_key,
            ) {
                tracing::error!("无法将待定配对密钥写入系统凭据库: {}", error);
                send_pairing_abort(
                    app,
                    &message_id,
                    &pairing_session_id,
                    "CREDENTIAL_WRITE_FAILED",
                );
                emit_pairing_failure(app, "无法保存配对密钥，请重试");
                return;
            }

            // 待定元数据和密钥使用独立存储，final 前绝不进入正式设备列表。
            let precommit = PairingPrecommit {
                message_id: message_id.clone(),
                pairing_session_id: pairing_session_id.clone(),
                server_pairing_public_key,
                client: client.clone(),
                expires_at_millis: expires_at,
                expires_at: deadline,
                status: PairingPrecommitStatus::Staged,
            };
            if let Err(precommit) = insert_pairing_precommit(inner, precommit) {
                let _ = crate::services::credential_store::delete_pending_peer_key(
                    &precommit.pairing_session_id,
                );
                send_pairing_abort(app, &message_id, &pairing_session_id, "LOCAL_BUSY");
                emit_pairing_failure(app, "配对事务冲突，待定状态已清理");
                return;
            }
            if let Err(error) = persist_pairing_precommits(app, inner) {
                inner.write().pairing_precommits.remove(&pairing_session_id);
                let _ =
                    crate::services::credential_store::delete_pending_peer_key(&pairing_session_id);
                tracing::error!("持久化待定配对元数据失败: {}", error);
                send_pairing_abort(
                    app,
                    &message_id,
                    &pairing_session_id,
                    "LOCAL_PERSIST_FAILED",
                );
                emit_pairing_failure(app, "无法保存待定配对信息，请检查磁盘空间后重试");
                return;
            }

            let relay = app.state::<crate::commands::SharedRelayClient>();
            let commit_result = {
                let guard = relay.read();
                guard.commit_pairing(message_id.clone(), pairing_session_id.clone())
            };
            if let Err(error) = commit_result {
                tracing::error!("配对 commit 无法进入发送队列: {}", error);
                if let Err(cleanup_error) =
                    clear_pairing_precommit(app, inner, &pairing_session_id, true)
                {
                    tracing::error!("清理未尝试提交的配对事务失败: {}", cleanup_error);
                }
                send_pairing_abort(app, &message_id, &pairing_session_id, "COMMIT_QUEUE_FAILED");
                emit_pairing_failure(app, "配对提交队列不可用，待定状态已清理");
            }
        }
        ServerMessage::PairingCommitted {
            protocol_version,
            message_id,
            pairing_session_id,
            server_pairing_public_key,
            client,
        } => {
            if let Err(error) = validate_confirmed_pairing_precommit(
                inner,
                protocol_version,
                &message_id,
                &pairing_session_id,
                &server_pairing_public_key,
                &client,
            ) {
                tracing::warn!("忽略迟到、重复或不匹配的配对提交确认: {}", error);
                return;
            }
            let precommit = match promote_pairing_precommit(app, inner, &pairing_session_id) {
                Ok(Some(precommit)) => precommit,
                Ok(None) => return,
                Err(error) => {
                    tracing::error!("中继已确认配对，但提升本地正式状态失败: {}", error);
                    emit_pairing_failure(app, "配对已由中继确认，本地保存失败，将自动重试");
                    schedule_pending_trust_sync(app, inner);
                    return;
                }
            };

            emit_pairing_success(app, &precommit);
        }
        ServerMessage::PairingAborted {
            protocol_version,
            message_id,
            pairing_session_id,
            code,
            reason_code,
            message,
        } => {
            if protocol_version != PROTOCOL_VERSION
                || code != "PAIRING_ABORTED"
                || !is_valid_message_id(&message_id)
                || !is_valid_pairing_session_id(&pairing_session_id)
            {
                tracing::warn!("忽略协议绑定无效的配对取消消息");
                return;
            }
            let matches_precommit = inner
                .read()
                .pairing_precommits
                .get(&pairing_session_id)
                .is_some_and(|precommit| {
                    precommit.message_id == message_id
                        && precommit.status != PairingPrecommitStatus::PromotedCleanupPending
                });
            let removed_pending = remove_pending_pairing_session_by_id(inner, &pairing_session_id);
            if !matches_precommit && !removed_pending {
                tracing::warn!("忽略迟到或不属于当前连接的配对取消消息");
                return;
            }
            if matches_precommit {
                match clear_pairing_precommit(app, inner, &pairing_session_id, true) {
                    Ok(_) => {}
                    Err(error) => {
                        tracing::error!("清理已取消的配对事务失败: {}", error);
                        emit_pairing_failure(app, "配对已取消，但本地待定状态清理失败，将自动重试");
                        return;
                    }
                }
            }
            tracing::warn!("配对已由中继取消: {} - {}", reason_code, message);
            emit_pairing_failure(app, &message);
        }
        ServerMessage::UnpairSuccess { target_device_id } => {
            tracing::info!("✅ 解除配对成功");
            if let Some(device_id) = target_device_id {
                if let Err(error) = crate::services::credential_store::delete_peer_key(&device_id) {
                    tracing::warn!("删除已解除的配对密钥失败: {}", error);
                }
                let state = app.state::<SharedAppState>();
                state.update_config(|config| {
                    config.remove_trusted_device(&device_id);
                });
                let was_empty = inner.read().online_clients.is_empty();
                state.remove_online_device(&device_id);
                inner.write().online_clients.remove(&device_id);
                inner.write().client_last_seen.remove(&device_id);
                inner.write().device_sessions.remove(&device_id);
                sync_hotkeys_with_online_status(
                    app,
                    was_empty,
                    inner.read().online_clients.is_empty(),
                );
                let _ = crate::services::tray::update_tray_menu(app);
                if let Err(error) = persist_config_to_store(app) {
                    tracing::error!("持久化解除配对状态失败: {}", error);
                }
            }
            let _ = app.emit("relay:unpair_success", ());
        }
        ServerMessage::RelayAccepted { message_id } => {
            tracing::debug!("📨 中继已接受加密消息 {} 等待目标端 ACK", message_id);
        }
    }
}

/// relay 连接断开时的统一清理：清空在线列表并复位托盘图标
fn on_relay_disconnected(app: &AppHandle, inner: &Arc<RwLock<RelayClientInner>>) {
    let (online_ids, invalidated_pairing_code) = {
        let mut guard = inner.write();
        let online_ids: Vec<String> = guard.online_clients.iter().cloned().collect();
        let invalidated_pairing_code = guard.server_url.as_ref().and_then(|_| {
            guard
                .active_pairing_public_key
                .as_ref()
                .and_then(|key| guard.pending_pairing_sessions.get(key))
                .map(|session| session.code.clone())
        });
        guard.registered = false;
        guard.online_clients.clear();
        guard.client_last_seen.clear();
        guard.device_sessions.clear();
        guard.pending_pairing_sessions.clear();
        guard.active_pairing_public_key = None;
        (online_ids, invalidated_pairing_code)
    };
    let had_devices = !online_ids.is_empty();

    if let Some(code) = invalidated_pairing_code {
        let _ = app.emit("relay:pairing_invalidated", code);
    }
    handle_pairing_transport_disconnected(app, inner);

    let state = app.state::<SharedAppState>();
    state.clear_online_devices();
    for device_id in &online_ids {
        let _ = app.emit("relay:client_offline", device_id);
    }

    if had_devices {
        let _ = crate::services::tray::update_tray_menu(app);
        let _ = crate::services::tray::update_tray_icon(
            app,
            crate::services::tray::TrayIconType::Disconnected,
        );
    }
    // !had_devices 即 was_empty；断连后 online_clients 已清空，is_empty_now = true
    sync_hotkeys_with_online_status(app, !had_devices, true);
}

/// 根据在线设备数量变化同步快捷键注册状态
/// was_empty: 变更前 online_clients 是否为空；is_empty_now: 变更后是否为空
fn sync_hotkeys_with_online_status(app: &AppHandle, was_empty: bool, is_empty_now: bool) {
    if was_empty && !is_empty_now {
        // 0 → 1+：首台设备上线，注册快捷键
        let state = app.state::<SharedAppState>();
        let hotkeys = state.get_config().hotkeys.clone();
        if !hotkeys.is_empty() {
            let manager_guard = app.state::<crate::commands::SharedHotkeyManager>();
            let guard = manager_guard.read();
            if let Some(hk_manager) = guard.as_ref() {
                match hk_manager.register_all(hotkeys.clone()) {
                    Ok(()) => tracing::info!("⌨️ 设备上线，已注册 {} 个快捷键", hotkeys.len()),
                    Err(e) => tracing::error!("❌ 注册快捷键失败: {}", e),
                }
            }
        }
    } else if !was_empty && is_empty_now {
        // 1+ → 0：最后一台设备离线，注销快捷键
        let manager_guard = app.state::<crate::commands::SharedHotkeyManager>();
        let guard = manager_guard.read();
        if let Some(hk_manager) = guard.as_ref() {
            match hk_manager.unregister_all() {
                Ok(()) => tracing::info!("⌨️ 所有设备离线，已注销快捷键"),
                Err(e) => tracing::error!("❌ 注销快捷键失败: {}", e),
            }
        }
    }
}

/// 将内存中的配置持久化到 tauri-plugin-store（解决 state.update_config 只改内存的问题）
fn persist_config_to_store(app: &AppHandle) -> Result<(), String> {
    persist_config_to_store_with_event(app, true)
}

fn persist_config_to_store_silent(app: &AppHandle) -> Result<(), String> {
    persist_config_to_store_with_event(app, false)
}

fn persist_config_to_store_with_event(app: &AppHandle, emit_update: bool) -> Result<(), String> {
    let state = app.state::<SharedAppState>();
    let config = state.get_config();
    let store = app
        .store("config.json")
        .map_err(|error| error.to_string())?;
    let value = serde_json::to_value(&config).map_err(|error| error.to_string())?;
    store.set("config", value);
    store.save().map_err(|error| error.to_string())?;
    tracing::debug!("[持久化] ✅ 配置已写入 store");
    if emit_update {
        let _ = app.emit("config_updated", &config);
    }
    Ok(())
}

fn commit_config_transaction<F>(
    state: &SharedAppState,
    candidate: AppConfig,
    mut persist: F,
) -> Result<(), String>
where
    F: FnMut() -> Result<(), String>,
{
    let previous = state.get_config();
    state.update_config(|config| *config = candidate);
    if let Err(error) = persist() {
        state.update_config(|config| *config = previous);
        if let Err(rollback_error) = persist() {
            tracing::error!("回滚后的配置仍无法持久化: {}", rollback_error);
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_transport_rejects_plaintext_and_debug_only_allows_localhost() {
        assert!(validate_relay_url("wss://relay.example.test", false).is_ok());
        assert!(validate_relay_url("ws://relay.example.test", true).is_err());
        assert!(validate_relay_url("ws://127.0.0.1:8080", true).is_ok());
        assert!(validate_relay_url("ws://127.0.0.1:8080", false).is_err());
    }

    #[test]
    fn auth_token_validation_matches_relay_contract() {
        assert!(is_valid_auth_token(&"A".repeat(43)));
        assert!(!is_valid_auth_token(&"A".repeat(42)));
        assert!(!is_valid_auth_token(&format!("{}+", "A".repeat(42))));
    }

    #[test]
    fn only_auth_and_protocol_errors_stop_automatic_reconnect() {
        assert!(is_terminal_server_error(Some("AUTH_FAILED")));
        assert!(is_terminal_server_error(Some("UPGRADE_REQUIRED")));
        assert!(is_terminal_server_error(Some("INVALID_REGISTRATION")));
        assert!(!is_terminal_server_error(Some("TARGET_OFFLINE")));
        assert!(!is_terminal_server_error(None));

        let mut inner = RelayClientInner {
            state: RelayClientState::Disconnected,
            server_url: Some("wss://relay.example.test".to_string()),
            ..RelayClientInner::default()
        };
        assert!(should_auto_reconnect(&inner));
        inner.terminal_error = Some("AUTH_FAILED".to_string());
        assert!(!should_auto_reconnect(&inner));
    }

    #[test]
    fn reconnect_never_gives_up_and_backs_off_to_a_cap() {
        let mut inner = RelayClientInner {
            state: RelayClientState::Disconnected,
            server_url: Some("wss://relay.example.test".to_string()),
            ..RelayClientInner::default()
        };
        inner.reconnect_attempts = 10_000;
        assert!(should_auto_reconnect(&inner));

        let delays: Vec<u64> = (0..7).map(|n| reconnect_delay(n).as_secs()).collect();
        assert_eq!(delays, vec![1, 2, 4, 8, 15, 15, 15]);
        assert_eq!(reconnect_delay(u32::MAX).as_secs(), 15);
    }

    #[test]
    fn dead_connection_is_detected_by_silence_or_sleep() {
        assert!(!server_went_silent(Duration::from_secs(30)));
        assert!(server_went_silent(Duration::from_secs(36)));
        assert!(!system_was_asleep(Duration::from_secs(11)));
        assert!(system_was_asleep(Duration::from_secs(31)));
    }

    #[test]
    fn persistence_failure_restores_state_and_never_releases_pairing_commit() {
        let state = crate::state::create_shared_state();
        state.update_config(|config| config.device_name = "before".to_string());
        let mut candidate = state.get_config();
        candidate.device_name = "after".to_string();
        let mut calls = 0;

        let result = commit_config_transaction(&state, candidate, || {
            calls += 1;
            if calls == 1 {
                Err("disk full".to_string())
            } else {
                Ok(())
            }
        });

        let outbound_commit = result.ok().map(|_| WsMessage::PairingCommitServer {
            message_id: "M".repeat(16),
            pairing_session_id: "S".repeat(32),
        });
        assert!(outbound_commit.is_none());
        assert_eq!(calls, 2);
        assert_eq!(state.get_config().device_name, "before");
    }

    #[test]
    fn pairing_completion_requires_exact_pending_session() {
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        let first_session_id = "A".repeat(32);
        let second_session_id = "B".repeat(32);
        remember_pending_pairing(
            &inner,
            "123456".to_string(),
            "private-one".to_string(),
            "public-one".to_string(),
        );
        assert!(bind_pairing_session(&inner, "123456", &first_session_id));
        remember_pending_pairing(
            &inner,
            "654321".to_string(),
            "private-two".to_string(),
            "public-two".to_string(),
        );
        assert!(!bind_pairing_session(&inner, "654321", ""));

        assert!(take_matching_pairing_session(&inner, &first_session_id, "public-two").is_err());
        let matched =
            take_matching_pairing_session(&inner, &first_session_id, "public-one").unwrap();
        assert_eq!(matched.private_key, "private-one");
        assert!(take_matching_pairing_session(&inner, "", "public-two").is_err());
        assert!(take_matching_pairing_session(&inner, &second_session_id, "").is_err());
    }

    #[test]
    fn server_pairing_fields_are_deserialized() {
        let pairing_session_id = "S".repeat(32);
        let message_id = "M".repeat(16);
        let message: ServerMessage = serde_json::from_value(serde_json::json!({
            "type": "pairing_prepare_server",
            "protocolVersion": 2,
            "messageId": message_id,
            "pairingSessionId": pairing_session_id,
            "expiresAt": chrono::Utc::now().timestamp_millis() + 30_000,
            "serverPairingPublicKey": "public-one",
            "client": {
                "deviceId": "phone",
                "deviceName": "Phone",
                "pairingPublicKey": "phone-public",
                "role": "client"
            }
        }))
        .unwrap();
        match message {
            ServerMessage::PairingPrepareServer {
                pairing_session_id,
                server_pairing_public_key,
                ..
            } => {
                assert_eq!(pairing_session_id, "S".repeat(32));
                assert_eq!(server_pairing_public_key, "public-one");
            }
            _ => panic!("unexpected server message"),
        }

        assert!(serde_json::from_value::<ServerMessage>(serde_json::json!({
            "type": "code_registered",
            "code": "123456"
        }))
        .is_err());
        assert!(serde_json::from_value::<ServerMessage>(serde_json::json!({
            "type": "pairing_committed",
            "protocolVersion": 2,
            "messageId": "M".repeat(16),
            "pairingSessionId": "S".repeat(32),
            "client": {
                "deviceId": "phone",
                "deviceName": "Phone",
                "pairingPublicKey": "phone-public",
                "role": "client"
            }
        }))
        .is_err());
    }

    #[test]
    fn desktop_pairing_control_messages_match_the_relay_schema() {
        let commit = serde_json::to_value(WsMessage::PairingCommitServer {
            message_id: "M".repeat(16),
            pairing_session_id: "S".repeat(32),
        })
        .unwrap();
        assert_eq!(commit["type"], "pairing_commit_server");
        assert_eq!(commit["messageId"], "M".repeat(16));
        assert_eq!(commit["pairingSessionId"], "S".repeat(32));

        let abort = serde_json::to_value(WsMessage::PairingAbort {
            message_id: "M".repeat(16),
            pairing_session_id: "S".repeat(32),
            reason_code: "LOCAL_PERSIST_FAILED".to_string(),
        })
        .unwrap();
        assert_eq!(abort["type"], "pairing_abort");
        assert_eq!(abort["reasonCode"], "LOCAL_PERSIST_FAILED");
    }

    #[test]
    fn trust_list_requires_authoritative_pending_pairing_state() {
        assert!(serde_json::from_value::<ServerMessage>(serde_json::json!({
            "type": "trust_list",
            "devices": [],
            "pendingPairings": []
        }))
        .is_ok());
        assert!(serde_json::from_value::<ServerMessage>(serde_json::json!({
            "type": "trust_list",
            "devices": []
        }))
        .is_err());
    }

    fn test_paired_client() -> PairedClient {
        PairedClient {
            device_id: "a".repeat(32),
            device_name: "Phone".to_string(),
            pairing_public_key: "phone-public".to_string(),
            role: "client".to_string(),
        }
    }

    #[test]
    fn pairing_client_validation_prevents_unpersistable_half_pairings() {
        let valid = test_paired_client();
        assert!(is_valid_pairing_client(&valid));

        let mut invalid = valid.clone();
        invalid.device_id = "phone".to_string();
        assert!(!is_valid_pairing_client(&invalid));

        invalid = valid.clone();
        invalid.device_name = "Unknown Device".to_string();
        assert!(!is_valid_pairing_client(&invalid));

        invalid = valid.clone();
        invalid.device_name = "x".repeat(65);
        assert!(!is_valid_pairing_client(&invalid));

        invalid = valid;
        invalid.pairing_public_key = "x".repeat(129);
        assert!(!is_valid_pairing_client(&invalid));
    }

    fn test_precommit(status: PairingPrecommitStatus, expires_at: Instant) -> PairingPrecommit {
        PairingPrecommit {
            message_id: "M".repeat(16),
            pairing_session_id: "S".repeat(32),
            server_pairing_public_key: "server-public".to_string(),
            client: test_paired_client(),
            expires_at_millis: chrono::Utc::now().timestamp_millis() + 30_000,
            expires_at,
            status,
        }
    }

    fn trusted_device(id: &str, name: &str, key_protocol_version: u8) -> TrustedDevice {
        TrustedDevice {
            id: id.to_string(),
            name: name.to_string(),
            last_ip: String::new(),
            last_seen: 0,
            device_type: "client".to_string(),
            paired_at: String::new(),
            encryption_key: None,
            key_protocol_version,
        }
    }

    #[test]
    fn success_requires_a_matching_final_after_commit_attempt_and_is_only_released_once() {
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        let client = test_paired_client();
        insert_pairing_precommit(
            &inner,
            test_precommit(
                PairingPrecommitStatus::Staged,
                Instant::now() + Duration::from_secs(35),
            ),
        )
        .unwrap();

        assert!(validate_confirmed_pairing_precommit(
            &inner,
            PROTOCOL_VERSION,
            &"M".repeat(16),
            &"S".repeat(32),
            "server-public",
            &client,
        )
        .is_err());
        inner
            .write()
            .pairing_precommits
            .get_mut(&"S".repeat(32))
            .unwrap()
            .status = PairingPrecommitStatus::CommitAttempted;
        assert!(validate_confirmed_pairing_precommit(
            &inner,
            PROTOCOL_VERSION,
            &"M".repeat(16),
            &"S".repeat(32),
            "server-public",
            &client,
        )
        .is_ok());
        assert!(mark_pairing_promoted_cleanup_pending(&inner, &"S".repeat(32)).is_some());
        assert!(validate_confirmed_pairing_precommit(
            &inner,
            PROTOCOL_VERSION,
            &"M".repeat(16),
            &"S".repeat(32),
            "server-public",
            &client,
        )
        .is_err());
    }

    #[test]
    fn commit_attempted_timeout_switches_to_authority_without_local_rollback() {
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        insert_pairing_precommit(
            &inner,
            test_precommit(
                PairingPrecommitStatus::CommitAttempted,
                Instant::now() - Duration::from_secs(1),
            ),
        )
        .unwrap();

        let actions = advance_expired_pairing_precommits(&inner, Instant::now());
        assert!(actions.rollback_sessions.is_empty());
        assert!(actions.request_trust_sync);
        assert_eq!(
            inner
                .read()
                .pairing_precommits
                .get(&"S".repeat(32))
                .unwrap()
                .status,
            PairingPrecommitStatus::AwaitingTrustList
        );
        assert!(validate_confirmed_pairing_precommit(
            &inner,
            PROTOCOL_VERSION,
            &"M".repeat(16),
            &"S".repeat(32),
            "server-public",
            &test_paired_client(),
        )
        .is_ok());
    }

    #[test]
    fn only_an_unattempted_staged_transaction_is_eligible_for_local_timeout_cleanup() {
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        insert_pairing_precommit(
            &inner,
            test_precommit(
                PairingPrecommitStatus::Staged,
                Instant::now() - Duration::from_secs(1),
            ),
        )
        .unwrap();

        let actions = advance_expired_pairing_precommits(&inner, Instant::now());
        assert_eq!(actions.rollback_sessions, vec!["S".repeat(32)]);
        assert!(!actions.request_trust_sync);
    }

    #[test]
    fn racing_trust_snapshot_cannot_rollback_a_live_staged_transaction() {
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        insert_pairing_precommit(
            &inner,
            test_precommit(
                PairingPrecommitStatus::Staged,
                Instant::now() + Duration::from_secs(35),
            ),
        )
        .unwrap();
        let pending = PendingTrustPairing {
            message_id: "M".repeat(16),
            pairing_session_id: "S".repeat(32),
            peer_device_id: "a".repeat(32),
            status: "pending".to_string(),
            expires_at: chrono::Utc::now().timestamp_millis() + 30_000,
        };

        assert_eq!(
            pairing_trust_reconciliation_decisions(&inner, &HashSet::new(), &[]),
            vec![("S".repeat(32), PairingTrustDecision::KeepPending)]
        );
        assert_eq!(
            pairing_trust_reconciliation_decisions(
                &inner,
                &HashSet::new(),
                std::slice::from_ref(&pending),
            ),
            vec![("S".repeat(32), PairingTrustDecision::KeepPending)]
        );
    }

    #[test]
    fn staged_transaction_is_safely_discarded_when_restored_after_a_crash() {
        let precommit = test_precommit(
            PairingPrecommitStatus::Staged,
            Instant::now() + Duration::from_secs(35),
        );
        let value = serde_json::to_value(vec![persistent_pairing_precommit(&precommit)]).unwrap();
        let mut restored = decode_persistent_pairing_precommits(Some(value)).unwrap();

        assert_eq!(
            remove_restored_staged_pairing_precommits(&mut restored),
            vec!["S".repeat(32)]
        );
        assert!(restored.is_empty());
    }

    #[test]
    fn durable_pending_round_trip_stays_hidden_after_crash_reload() {
        let precommit = test_precommit(
            PairingPrecommitStatus::CommitAttempted,
            Instant::now() + Duration::from_secs(35),
        );
        let value = serde_json::to_value(vec![persistent_pairing_precommit(&precommit)]).unwrap();
        let restored = decode_persistent_pairing_precommits(Some(value)).unwrap();
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        inner.write().pairing_precommits = restored;

        assert_eq!(
            inner
                .read()
                .pairing_precommits
                .get(&"S".repeat(32))
                .unwrap()
                .status,
            PairingPrecommitStatus::CommitAttempted
        );
        assert!(!AppConfig::default()
            .trusted_devices
            .iter()
            .any(|device| device.id == "a".repeat(32)));
        assert!(unresolved_pairing_device_ids(&inner, &[]).contains(&"a".repeat(32)));
    }

    #[test]
    fn restored_awaiting_transaction_rearms_polling_when_registration_succeeds() {
        let precommit = test_precommit(
            PairingPrecommitStatus::AwaitingTrustList,
            Instant::now() + Duration::from_secs(35),
        );
        let value = serde_json::to_value(vec![persistent_pairing_precommit(&precommit)]).unwrap();
        let restored = decode_persistent_pairing_precommits(Some(value)).unwrap();
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        inner.write().pairing_precommits = restored;

        assert!(has_pairing_precommits(&inner));
        assert_eq!(advance_trust_sync_backoff(2), (2, 4));
        assert_eq!(advance_trust_sync_backoff(4), (4, 8));
        assert_eq!(advance_trust_sync_backoff(8), (8, 10));
        assert_eq!(advance_trust_sync_backoff(10), (10, 10));
    }

    #[test]
    fn stale_pending_metadata_cannot_shadow_a_formal_commit_after_reload() {
        let precommit = test_precommit(
            PairingPrecommitStatus::CommitAttempted,
            Instant::now() + Duration::from_secs(35),
        );
        let value = serde_json::to_value(vec![persistent_pairing_precommit(&precommit)]).unwrap();
        let mut restored = decode_persistent_pairing_precommits(Some(value)).unwrap();
        let mut config = AppConfig::default();
        config.add_trusted_device(trusted_device(&"a".repeat(32), "Phone", PROTOCOL_VERSION));

        assert!(normalize_restored_pairing_precommits(
            &config,
            &HashSet::from(["a".repeat(32)]),
            &mut restored
        ));
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        inner.write().pairing_precommits = restored;
        assert_eq!(
            inner
                .read()
                .pairing_precommits
                .get(&"S".repeat(32))
                .unwrap()
                .status,
            PairingPrecommitStatus::PromotedCleanupPending
        );
        assert!(!unresolved_pairing_device_ids(&inner, &[]).contains(&"a".repeat(32)));
        assert!(config
            .trusted_devices
            .iter()
            .any(|device| device.id == "a".repeat(32)));
    }

    #[test]
    fn promoted_metadata_without_both_formal_parts_returns_to_hidden_reconciliation() {
        let precommit = test_precommit(
            PairingPrecommitStatus::PromotedCleanupPending,
            Instant::now() + Duration::from_secs(35),
        );
        let value = serde_json::to_value(vec![persistent_pairing_precommit(&precommit)]).unwrap();
        let mut restored = decode_persistent_pairing_precommits(Some(value)).unwrap();
        let mut config = AppConfig::default();
        config.add_trusted_device(trusted_device(&"a".repeat(32), "Phone", PROTOCOL_VERSION));

        assert!(normalize_restored_pairing_precommits(
            &config,
            &HashSet::new(),
            &mut restored,
        ));
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        inner.write().pairing_precommits = restored;
        assert_eq!(
            inner
                .read()
                .pairing_precommits
                .get(&"S".repeat(32))
                .unwrap()
                .status,
            PairingPrecommitStatus::AwaitingTrustList
        );
        assert!(unresolved_pairing_device_ids(&inner, &[]).contains(&"a".repeat(32)));
    }

    #[test]
    fn expired_durable_commit_attempt_reconciles_immediately_after_reload() {
        let mut persisted = persistent_pairing_precommit(&test_precommit(
            PairingPrecommitStatus::CommitAttempted,
            Instant::now(),
        ));
        persisted.expires_at = chrono::Utc::now().timestamp_millis() - 1;
        let restored = decode_persistent_pairing_precommits(Some(
            serde_json::to_value(vec![persisted]).unwrap(),
        ))
        .unwrap();
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        inner.write().pairing_precommits = restored;

        let actions = advance_expired_pairing_precommits(&inner, Instant::now());
        assert!(actions.rollback_sessions.is_empty());
        assert!(actions.request_trust_sync);
    }

    #[test]
    fn exact_cancelling_transaction_wins_even_when_devices_already_contains_the_peer() {
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        insert_pairing_precommit(
            &inner,
            test_precommit(
                PairingPrecommitStatus::AwaitingTrustList,
                Instant::now() + Duration::from_secs(35),
            ),
        )
        .unwrap();
        let pending = PendingTrustPairing {
            message_id: "M".repeat(16),
            pairing_session_id: "S".repeat(32),
            peer_device_id: "a".repeat(32),
            status: "cancelling".to_string(),
            expires_at: chrono::Utc::now().timestamp_millis() + 30_000,
        };
        let server_ids = HashSet::from(["a".repeat(32)]);

        assert!(is_valid_pending_trust_pairing(&pending));
        assert_eq!(
            pairing_trust_reconciliation_decisions(
                &inner,
                &server_ids,
                std::slice::from_ref(&pending),
            ),
            vec![("S".repeat(32), PairingTrustDecision::KeepPending)]
        );
        assert!(
            unresolved_pairing_device_ids(&inner, std::slice::from_ref(&pending))
                .contains(&"a".repeat(32))
        );
        assert_eq!(
            pairing_trust_reconciliation_decisions(&inner, &server_ids, &[]),
            vec![("S".repeat(32), PairingTrustDecision::Confirm)]
        );
        assert_eq!(
            pairing_trust_reconciliation_decisions(&inner, &HashSet::new(), &[]),
            vec![("S".repeat(32), PairingTrustDecision::Rollback)]
        );
    }

    #[test]
    fn trust_list_rejects_unknown_pending_status() {
        let mut pending = PendingTrustPairing {
            message_id: "M".repeat(16),
            pairing_session_id: "S".repeat(32),
            peer_device_id: "a".repeat(32),
            status: "pending".to_string(),
            expires_at: chrono::Utc::now().timestamp_millis() + 30_000,
        };
        assert!(is_valid_pending_trust_pairing(&pending));
        pending.status = "unknown".to_string();
        assert!(!is_valid_pending_trust_pairing(&pending));
    }

    #[test]
    fn promotion_config_failure_keeps_pending_and_formal_config_unmodified() {
        let state = crate::state::create_shared_state();
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        insert_pairing_precommit(
            &inner,
            test_precommit(
                PairingPrecommitStatus::AwaitingTrustList,
                Instant::now() + Duration::from_secs(35),
            ),
        )
        .unwrap();
        let mut candidate = state.get_config();
        candidate.add_trusted_device(trusted_device(&"a".repeat(32), "Phone", PROTOCOL_VERSION));
        let mut calls = 0;

        let result = commit_config_transaction(&state, candidate, || {
            calls += 1;
            if calls == 1 {
                Err("disk full".to_string())
            } else {
                Ok(())
            }
        });

        assert!(result.is_err());
        assert!(!state
            .get_config()
            .trusted_devices
            .iter()
            .any(|device| device.id == "a".repeat(32)));
        assert!(inner
            .read()
            .pairing_precommits
            .contains_key(&"S".repeat(32)));
    }

    #[test]
    fn cleanup_is_idempotent_and_never_hides_an_already_promoted_pairing() {
        let mut config = AppConfig::default();
        config.add_trusted_device(trusted_device(&"a".repeat(32), "Phone", PROTOCOL_VERSION));
        let inner = Arc::new(RwLock::new(RelayClientInner::default()));
        insert_pairing_precommit(
            &inner,
            test_precommit(
                PairingPrecommitStatus::CommitAttempted,
                Instant::now() + Duration::from_secs(35),
            ),
        )
        .unwrap();

        assert!(mark_pairing_promoted_cleanup_pending(&inner, &"S".repeat(32)).is_some());
        assert!(mark_pairing_promoted_cleanup_pending(&inner, &"S".repeat(32)).is_some());
        assert!(!unresolved_pairing_device_ids(&inner, &[]).contains(&"a".repeat(32)));
        let stale_pending = PendingTrustPairing {
            message_id: "M".repeat(16),
            pairing_session_id: "S".repeat(32),
            peer_device_id: "a".repeat(32),
            status: "cancelling".to_string(),
            expires_at: chrono::Utc::now().timestamp_millis() + 30_000,
        };
        assert!(!unresolved_pairing_device_ids(&inner, &[stale_pending]).contains(&"a".repeat(32)));
        assert!(config
            .trusted_devices
            .iter()
            .any(|device| device.id == "a".repeat(32)));
        assert_eq!(
            take_pairing_precommit_from_memory(&inner, &"S".repeat(32))
                .unwrap()
                .status,
            PairingPrecommitStatus::PromotedCleanupPending
        );
        assert!(take_pairing_precommit_from_memory(&inner, &"S".repeat(32)).is_none());
        assert!(config
            .trusted_devices
            .iter()
            .any(|device| device.id == "a".repeat(32)));
    }

    #[test]
    fn pending_trust_poll_uses_bounded_exponential_backoff() {
        assert_eq!(advance_trust_sync_backoff(2), (2, 4));
        assert_eq!(advance_trust_sync_backoff(4), (4, 8));
        assert_eq!(advance_trust_sync_backoff(8), (8, 10));
        assert_eq!(advance_trust_sync_backoff(10), (10, 10));
    }

    #[test]
    fn pairing_code_registration_rejects_an_unstarted_client() {
        let client = RelayClient::new();
        assert_eq!(
            client.register_pairing_code("123456".to_string()),
            Err("中继客户端尚未启动".to_string())
        );
    }
}
