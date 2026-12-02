import Foundation

@MainActor
class DeviceIDManager {
    static let shared = DeviceIDManager()

    private var cachedDeviceId: String?

    private init() {}

    // MARK: - 公开接口

    /// v2 设备 ID 只由安全存储中的 authToken 派生，不复用 1.x 独立 ID。
    func getDeviceId(authToken: String) throws -> String {
        if let cached = cachedDeviceId { return cached }
        let derived = try RelayCrypto.deviceId(fromAuthToken: authToken)
        cachedDeviceId = derived
        return derived
    }

    /// 重置设备ID（仅用于调试）
    func resetDeviceId() {
        cachedDeviceId = nil
    }
}
