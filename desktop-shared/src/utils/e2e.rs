// ============================================================
// 端到端测试模式
// ============================================================
//
// 只在调试构建里生效，由环境变量 NEXTYPE_E2E_DIR 打开；正式构建忽略这些环境变量。
// 打开后：设备身份和配对密钥存到该目录而不是系统凭据库，收到的内容写入文件
// 而不是粘贴到系统焦点，配对码写入文件供测试脚本读取。
// 运行方式见 test/e2e-app/run-mac.sh。

use std::io::Write;
use std::path::PathBuf;
use std::sync::OnceLock;

/// 测试目录；未开启测试模式时为 None。
pub fn dir() -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    static DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
    DIR.get_or_init(|| {
        std::env::var_os("NEXTYPE_E2E_DIR")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    })
    .clone()
}

/// 测试用的中继地址。
pub fn relay_url() -> Option<String> {
    dir()?;
    std::env::var("NEXTYPE_E2E_RELAY_URL").ok()
}

fn secret_path(dir: &std::path::Path, account: &str) -> PathBuf {
    let name: String = account
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    dir.join("secrets").join(name)
}

pub fn read_secret(dir: &std::path::Path, account: &str) -> Result<Option<String>, String> {
    match std::fs::read_to_string(secret_path(dir, account)) {
        Ok(secret) => Ok(Some(secret)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

pub fn write_secret(dir: &std::path::Path, account: &str, secret: &str) -> Result<(), String> {
    let path = secret_path(dir, account);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(path, secret).map_err(|error| error.to_string())
}

pub fn delete_secret(dir: &std::path::Path, account: &str) -> Result<(), String> {
    match std::fs::remove_file(secret_path(dir, account)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

/// 把刚生成的配对码写给测试脚本。
pub fn record_pairing_code(code: &str) {
    if let Some(dir) = dir() {
        if let Err(error) = std::fs::write(dir.join("pairing-code"), code) {
            tracing::error!("[E2E] 写入配对码失败: {}", error);
        }
    }
}

/// 测试模式下代替「写剪贴板并粘贴」：把内容追加到 received.jsonl。
/// 目录里存在 deny-paste 文件时模拟未授予辅助功能权限。
/// 返回 None 表示未开启测试模式，调用方走正常粘贴流程。
pub fn sink_clipboard(content: &str, action: &str) -> Option<Result<(), &'static str>> {
    let dir = dir()?;
    if dir.join("deny-paste").exists() {
        return Some(Err("ACCESSIBILITY_DENIED"));
    }
    let line = serde_json::json!({ "content": content, "action": action }).to_string();
    let written = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("received.jsonl"))
        .and_then(|mut file| writeln!(file, "{line}"));
    Some(written.map_err(|error| {
        tracing::error!("[E2E] 写入收到的内容失败: {}", error);
        "PASTE_FAILED"
    }))
}
