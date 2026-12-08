// ============================================================
// 剪贴板和键盘自动化服务 (Windows)
// ============================================================

use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_clipboard_manager::ClipboardExt;

/// 串行处理“写入剪贴板 → 模拟按键 → 可选清空”的完整动作链，
/// 避免并发消息覆盖内容或由旧动作清空新内容。
static CLIPBOARD_ACTION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(target_os = "windows")]
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VK_CONTROL, VK_RETURN,
    VK_V,
};

/// 检查是否有 Accessibility 权限 (Windows 不需要特殊权限)
pub fn has_accessibility_permission() -> bool {
    // Windows 不需要特殊的辅助功能权限
    true
}

/// 请求 Accessibility 权限 (Windows 不需要)
pub fn request_accessibility_permission() -> bool {
    true
}

/// 打开系统辅助功能设置 (Windows 占位)
pub fn open_accessibility_settings() -> Result<(), String> {
    // Windows 不需要特殊权限，这里不做任何操作
    Ok(())
}

#[cfg(target_os = "windows")]
fn send_key_combination(vk_codes: &[u16]) -> Result<(), String> {
    unsafe {
        let mut inputs = Vec::new();

        // 按下所有键
        for &vk in vk_codes {
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY(vk),
                        wScan: 0,
                        dwFlags: windows::Win32::UI::Input::KeyboardAndMouse::KEYBD_EVENT_FLAGS(0),
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }

        // 释放所有键（逆序）
        for &vk in vk_codes.iter().rev() {
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY(vk),
                        wScan: 0,
                        dwFlags: KEYEVENTF_KEYUP,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }

        let result = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);

        if result == inputs.len() as u32 {
            Ok(())
        } else {
            Err("Failed to send input".to_string())
        }
    }
}

#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
fn send_key_combination(_vk_codes: &[u16]) -> Result<(), String> {
    Err("Not implemented for this platform".to_string())
}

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

/// 执行粘贴操作 (Ctrl+V)
pub async fn paste() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        send_key_combination(&[VK_CONTROL.0, VK_V.0])?;
        tracing::info!("[本地处理] ⌨️ 正在执行自动粘贴 (模拟按下 Ctrl+V)");
        Ok(true)
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err("Not implemented for this platform".to_string())
    }
}

/// 执行粘贴+回车操作
pub async fn paste_and_enter() -> Result<bool, String> {
    // 先粘贴
    let paste_success = paste().await?;
    if !paste_success {
        return Ok(false);
    }

    // 等待 300ms 后按回车（与 Mac 端对齐）
    tokio::time::sleep(Duration::from_millis(300)).await;

    #[cfg(target_os = "windows")]
    {
        send_key_combination(&[VK_RETURN.0])?;
        tracing::info!("[本地处理] ⏎ 正在执行回车");
        Ok(true)
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err("Not implemented for this platform".to_string())
    }
}

/// 写入剪贴板
pub fn write_clipboard(app: &AppHandle, text: &str) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|e| e.to_string())?;
    tracing::info!("[本地处理] 📋 已写入剪贴板: {} 字符", text.len());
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

/// 处理剪贴板内容（核心业务逻辑）
pub async fn handle_clipboard_content(
    app: &AppHandle,
    content: &str,
    action: &str,
) -> Result<(), ClipboardActionError> {
    use crate::state::SharedAppState;
    use tauri::Manager;

    let action_guard = CLIPBOARD_ACTION_LOCK.lock().await;
    let config = app.state::<SharedAppState>().get_config();
    let (btn1_suffix, btn2_suffix, clear_after_paste) = (
        config.btn1_suffix.as_str(),
        config.btn2_suffix.as_str(),
        config.clear_after_paste,
    );

    if !matches!(action, "copy" | "paste" | "paste-enter" | "paste_enter") {
        return Err(ClipboardActionError::new(
            "UNSUPPORTED_ACTION",
            format!("不支持的剪贴板操作: {action}"),
        ));
    }
    let release_after_paste = clear_after_paste && action != "copy";
    // 读取失败说明原剪贴板不是文本（图片、文件等），这类内容无法恢复
    let previous_text = if release_after_paste {
        read_clipboard(app).ok()
    } else {
        None
    };

    // 根据 action 追加后缀
    let final_content = match action {
        "paste" => format!("{}{}", content, btn1_suffix),
        "paste-enter" | "paste_enter" => format!("{}{}", content, btn2_suffix),
        "copy" => content.to_string(),
        _ => unreachable!("action was validated above"),
    };

    if let Some(result) = crate::utils::e2e::sink_clipboard(&final_content, action) {
        return result.map_err(|code| ClipboardActionError::new(code, "测试模式：模拟粘贴失败"));
    }

    // 写入剪贴板
    write_clipboard(app, &final_content)
        .map_err(|e| ClipboardActionError::new("PASTE_FAILED", e))?;

    // 执行对应操作
    let paste_error = |e: String| ClipboardActionError::new("PASTE_FAILED", e);
    let execute_success = match action {
        "paste" => paste().await.map_err(paste_error)?,
        "paste-enter" | "paste_enter" => paste_and_enter().await.map_err(paste_error)?,
        "copy" => {
            tracing::info!("[本地处理] 📋 仅复制到剪贴板，不执行粘贴");
            true
        }
        _ => unreachable!("action was validated above"),
    };
    validate_action_result(action, execute_success)?;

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
