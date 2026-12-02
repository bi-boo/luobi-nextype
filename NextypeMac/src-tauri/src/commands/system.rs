// ============================================================
// 系统权限与设置 Commands
// ============================================================

use std::path::{Path, PathBuf};
use tauri::Manager;

// 注意: has_accessibility_permission 和 open_accessibility_settings
// 已在 clipboard.rs 中实现，这里不再重复

/// 获取开机启动状态
#[tauri::command]
pub async fn get_autostart_enabled(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;

    let autostart_manager = app.autolaunch();
    autostart_manager
        .is_enabled()
        .map_err(|e| format!("获取开机启动状态失败: {}", e))
}

/// 设置开机启动
#[tauri::command]
pub async fn set_autostart_enabled(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;

    let autostart_manager = app.autolaunch();

    if enabled {
        autostart_manager
            .enable()
            .map_err(|e| format!("启用开机启动失败: {}", e))?;
        tracing::info!("✅ 开机启动已启用");
    } else {
        autostart_manager
            .disable()
            .map_err(|e| format!("禁用开机启动失败: {}", e))?;
        tracing::info!("❌ 开机启动已禁用");
    }

    Ok(())
}

/// 设置 Dock 图标可见性 (macOS)
#[tauri::command]
pub async fn set_dock_icon_visible(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use tauri::ActivationPolicy;

        // 切换 ActivationPolicy 前，记录当前所有可见窗口
        // 因为切换到 Accessory 模式时 macOS 会自动隐藏所有窗口
        let visible_windows: Vec<tauri::WebviewWindow> = app
            .webview_windows()
            .values()
            .filter(|w| w.is_visible().unwrap_or(false))
            .cloned()
            .collect();

        if visible {
            app.set_activation_policy(ActivationPolicy::Regular)
                .map_err(|e| format!("设置 Dock 图标可见性失败: {}", e))?;
            tracing::info!("✅ Dock 图标已显示");
        } else {
            app.set_activation_policy(ActivationPolicy::Accessory)
                .map_err(|e| format!("设置 Dock 图标可见性失败: {}", e))?;
            tracing::info!("❌ Dock 图标已隐藏");
        }

        // 恢复之前可见的窗口
        for window in visible_windows {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }

    Ok(())
}

/// 设置菜单栏图标可见性
#[tauri::command]
pub async fn set_menu_bar_icon_visible(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    // 获取托盘图标
    if let Some(tray) = app.tray_by_id("main-tray") {
        if visible {
            tray.set_visible(true)
                .map_err(|e| format!("显示菜单栏图标失败: {}", e))?;
            tracing::info!("✅ 菜单栏图标已显示");
        } else {
            tray.set_visible(false)
                .map_err(|e| format!("隐藏菜单栏图标失败: {}", e))?;
            tracing::info!("❌ 菜单栏图标已隐藏");
        }
    }

    Ok(())
}

/// 获取平台信息
#[tauri::command]
pub async fn get_platform() -> Result<String, String> {
    Ok(std::env::consts::OS.to_string())
}

/// 写入文件（供前端日志导出等功能使用）
/// 限制写入路径：仅允许桌面、文档、下载目录
#[tauri::command]
pub async fn write_file(path: String, content: String) -> Result<(), String> {
    let target = validate_export_path(Path::new(&path))?;

    std::fs::write(&target, &content).map_err(|e| format!("写入文件失败: {}", e))?;
    tracing::info!("📄 文件已写入: {}", target.display());
    Ok(())
}

fn validate_export_path(target: &Path) -> Result<PathBuf, String> {
    if !target.is_absolute() {
        return Err("无效路径：必须使用绝对路径".to_string());
    }

    if !target
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("txt"))
    {
        return Err("仅允许导出 .txt 日志文件".to_string());
    }

    let file_name = target
        .file_name()
        .ok_or_else(|| "无效路径：缺少文件名".to_string())?;
    let parent = target
        .parent()
        .ok_or_else(|| "无效路径：缺少父目录".to_string())?;
    let canonical_parent = parent
        .canonicalize()
        .map_err(|e| format!("路径解析失败: {}", e))?;

    let allowed_directories: Vec<PathBuf> = [
        dirs::desktop_dir(),
        dirs::document_dir(),
        dirs::download_dir(),
    ]
    .into_iter()
    .flatten()
    .filter_map(|directory| directory.canonicalize().ok())
    .collect();

    if allowed_directories.is_empty() {
        return Err("无法解析桌面、文档或下载目录".to_string());
    }

    if !is_within_allowed_directory(&canonical_parent, &allowed_directories) {
        return Err("不允许写入该路径，仅支持桌面、文档或下载目录".to_string());
    }

    if let Ok(metadata) = std::fs::symlink_metadata(target) {
        if metadata.file_type().is_symlink() {
            return Err("不允许写入符号链接".to_string());
        }

        let canonical_target = target
            .canonicalize()
            .map_err(|e| format!("目标文件解析失败: {}", e))?;
        if !is_within_allowed_directory(&canonical_target, &allowed_directories) {
            return Err("目标文件不在允许的导出目录中".to_string());
        }
    }

    Ok(canonical_parent.join(file_name))
}

fn is_within_allowed_directory(path: &Path, allowed_directories: &[PathBuf]) -> bool {
    allowed_directories
        .iter()
        .any(|allowed_directory| path.starts_with(allowed_directory))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowed_directory_check_is_component_aware() {
        let allowed = vec![PathBuf::from("exports")];

        assert!(is_within_allowed_directory(
            Path::new("exports/logs"),
            &allowed
        ));
        assert!(!is_within_allowed_directory(
            Path::new("exports-backup/logs"),
            &allowed
        ));
    }
}
