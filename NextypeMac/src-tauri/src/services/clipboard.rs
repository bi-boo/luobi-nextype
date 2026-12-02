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

    // 等待 100ms 确保剪贴板写入完成（与 Electron 对齐）
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;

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

fn validate_action_result(action: &str, executed: bool) -> Result<(), String> {
    match action {
        "copy" if executed => Ok(()),
        "paste" | "paste-enter" | "paste_enter" if executed => Ok(()),
        "paste" | "paste-enter" | "paste_enter" => Err("电脑端未能完成粘贴操作".to_string()),
        "copy" => Err("电脑端未能写入剪贴板".to_string()),
        _ => Err(format!("不支持的剪贴板操作: {action}")),
    }
}

/// 处理接收到的剪贴板内容
pub async fn handle_clipboard_content(
    app: &AppHandle,
    content: &str,
    action: &str,
) -> Result<(), String> {
    use crate::state::SharedAppState;
    use tauri::Manager;

    let _action_guard = CLIPBOARD_ACTION_LOCK.lock().await;
    let state = app.state::<SharedAppState>();
    let config = state.get_config();

    if !matches!(action, "copy" | "paste" | "paste-enter" | "paste_enter") {
        return Err(format!("不支持的剪贴板操作: {action}"));
    }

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

    // 写入剪贴板
    write_clipboard(app, &final_content)?;

    let mut execute_success = false;
    match action {
        "copy" => {
            // 仅复制，不执行其他操作
            tracing::info!("[本地处理] 📋 文本已复制到剪贴板");
            execute_success = true;
        }
        "paste" => {
            // 复制并粘贴
            if paste().await? {
                execute_success = true;
            }
        }
        "paste-enter" | "paste_enter" => {
            // 复制、粘贴并回车
            if paste_and_enter().await? {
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

    // 粘贴后自动清空
    if execute_success
        && config.clear_after_paste
        && (action == "paste" || action == "paste-enter" || action == "paste_enter")
    {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        if let Err(e) = write_clipboard(app, "") {
            tracing::error!("[本地处理] ❌ 自动清空剪贴板失败: {}", e);
        } else {
            tracing::info!("[本地处理] 🗑️ 为保护隐私，剪贴板内容已自动清空");
        }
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
