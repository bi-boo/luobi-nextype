// 带 #[path] 的模块是 Mac 和 Windows 共用的同一份源码，在仓库根目录的 desktop-shared/ 下。
// ============================================================
// Tauri Commands 模块
// ============================================================

#[path = "../../../../desktop-shared/src/commands/app.rs"]
pub mod app;
pub mod clipboard;
#[path = "../../../../desktop-shared/src/commands/config.rs"]
pub mod config;
#[path = "../../../../desktop-shared/src/commands/devices.rs"]
pub mod devices;
pub mod hotkeys;
#[path = "../../../../desktop-shared/src/commands/logs.rs"]
pub mod logs;
#[path = "../../../../desktop-shared/src/commands/relay.rs"]
pub mod relay;
pub mod stats;
pub mod system;
#[path = "../../../../desktop-shared/src/commands/windows.rs"]
pub mod windows;

// 重新导出所有命令
pub use app::*;
pub use clipboard::*;
pub use config::*;
pub use devices::*;
pub use hotkeys::*;
pub use logs::*;
pub use relay::*;
pub use stats::*;
pub use system::*;
pub use windows::*;
