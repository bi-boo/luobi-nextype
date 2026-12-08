// ============================================================
// 剪贴板和键盘自动化服务
// ============================================================

use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter};
use tauri_plugin_clipboard_manager::ClipboardExt;

/// 缓存：CGEventTap 完整验证通过后置 true，避免每次粘贴都创建/销毁临时 tap
static ACCESSIBILITY_VERIFIED: AtomicBool = AtomicBool::new(false);

/// 串行处理“写入剪贴板 → 模拟按键 → 可选清空”的完整动作链。
/// 否则两个并发消息会相互覆盖剪贴板，旧任务的延迟清空也可能清掉新内容。
static CLIPBOARD_ACTION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 剪贴板动作失败的原因。`code` 会随失败回执发给手机端，用于显示对应提示。
#[derive(Debug)]
pub struct ClipboardActionError {
    pub code: &'static str,
    pub message: String,
}

impl ClipboardActionError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ClipboardActionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// 粘贴完成后等待目标应用读完剪贴板，再清空或恢复。
const CLIPBOARD_RELEASE_DELAY: std::time::Duration = std::time::Duration::from_millis(200);

/// 检查是否有 Accessibility 权限
///
/// 不能只依赖 AXIsProcessTrusted()：覆盖安装后旧的 TCC 条目仍存在，
/// AXIsProcessTrusted() 返回 true，但二进制签名已变，实际操作会失败。
/// 因此首次调用时用 CGEventTap 创建做真实验证——系统在此处校验代码签名。
/// 验证通过后缓存结果，后续调用只做轻量 AXIsProcessTrusted() 检查。
pub fn has_accessibility_permission() -> bool {
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }

    // 快速检查：TCC 数据库无条目则直接返回 false
    if !unsafe { AXIsProcessTrusted() } {
        ACCESSIBILITY_VERIFIED.store(false, Ordering::Relaxed);
        return false;
    }

    // 已通过完整验证 → 直接返回，跳过 CGEventTap 创建/销毁
    if ACCESSIBILITY_VERIFIED.load(Ordering::Relaxed) {
        return true;
    }

    // 首次验证：尝试创建一个只读 CGEventTap（无副作用，立即释放）
    // 覆盖安装后旧条目的二进制签名不匹配，此处会返回 NULL
    use core_graphics::event::{
        CGEventTap, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement, CGEventType,
    };

    let tap = CGEventTap::new(
        CGEventTapLocation::Session,
        CGEventTapPlacement::HeadInsertEventTap,
        CGEventTapOptions::ListenOnly,
        vec![CGEventType::KeyDown],
        |_proxy, _type, event| Some(event.clone()),
    );

    let ok = tap.is_ok();
    if ok {
        ACCESSIBILITY_VERIFIED.store(true, Ordering::Relaxed);
    }
    ok
}

/// 重置 accessibility 权限缓存（粘贴失败时调用，强制下次重新验证）
pub fn reset_accessibility_cache() {
    ACCESSIBILITY_VERIFIED.store(false, Ordering::Relaxed);
}

/// 通过 AXIsProcessTrustedWithOptions(prompt: true) 触发系统添加当前进程到辅助功能列表
/// 必须从 app 进程内直接调用（FFI），不能通过 osascript——否则添加的是 osascript 进程
fn prompt_accessibility_permission() {
    use core_foundation::base::TCFType;
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::CFString;

    extern "C" {
        fn AXIsProcessTrustedWithOptions(options: core_foundation::base::CFTypeRef) -> bool;
    }

    let key = CFString::new("AXTrustedCheckOptionPrompt");
    let value = CFBoolean::true_value();
    let opts = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), value.as_CFType())]);

    unsafe {
        AXIsProcessTrustedWithOptions(opts.as_concrete_TypeRef() as _);
    }
}

/// 请求 Accessibility 权限（触发系统提示）
pub fn request_accessibility_permission() -> bool {
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }

    if unsafe { AXIsProcessTrusted() } {
        return true;
    }

    prompt_accessibility_permission();
    false
}

/// 打开系统辅助功能设置
pub fn open_accessibility_settings() -> Result<(), String> {
    Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        .spawn()
        .map_err(|e| e.to_string())?;

    tracing::info!("📖 已打开系统设置");
    Ok(())
}

/// 执行粘贴操作 (Cmd+V)
pub async fn paste() -> Result<bool, String> {
    if !has_accessibility_permission() {
        tracing::warn!("[本地处理] ⚠️ 缺少辅助功能权限，无法执行自动粘贴，请在系统设置中授予权限");
        return Ok(false);
    }

    let script = r#"
        tell application "System Events"
            keystroke "v" using command down
        end tell
    "#;

    let result = Command::new("osascript")
        .arg("-e")
        .arg(script)
        .output()
        .map_err(|e| e.to_string())?;

    if result.status.success() {
        tracing::info!("[本地处理] ⌨️ 正在执行自动粘贴 (模拟按下 Cmd+V)");
        Ok(true)
    } else {
        let stderr = String::from_utf8_lossy(&result.stderr);
        tracing::error!("[本地] ❌ 粘贴失败: {}", stderr);
        Ok(false)
    }
}

/// 执行粘贴+回车操作
pub async fn paste_and_enter() -> Result<bool, String> {
    // 先粘贴
    let paste_success = paste().await?;
    if !paste_success {
        return Ok(false);
    }

    // 延迟 300ms 后按回车
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    let script = r#"
        tell application "System Events"
            keystroke return
        end tell
    "#;

    let result = Command::new("osascript")
        .arg("-e")
        .arg(script)
        .output()
        .map_err(|e| e.to_string())?;

    if result.status.success() {
        tracing::info!("[本地处理] ⌨️ 正在模拟按下回车键 (Enter)");
        Ok(true)
    } else {
        let stderr = String::from_utf8_lossy(&result.stderr);
        tracing::error!("[本地] ❌ 回车失败: {}", stderr);
        Ok(false)
    }
}

/// 写入剪贴板
pub fn write_clipboard(app: &AppHandle, text: &str) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|e| e.to_string())?;

    tracing::debug!("[剪贴板] 已写入文本 ({} 字符)", text.len());
    Ok(())
}

/// 读取剪贴板
pub fn read_clipboard(app: &AppHandle) -> Result<String, String> {
    app.clipboard().read_text().map_err(|e| e.to_string())
}

fn validate_action_result(action: &str, executed: bool) -> Result<(), ClipboardActionError> {
    match action {
        "copy" if executed => Ok(()),
        "paste" | "paste-enter" | "paste_enter" if executed => Ok(()),
        "paste" | "paste-enter" | "paste_enter" => Err(ClipboardActionError::new(
            "PASTE_FAILED",
            "电脑端未能完成粘贴操作",
        )),
        "copy" => Err(ClipboardActionError::new(
            "PASTE_FAILED",
            "电脑端未能写入剪贴板",
        )),
        _ => Err(ClipboardActionError::new(
            "UNSUPPORTED_ACTION",
            format!("不支持的剪贴板操作: {action}"),
        )),
    }
}

/// 粘贴成功后在后台清空剪贴板：原剪贴板是文本时恢复原文本，否则写入空串。
/// 持有动作锁直到完成，下一条消息不会与这次清理交错。
fn release_clipboard_later(
    app: &AppHandle,
    previous_text: Option<String>,
    action_guard: tokio::sync::MutexGuard<'static, ()>,
) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _action_guard = action_guard;
        tokio::time::sleep(CLIPBOARD_RELEASE_DELAY).await;
        let restored = previous_text.is_some();
        match write_clipboard(&app, previous_text.as_deref().unwrap_or("")) {
            Ok(()) if restored => tracing::info!("[本地处理] 已恢复粘贴前的剪贴板文本"),
            Ok(()) => tracing::info!("[本地处理] 已清空剪贴板"),
            Err(e) => tracing::error!("[本地处理] ❌ 清空剪贴板失败: {}", e),
        }
    });
}

/// 处理接收到的剪贴板内容
pub async fn handle_clipboard_content(
    app: &AppHandle,
    content: &str,
    action: &str,
) -> Result<(), ClipboardActionError> {
    use crate::state::SharedAppState;
    use tauri::Manager;

    let action_guard = CLIPBOARD_ACTION_LOCK.lock().await;
    let state = app.state::<SharedAppState>();
    let config = state.get_config();

    if !matches!(action, "copy" | "paste" | "paste-enter" | "paste_enter") {
        return Err(ClipboardActionError::new(
            "UNSUPPORTED_ACTION",
            format!("不支持的剪贴板操作: {action}"),
        ));
    }
    let release_after_paste = config.clear_after_paste && action != "copy";
    // 读取失败说明原剪贴板不是文本（图片、文件等），这类内容无法恢复
    let previous_text = if release_after_paste {
        read_clipboard(app).ok()
    } else {
        None
    };

    // 处理后缀
    let mut final_content = content.to_string();
    match action {
        "paste" => {
            if !config.btn1_suffix.is_empty() {
                final_content.push_str(&config.btn1_suffix);
            }
        }
        "paste-enter" | "paste_enter" => {
            if !config.btn2_suffix.is_empty() {
                final_content.push_str(&config.btn2_suffix);
            }
        }
        "copy" => {}
        _ => unreachable!("action was validated above"),
    }

    if let Some(result) = crate::utils::e2e::sink_clipboard(&final_content, action) {
        return result.map_err(|code| ClipboardActionError::new(code, "测试模式：模拟粘贴失败"));
    }

    // 写入剪贴板
    write_clipboard(app, &final_content)
        .map_err(|e| ClipboardActionError::new("PASTE_FAILED", e))?;

    let paste_error = |e: String| ClipboardActionError::new("PASTE_FAILED", e);
    let mut execute_success = false;
    match action {
        "copy" => {
            // 仅复制，不执行其他操作
            tracing::info!("[本地处理] 📋 文本已复制到剪贴板");
            execute_success = true;
        }
        "paste" => {
            // 复制并粘贴
            if paste().await.map_err(paste_error)? {
                execute_success = true;
            }
        }
        "paste-enter" | "paste_enter" => {
            // 复制、粘贴并回车
            if paste_and_enter().await.map_err(paste_error)? {
                execute_success = true;
            }
        }
        _ => unreachable!("action was validated above"),
    }

    // 粘贴失败 → 重置权限缓存，下次重新做完整验证
    if !execute_success && action != "copy" {
        reset_accessibility_cache();
        if !has_accessibility_permission() {
            tracing::info!("粘贴因缺少辅助功能权限失败，打开偏好设置引导授权");
            let _ = crate::services::tray::create_preferences_window(app, Some("devices"));
            return Err(ClipboardActionError::new(
                "ACCESSIBILITY_DENIED",
                "电脑端未开启辅助功能权限",
            ));
        }
    }
    validate_action_result(action, execute_success)?;

    // 记录统计数据（与 Electron 的 stats.recordPaste 对齐）
    if execute_success
        && (action == "paste"
            || action == "paste-enter"
            || action == "paste_enter"
            || action == "copy")
    {
        let char_count = content.chars().count();
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            use tauri_plugin_store::StoreExt;
            match app_clone.store("stats.json") {
                Ok(store) => {
                    let mut stats: crate::services::stats::Statistics = store
                        .get("stats")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default();

                    stats.check_and_reset_daily();
                    stats.record_paste(char_count);

                    if let Ok(value) = serde_json::to_value(&stats) {
                        store.set("stats", value);
                        let _ = store.save();
                    }

                    let _ = app_clone.emit("stats_updated", &stats);
                    tracing::info!("[本地处理] 📈 使用量统计更新: +{} 字符", char_count);
                }
                Err(e) => {
                    tracing::error!("[统计] ❌ 打开统计存储失败: {}", e);
                }
            }
        });
    }

    if release_after_paste {
        release_clipboard_later(app, previous_text, action_guard);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::validate_action_result;

    #[test]
    fn final_ack_is_allowed_only_after_real_action_success() {
        assert!(validate_action_result("copy", true).is_ok());
        assert!(validate_action_result("paste", true).is_ok());
        assert!(validate_action_result("paste-enter", true).is_ok());
        assert!(validate_action_result("paste", false).is_err());
        assert!(validate_action_result("paste-enter", false).is_err());
        assert!(validate_action_result("unknown", true).is_err());
    }
}
