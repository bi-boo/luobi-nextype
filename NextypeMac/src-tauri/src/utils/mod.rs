// 带 #[path] 的模块是 Mac 和 Windows 共用的同一份源码，在仓库根目录的 desktop-shared/ 下。
// ============================================================
// 工具模块
// ============================================================

pub mod config;
#[path = "../../../../desktop-shared/src/utils/e2e.rs"]
pub mod e2e;
#[path = "../../../../desktop-shared/src/utils/logger.rs"]
pub mod logger;
