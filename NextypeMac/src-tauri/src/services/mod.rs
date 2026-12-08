// 带 #[path] 的模块是 Mac 和 Windows 共用的同一份源码，在仓库根目录的 desktop-shared/ 下。
// ============================================================
// 服务模块
// ============================================================

pub mod clipboard;
#[path = "../../../../desktop-shared/src/services/credential_store.rs"]
pub mod credential_store;
#[path = "../../../../desktop-shared/src/services/device_manager.rs"]
pub mod device_manager;
pub mod hotkey_manager;
#[cfg(target_os = "macos")]
pub mod native_hotkey;
#[path = "../../../../desktop-shared/src/services/relay_client.rs"]
pub mod relay_client;
#[path = "../../../../desktop-shared/src/services/relay_crypto.rs"]
pub mod relay_crypto;
#[path = "../../../../desktop-shared/src/services/stats.rs"]
pub mod stats;
pub mod tray;
