// ============================================================
// 应用信息 Commands
// ============================================================

/// 获取应用版本
#[tauri::command]
pub async fn get_app_version() -> Result<String, String> {
    Ok(env!("CARGO_PKG_VERSION").to_string())
}

/// 获取应用名称
#[tauri::command]
pub async fn get_app_name() -> Result<String, String> {
    Ok(env!("CARGO_PKG_NAME").to_string())
}

/// 获取构建信息
#[tauri::command]
pub async fn get_build_info() -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({
        "version": env!("CARGO_PKG_VERSION"),
        "name": env!("CARGO_PKG_NAME"),
        "authors": env!("CARGO_PKG_AUTHORS"),
        "description": env!("CARGO_PKG_DESCRIPTION"),
    }))
}

const VERSION_URL: &str = "https://yuanfengai.cn/version.json";

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    latest_version: String,
    has_update: bool,
}

/// 只接受 `主.次.修订` 三段纯数字；任何一边解析不了都当作没有更新，不打扰用户。
fn is_newer_version(remote: &str, local: &str) -> bool {
    fn parse(version: &str) -> Option<[u32; 3]> {
        let mut parts = version.trim().split('.');
        let parsed = [
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
        ];
        parts.next().is_none().then_some(parsed)
    }
    matches!((parse(remote), parse(local)), (Some(remote), Some(local)) if remote > local)
}

/// 查询官网公布的最新版本。只由设置窗口在打开时调用，应用不会在后台自行联网检查。
/// 下载地址不取自返回内容，前端固定打开 GitHub Releases 页面。
#[tauri::command]
pub async fn check_for_update() -> Result<UpdateInfo, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .map_err(|error| error.to_string())?;
    let body: serde_json::Value = client
        .get(VERSION_URL)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let latest_version = body
        .get("version")
        .and_then(|value| value.as_str())
        .ok_or("version.json 缺少 version 字段")?
        .to_string();
    let has_update = is_newer_version(&latest_version, env!("CARGO_PKG_VERSION"));
    Ok(UpdateInfo {
        latest_version,
        has_update,
    })
}

#[cfg(test)]
mod tests {
    use super::is_newer_version;

    #[test]
    fn only_a_strictly_newer_well_formed_version_counts_as_an_update() {
        assert!(is_newer_version("2.0.2", "2.0.1"));
        assert!(is_newer_version("2.1.0", "2.0.9"));
        assert!(is_newer_version("2.0.10", "2.0.9"));
        assert!(is_newer_version("3.0.0", "2.9.9"));
        assert!(!is_newer_version("2.0.1", "2.0.1"));
        assert!(!is_newer_version("2.0.0", "2.0.1"));
        assert!(!is_newer_version("", "2.0.1"));
        assert!(!is_newer_version("2.0", "2.0.1"));
        assert!(!is_newer_version("2.0.2-beta", "2.0.1"));
        assert!(!is_newer_version("2.0.2.1", "2.0.1"));
        assert!(!is_newer_version("latest", "2.0.1"));
    }
}
