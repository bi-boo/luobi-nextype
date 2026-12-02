// ============================================================
// 全局快捷键管理器
// ============================================================

use parking_lot::RwLock;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::services::relay_client::WsMessage;

/// 防抖间隔（毫秒），与 Electron 版本一致
const DEBOUNCE_MS: u128 = 500;

/// 心跳间隔（毫秒）
const HEARTBEAT_INTERVAL_MS: u64 = 500;

/// 全局心跳停止标志
static HEARTBEAT_ACTIVE: AtomicBool = AtomicBool::new(false);

/// 每次启动或停止长按都会递增代次，确保旧的心跳任务不会在下一次长按中复活。
static HEARTBEAT_GENERATION: AtomicU32 = AtomicU32::new(0);

#[derive(Clone, Copy)]
enum LongpressShortcutEvent {
    Pressed,
    Released,
}

/// 快捷键管理器
pub struct HotkeyManager {
    /// 已注册的快捷键映射 (action -> accelerator)
    registered: Arc<RwLock<HashMap<String, String>>>,
    /// 上次触发时间（用于防抖）
    last_trigger_time: Arc<RwLock<HashMap<String, Instant>>>,
    /// 应用句柄
    app_handle: AppHandle,
}

impl HotkeyManager {
    /// 创建新的快捷键管理器
    pub fn new(app_handle: AppHandle) -> Self {
        Self {
            registered: Arc::new(RwLock::new(HashMap::new())),
            last_trigger_time: Arc::new(RwLock::new(HashMap::new())),
            app_handle,
        }
    }

    /// 注册单个快捷键
    pub fn register(&self, action: String, accelerator: String) -> Result<(), String> {
        // 先注销旧的快捷键（如果存在）
        self.unregister(&action)?;

        if accelerator.is_empty() {
            return Ok(());
        }

        // 不含 Fn 的快捷键走原有 tauri-plugin-global-shortcut
        let shortcut: Shortcut = accelerator
            .parse()
            .map_err(|e| format!("无效的快捷键格式: {}", e))?;

        let action_clone = action.clone();
        let app_handle = self.app_handle.clone();
        let last_trigger = self.last_trigger_time.clone();
        let longpress_active = Arc::new(AtomicBool::new(false));
        let longpress_dispatch = if action == "longpress" {
            let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
            let worker_app = self.app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let mut pressed = false;
                while let Some(event) = receiver.recv().await {
                    let result = match event {
                        LongpressShortcutEvent::Pressed => {
                            pressed = true;
                            handle_hotkey_press(&worker_app, "longpress").await
                        }
                        LongpressShortcutEvent::Released => {
                            let result = handle_hotkey_release(&worker_app, "longpress").await;
                            pressed = false;
                            result
                        }
                    };
                    if let Err(error) = result {
                        tracing::error!("❌ 处理长按快捷键事件失败: {}", error);
                    }
                }
                if pressed {
                    if let Err(error) = handle_hotkey_release(&worker_app, "longpress").await {
                        tracing::error!("❌ 注销快捷键时释放长按失败: {}", error);
                    }
                }
            });
            Some(sender)
        } else {
            None
        };

        // 注册快捷键
        self.app_handle
            .global_shortcut()
            .on_shortcut(shortcut, move |_app, _shortcut, event| {
                if event.state == ShortcutState::Released {
                    if action_clone == "longpress" && longpress_active.swap(false, Ordering::SeqCst)
                    {
                        if let Some(dispatch) = &longpress_dispatch {
                            if let Err(error) = dispatch.try_send(LongpressShortcutEvent::Released)
                            {
                                tracing::error!("❌ 长按释放事件入队失败: {}", error);
                            }
                        }
                    }
                    return;
                }

                // Windows 可能对按住的全局快捷键重复上报 Pressed；一次物理按压只入队一次。
                if action_clone == "longpress" && longpress_active.load(Ordering::SeqCst) {
                    return;
                }

                // 防抖检查（500ms，与 Electron 对齐）
                {
                    let mut times = last_trigger.write();
                    let now = Instant::now();
                    if let Some(last) = times.get(&action_clone) {
                        if now.duration_since(*last).as_millis() < DEBOUNCE_MS {
                            tracing::debug!("⏳ 快捷键 {} 防抖中，忽略", action_clone);
                            return;
                        }
                    }
                    times.insert(action_clone.clone(), now);
                }

                if action_clone == "longpress" {
                    longpress_active.store(true, Ordering::SeqCst);
                }

                tracing::info!("🔔 快捷键触发: {}", action_clone);

                // 触发事件到前端
                let _ = app_handle.emit("hotkey_triggered", &action_clone);

                // 长按按下/释放必须经同一有界队列串行，避免异步任务重排后心跳卡住。
                if let Some(dispatch) = &longpress_dispatch {
                    if let Err(error) = dispatch.try_send(LongpressShortcutEvent::Pressed) {
                        longpress_active.store(false, Ordering::SeqCst);
                        tracing::error!("❌ 长按按下事件入队失败: {}", error);
                    }
                } else {
                    let app_handle_inner = app_handle.clone();
                    let action_inner = action_clone.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(e) = handle_hotkey_press(&app_handle_inner, &action_inner).await
                        {
                            tracing::error!("❌ 处理快捷键动作失败: {}", e);
                        }
                    });
                }
            })
            .map_err(|e| format!("注册快捷键失败: {}", e))?;

        // 记录已注册的快捷键
        self.registered
            .write()
            .insert(action.clone(), accelerator.clone());

        tracing::info!("✅ 快捷键注册成功: {} -> {}", action, accelerator);
        Ok(())
    }

    /// 注销单个快捷键
    pub fn unregister(&self, action: &str) -> Result<(), String> {
        let mut registered = self.registered.write();

        if let Some(accelerator) = registered.get(action).cloned() {
            // 走原有逻辑
            if let Ok(shortcut) = accelerator.parse::<Shortcut>() {
                self.app_handle
                    .global_shortcut()
                    .unregister(shortcut)
                    .map_err(|e| format!("注销快捷键失败: {}", e))?;

                tracing::info!("🗑️ 快捷键已注销: {} ({})", action, accelerator);
            }

            registered.remove(action);
        }

        Ok(())
    }

    /// 注销所有快捷键
    pub fn unregister_all(&self) -> Result<(), String> {
        let registered = self.registered.read().clone();

        for action in registered.keys() {
            self.unregister(action)?;
        }

        Ok(())
    }

    /// 批量注册快捷键
    pub fn register_all(&self, hotkeys: HashMap<String, String>) -> Result<(), String> {
        // 先注销所有旧的快捷键
        self.unregister_all()?;

        // 注册新的快捷键
        for (action, accelerator) in hotkeys {
            if !accelerator.is_empty() {
                self.register(action, accelerator)?;
            }
        }

        Ok(())
    }

    /// 获取已注册的快捷键列表
    pub fn get_registered(&self) -> HashMap<String, String> {
        self.registered.read().clone()
    }

    pub fn start_recording(&self) -> Result<(), String> {
        Ok(())
    }

    pub fn stop_recording(&self) -> Result<(), String> {
        Ok(())
    }
}

/// 处理快捷键按下后的动作分发
async fn handle_hotkey_press(app: &AppHandle, action: &str) -> Result<(), String> {
    use crate::commands::relay::SharedRelayClient;
    use crate::state::SharedAppState;
    let state = app.state::<SharedAppState>();
    let relay_client = app.state::<SharedRelayClient>();
    let config = state.get_config();

    let online_clients = relay_client.read().get_online_clients();
    if online_clients.is_empty() {
        tracing::warn!("[快捷键操作] ⚠️ 指令发送失败：未发现任何已连接的设备");
        return Ok(());
    }

    for target_id in online_clients {
        let mut data = serde_json::json!({
            "type": "command",
            "action": action
        });

        // 如果是点击或长按指令，需要匹配坐标
        if action == "tap" || action == "longpress" {
            // 检查设备平台，iOS 设备跳过模拟点击
            if let Some(platform) = relay_client.read().get_device_platform(&target_id) {
                if platform == "ios" {
                    tracing::info!("跳过 iOS 设备 {} 的模拟点击指令", target_id);
                    continue;
                }
            }

            let coordinates = if action == "longpress" {
                &config.longpress_coordinates
            } else {
                &config.tap_coordinates
            };
            let session = relay_client.read().get_device_session(&target_id);
            if let Some(coords) = match_coordinates(coordinates, session.as_ref()) {
                // longpress 改发 touch_down（实时长按模式）
                let send_action = if action == "longpress" {
                    "touch_down"
                } else {
                    action
                };
                data = serde_json::json!({
                    "type": "command",
                    "action": send_action,
                    "x": coords.0,
                    "y": coords.1
                });
            } else {
                tracing::warn!(
                    "[快捷键操作] ⚠️ 设备 {} 的当前显示尺寸没有匹配的点击坐标配置",
                    target_id
                );
                continue;
            }
        }

        let msg = WsMessage::Relay {
            to: target_id.clone(),
            data,
        };

        if let Err(e) = relay_client.read().send(msg) {
            tracing::error!("向设备 {} 发送指令失败: {}", target_id, e);
        } else {
            tracing::info!("📤 指令 {} 已成功发送至设备 {}", action, target_id);
        }
    }

    // 如果是 longpress，启动心跳任务
    if action == "longpress" {
        HEARTBEAT_ACTIVE.store(false, Ordering::SeqCst);
        let generation = HEARTBEAT_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
        HEARTBEAT_ACTIVE.store(true, Ordering::SeqCst);
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            tracing::info!("💓 心跳任务启动 (gen={})", generation);
            while HEARTBEAT_ACTIVE.load(Ordering::SeqCst)
                && HEARTBEAT_GENERATION.load(Ordering::SeqCst) == generation
            {
                tokio::time::sleep(tokio::time::Duration::from_millis(HEARTBEAT_INTERVAL_MS)).await;
                if !HEARTBEAT_ACTIVE.load(Ordering::SeqCst)
                    || HEARTBEAT_GENERATION.load(Ordering::SeqCst) != generation
                {
                    break;
                }
                if let Err(e) = send_heartbeat(&app_clone).await {
                    tracing::error!("❌ 发送心跳失败: {}", e);
                }
            }
            tracing::info!("💓 心跳任务停止 (gen={})", generation);
        });
    }

    Ok(())
}

/// 处理长按快捷键释放后的动作分发（发送 touch_up）
async fn handle_hotkey_release(app: &AppHandle, action: &str) -> Result<(), String> {
    if action != "longpress" {
        return Ok(());
    }

    // 停止心跳任务
    HEARTBEAT_ACTIVE.store(false, Ordering::SeqCst);
    HEARTBEAT_GENERATION.fetch_add(1, Ordering::SeqCst);

    use crate::commands::relay::SharedRelayClient;
    use crate::state::SharedAppState;

    let state = app.state::<SharedAppState>();
    let relay_client = app.state::<SharedRelayClient>();

    let online_clients = relay_client.read().get_online_clients();
    if online_clients.is_empty() {
        return Ok(());
    }

    let config = state.get_config();

    for target_id in online_clients {
        let session = relay_client.read().get_device_session(&target_id);
        if let Some(coords) = match_coordinates(&config.longpress_coordinates, session.as_ref()) {
            let data = serde_json::json!({
                "type": "command",
                "action": "touch_up",
                "x": coords.0,
                "y": coords.1
            });

            let msg = WsMessage::Relay {
                to: target_id.clone(),
                data,
            };

            if let Err(e) = relay_client.read().send(msg) {
                tracing::error!("向设备 {} 发送 touch_up 失败: {}", target_id, e);
            } else {
                tracing::info!("📤 touch_up 已成功发送至设备 {}", target_id);
            }
        }
    }

    // 如果开启了自动插入，延时后发送 insert
    if config.longpress_auto_insert {
        let app_clone = app.clone();
        let delay = config.longpress_auto_insert_delay;
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(tokio::time::Duration::from_millis(delay)).await;
            tracing::info!("🔄 longpress 自动插入 (延时 {}ms)", delay);
            if let Err(e) = send_insert_command(&app_clone).await {
                tracing::error!("❌ 自动插入失败: {}", e);
            }
        });
    }

    Ok(())
}

/// 发送长按心跳
async fn send_heartbeat(app: &AppHandle) -> Result<(), String> {
    use crate::commands::relay::SharedRelayClient;
    use crate::state::SharedAppState;

    let state = app.state::<SharedAppState>();
    let relay_client = app.state::<SharedRelayClient>();

    let online_clients = relay_client.read().get_online_clients();
    if online_clients.is_empty() {
        return Ok(());
    }

    let config = state.get_config();

    for target_id in online_clients {
        // 检查设备平台，iOS 设备跳过模拟点击
        if let Some(platform) = relay_client.read().get_device_platform(&target_id) {
            if platform == "ios" {
                continue;
            }
        }

        let session = relay_client.read().get_device_session(&target_id);
        if let Some(coords) = match_coordinates(&config.longpress_coordinates, session.as_ref()) {
            let data = serde_json::json!({
                "type": "command",
                "action": "touch_heartbeat",
                "x": coords.0,
                "y": coords.1
            });

            let msg = WsMessage::Relay {
                to: target_id.clone(),
                data,
            };

            if let Err(e) = relay_client.read().send(msg) {
                tracing::error!("向设备 {} 发送心跳失败: {}", target_id, e);
            }
        }
    }

    Ok(())
}

/// 发送插入指令
async fn send_insert_command(app: &AppHandle) -> Result<(), String> {
    use crate::commands::relay::SharedRelayClient;
    let relay_client = app.state::<SharedRelayClient>();

    let online_clients = relay_client.read().get_online_clients();
    if online_clients.is_empty() {
        return Ok(());
    }

    for target_id in online_clients {
        let data = serde_json::json!({
            "type": "command",
            "action": "insert"
        });

        let msg = WsMessage::Relay {
            to: target_id.clone(),
            data,
        };

        if let Err(e) = relay_client.read().send(msg) {
            tracing::error!("向设备 {} 发送 insert 失败: {}", target_id, e);
        } else {
            tracing::info!("📤 insert 已成功发送至设备 {}", target_id);
        }
    }

    Ok(())
}

/// 匹配点击坐标
fn match_coordinates(
    coordinates: &serde_json::Value,
    session: Option<&crate::services::relay_client::DeviceSession>,
) -> Option<(i32, i32)> {
    let config_list = if let Some(arr) = coordinates.as_array() {
        arr.clone()
    } else if let Some(obj) = coordinates.as_object() {
        let mut list = Vec::new();
        if let Some(f) = obj.get("folded") {
            list.push(f.clone());
        }
        if let Some(u) = obj.get("unfolded") {
            list.push(u.clone());
        }
        list
    } else {
        return None;
    };

    if config_list.is_empty() {
        return None;
    }

    // 如果没有设备会话信息（说明还没收到上报），使用第一个配置
    let (width, height) = match session {
        Some(s) => (s.screen_width as f64, s.screen_height as f64),
        None => {
            let first = &config_list[0];
            return Some((
                first.get("x")?.as_i64()? as i32,
                first.get("y")?.as_i64()? as i32,
            ));
        }
    };

    // 1. 精确匹配
    for config in &config_list {
        let cw = config.get("width")?.as_f64()?;
        let ch = config.get("height")?.as_f64()?;
        if (cw - width).abs() < 1.0 && (ch - height).abs() < 1.0 {
            return Some((
                config.get("x")?.as_i64()? as i32,
                config.get("y")?.as_i64()? as i32,
            ));
        }
    }

    // 2. 比例匹配
    let ratio = width / height;
    let mut best_match = None;
    let mut min_diff = f64::MAX;

    for config in &config_list {
        let cw = config.get("width")?.as_f64()?;
        let ch = config.get("height")?.as_f64()?;
        let cratio = cw / ch;
        let diff = (ratio - cratio).abs();

        if diff < 0.1 && diff < min_diff {
            min_diff = diff;
            best_match = Some(config);
        }
    }

    if let Some(config) = best_match {
        return Some((
            config.get("x")?.as_i64()? as i32,
            config.get("y")?.as_i64()? as i32,
        ));
    }

    // 3. 兜底匹配
    let first = &config_list[0];
    Some((
        first.get("x")?.as_i64()? as i32,
        first.get("y")?.as_i64()? as i32,
    ))
}
