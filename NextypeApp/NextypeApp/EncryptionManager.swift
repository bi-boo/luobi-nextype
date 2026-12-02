import Foundation

/// 旧版 CryptoJS/AES-CBC 接口已停用。
///
/// 中继消息统一由 `RelayCrypto` 使用 AES-256-GCM 加密并认证完整业务载荷，
/// 禁止回退到无完整性保护的 CBC 格式。
@available(*, unavailable, message: "请使用 RelayCrypto；旧版 AES-CBC 已被安全协议 v2 禁用")
final class EncryptionManager {
    private init() {}
}
