//
//  PairedMac.swift
//  NextypeApp
//
//  配对的Mac设备数据模型
//

import Combine
import Foundation
import Security

struct PairedMac: Codable, Identifiable {
    let id: String  // 等于deviceId
    let deviceId: String  // Mac的唯一设备ID
    var deviceName: String  // Mac的显示名称
    var lastKnownIP: String?  // 最后已知的IP地址
    var lastKnownPort: Int  // 最后已知的端口
    var encryptionKey: String  // 加密密钥
    var keyProtocolVersion: Int?  // nil 表示旧版密钥，必须重新配对
    let pairedAt: Date  // 配对时间
    var lastConnected: Date?  // 最后连接时间
    var supportRelay: Bool  // 是否支持中继连接
    var customName: String?  // 用户自定义名称
    var customIcon: String?  // 用户自定义图标（SF Symbol 名称）

    init(
        deviceId: String, deviceName: String, ip: String?, port: Int, encryptionKey: String,
        supportRelay: Bool = false, keyProtocolVersion: Int? = nil
    ) {
        self.id = deviceId
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.lastKnownIP = ip
        self.lastKnownPort = port
        self.encryptionKey = encryptionKey
        self.keyProtocolVersion = keyProtocolVersion
        self.pairedAt = Date()
        self.lastConnected = nil
        self.supportRelay = supportRelay
    }

    /// 更新最后连接时间和IP
    mutating func updateConnection(ip: String, port: Int) {
        self.lastKnownIP = ip
        self.lastKnownPort = port
        self.lastConnected = Date()
    }

    /// 获取显示名称
    func getDisplayName() -> String {
        return customName ?? deviceName
    }

    var isReadyForProtocolV2: Bool {
        keyProtocolVersion == RelayCrypto.protocolVersion &&
            encryptionKey.count == 64 &&
            encryptionKey.allSatisfy { $0.isHexDigit }
    }
}

/// 配对的Mac设备管理器
@MainActor
class PairedMacManager: ObservableObject {
    @Published var pairedMacs: [PairedMac] = []
    private var pendingPairing: PairingProvisional<PairedMac>?

    private let keychainService = "com.nextype.app"
    private let pairedMacsAccount = RelayV2StorageKeys.pairedMacsAccount
    private let lastConnectedAccount = RelayV2StorageKeys.lastConnectedAccount

    /// 上次连接的设备ID（读写 Keychain，卸载重装后保留）
    var lastConnectedDeviceId: String? {
        get {
            guard let data = keychainReadData(account: lastConnectedAccount) else { return nil }
            return String(data: data, encoding: .utf8)
        }
        set {
            if let value = newValue, let data = value.data(using: .utf8) {
                _ = keychainWriteData(data, account: lastConnectedAccount)
            } else {
                _ = keychainDeleteData(account: lastConnectedAccount)
            }
            #if DEBUG
            print("💾 保存上次连接设备ID: \(newValue ?? "nil")")
            #endif
        }
    }

    /// 获取上次连接的Mac，如果不存在则返回第一个配对设备
    func getLastConnectedMac() -> PairedMac? {
        if let lastId = lastConnectedDeviceId {
            return pairedMacs.first { $0.deviceId == lastId } ?? pairedMacs.first
        }
        return pairedMacs.first
    }

    init() {
        loadPairedMacs()
        setupRelaySync()
    }

    private func setupRelaySync() {
        // 监听信任列表同步
        ConnectionManager.shared.onTrustListSync = {
            [weak self] remoteMacs, pendingAuthorities, reconcilePending in
            self?.syncWithRemoteList(
                remoteMacs,
                pendingAuthorities: pendingAuthorities,
                reconcilePending: reconcilePending
            ) ?? .none
        }

        // 监听解除配对通知
        ConnectionManager.shared.onDeviceUnpaired = { [weak self] deviceId in
            DispatchQueue.main.async {
                self?.removePairedMac(deviceId: deviceId, notifyServer: false)
            }
        }
    }

    private func syncWithRemoteList(
        _ remoteMacs: [RemoteMac],
        pendingAuthorities: [PendingPairingAuthority],
        reconcilePending: Bool
    ) -> PairingReconciliationAction {
        #if DEBUG
        print("🔄 开始同步信任列表...")
        #endif

        let remoteIds = Set(remoteMacs.map { $0.deviceId })
        var reconciliationAction: PairingReconciliationAction = .none
        if reconcilePending, let pending = pendingPairing {
            let matchingPending = pendingAuthorities.contains {
                $0.messageId == pending.messageId &&
                    $0.pairingSessionId == pending.pairingSessionId &&
                    $0.peerDeviceId == pending.deviceId &&
                    PairingTransactionPolicy.shouldPreserveForAuthorityStatus($0.status)
            }
            let reconciled: Bool
            switch PairingTransactionPolicy.reconciliationAction(
                serverContainsDevice: remoteIds.contains(pending.deviceId),
                matchingTransactionPending: matchingPending
            ) {
            case .none:
                reconciled = true
            case .wait:
                reconciliationAction = .wait
                reconciled = true
            case .finalize:
                reconciliationAction = .finalize
                reconciled = finalizePreparedPairing(
                    messageId: pending.messageId,
                    pairingSessionId: pending.pairingSessionId
                ) != nil
            case .rollback:
                reconciliationAction = .rollback
                reconciled = rollbackPreparedPairing(
                    messageId: pending.messageId,
                    pairingSessionId: pending.pairingSessionId
                )
            }
            guard reconciled else {
                ConnectionManager.shared.blockForLocalStateFailure(
                    "无法核对未完成的配对状态，请重启应用后重试"
                )
                return reconciliationAction
            }
        }

        let originalMacs = pairedMacs
        var changed = false
        let localIds = Set(pairedMacs.map { $0.deviceId })

        #if DEBUG
        print("📊 本地设备: \(localIds)")
        #endif
        #if DEBUG
        print("☁️ 远程设备: \(remoteIds)")
        #endif

        // 找出需要移除的
        var toRemove = localIds.subtracting(remoteIds)
        if let protectedDeviceId = pendingPairing?.deviceId {
            toRemove.remove(protectedDeviceId)
        }
        if !toRemove.isEmpty {
            #if DEBUG
            print("➖ 发现需要移除的设备: \(toRemove)")
            #endif
            pairedMacs.removeAll { toRemove.contains($0.deviceId) }
            changed = true
            #if DEBUG
            print("✅ 同步移除 \(toRemove.count) 个设备完成")
            #endif
        } else {
            #if DEBUG
            print("✅ 没有需要移除的设备")
            #endif
        }

        // 中继信任列表不包含端到端密钥，不能据此创建“看似已配对”的本地记录。

        if changed {
            if savePairedMacs() {
                reconcileCurrentDeviceSelection()
            } else {
                pairedMacs = originalMacs
                ConnectionManager.shared.blockForLocalStateFailure(
                    "无法保存最新配对状态，请重启应用后重试"
                )
            }
        }
        return reconciliationAction
    }

    /// 加载 v2 配对列表。1.x 账户和 UserDefaults 均不读取、不删除，保留整体回滚边界。
    func loadPairedMacs() {
        guard let data = keychainReadData(account: pairedMacsAccount) else { return }
        let decoder = JSONDecoder()
        let loadedState: PairingStorageEnvelope<PairedMac>
        if let state = try? decoder.decode(PairingStorageEnvelope<PairedMac>.self, from: data) {
            loadedState = state
        } else if let legacyV2Records = try? decoder.decode([PairedMac].self, from: data) {
            loadedState = PairingStorageEnvelope(records: legacyV2Records)
        } else {
            ConnectionManager.shared.blockForLocalStateFailure("配对数据损坏，请重启应用后重试")
            return
        }

        let compatibleMacs = loadedState.records.filter(\.isReadyForProtocolV2)
        var compatiblePending = loadedState.pendingPairing
        if let pending = compatiblePending,
           !pending.provisionalRecord.isReadyForProtocolV2 {
            compatiblePending = nil
        }
        pairedMacs = compatibleMacs
        pendingPairing = compatiblePending
        if compatibleMacs.count != loadedState.records.count ||
            (loadedState.pendingPairing != nil && compatiblePending == nil) {
            _ = savePairedMacs()
            reconcileCurrentDeviceSelection()
        }
    }

    /// 保存已配对的Mac列表到 Keychain
    @discardableResult
    func savePairedMacs() -> Bool {
        saveState(PairingStorageEnvelope(records: pairedMacs, pendingPairing: pendingPairing))
    }

    private func saveState(_ state: PairingStorageEnvelope<PairedMac>) -> Bool {
        guard let data = try? JSONEncoder().encode(state) else {
            print("❌ 配对列表序列化失败")
            return false
        }
        guard keychainWriteData(data, account: pairedMacsAccount) else { return false }
        #if DEBUG
        print("💾 已保存 \(pairedMacs.count) 个配对的Mac 到 Keychain")
        #endif
        return true
    }

    private func apply(_ state: PairingStorageEnvelope<PairedMac>) {
        pairedMacs = state.records
        pendingPairing = state.pendingPairing
    }

    // MARK: - Keychain 私有方法

    private func keychainReadData(account: String) -> Data? {
        let query: [CFString: Any] = [
            kSecClass:       kSecClassGenericPassword,
            kSecAttrService: keychainService,
            kSecAttrAccount: account,
            kSecReturnData:  true,
            kSecMatchLimit:  kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        return data
    }

    @discardableResult
    private func keychainWriteData(_ data: Data, account: String) -> Bool {
        let baseQuery: [CFString: Any] = [
            kSecClass:       kSecClassGenericPassword,
            kSecAttrService: keychainService,
            kSecAttrAccount: account
        ]
        let status: OSStatus
        if keychainReadData(account: account) != nil {
            let update: [CFString: Any] = [
                kSecValueData: data,
                kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            ]
            status = SecItemUpdate(baseQuery as CFDictionary, update as CFDictionary)
        } else {
            var newQuery = baseQuery
            newQuery[kSecAttrAccessible] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            newQuery[kSecValueData] = data
            status = SecItemAdd(newQuery as CFDictionary, nil)
        }

        guard status == errSecSuccess else {
            print("❌ Keychain 写入失败 (\(account)): \(status)")
            return false
        }
        return true
    }

    @discardableResult
    private func keychainDeleteData(account: String) -> Bool {
        let query: [CFString: Any] = [
            kSecClass:       kSecClassGenericPassword,
            kSecAttrService: keychainService,
            kSecAttrAccount: account
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            print("❌ Keychain 删除失败 (\(account)): \(status)")
            return false
        }
        return true
    }

    /// 把新密钥与回滚快照作为一个 Keychain 记录原子写入。
    func preparePairing(
        _ mac: PairedMac,
        messageId: String,
        pairingSessionId: String
    ) -> Bool {
        var provisionalMac = mac
        if let existing = pairedMacs.first(where: { $0.deviceId == mac.deviceId }) {
            provisionalMac.customName = existing.customName
            provisionalMac.customIcon = existing.customIcon
        }
        let current = PairingStorageEnvelope(records: pairedMacs, pendingPairing: pendingPairing)
        guard let prepared = PairingTransactionPolicy.prepare(
            state: current,
            record: provisionalMac,
            deviceId: provisionalMac.deviceId,
            messageId: messageId,
            pairingSessionId: pairingSessionId,
            recordDeviceId: { $0.deviceId }
        ), saveState(prepared) else { return false }
        apply(prepared)
        return true
    }

    @discardableResult
    func finalizePreparedPairing(messageId: String, pairingSessionId: String) -> PairedMac? {
        let current = PairingStorageEnvelope(records: pairedMacs, pendingPairing: pendingPairing)
        guard let pending = current.pendingPairing,
              let finalized = PairingTransactionPolicy.finalize(
                  state: current,
                  messageId: messageId,
                  pairingSessionId: pairingSessionId,
                  recordDeviceId: { $0.deviceId }
              ), saveState(finalized) else { return nil }
        apply(finalized)
        lastConnectedDeviceId = pending.deviceId
        let mac = pairedMacs.first { $0.deviceId == pending.deviceId }
        if let mac { ConnectionManager.shared.refreshCurrentDevice(mac) }
        return mac
    }

    @discardableResult
    func rollbackPreparedPairing(messageId: String, pairingSessionId: String) -> Bool {
        let current = PairingStorageEnvelope(records: pairedMacs, pendingPairing: pendingPairing)
        guard let rolledBack = PairingTransactionPolicy.rollback(
            state: current,
            messageId: messageId,
            pairingSessionId: pairingSessionId
        ), saveState(rolledBack) else { return false }
        apply(rolledBack)
        reconcileCurrentDeviceSelection()
        return true
    }

    func currentPendingPairing() -> PairingProvisional<PairedMac>? {
        pendingPairing
    }

    /// 添加新配对的Mac
    @discardableResult
    func addPairedMac(_ mac: PairedMac) -> Bool {
        guard pendingPairing == nil else { return false }
        let originalMacs = pairedMacs
        // 检查是否已存在
        if let index = pairedMacs.firstIndex(where: { $0.deviceId == mac.deviceId }) {
            // 重新配对时保留用户设置的自定义名称和图标
            var updatedMac = mac
            updatedMac.customName = pairedMacs[index].customName
            updatedMac.customIcon = pairedMacs[index].customIcon
            pairedMacs[index] = updatedMac
            #if DEBUG
            print("🔄 更新已配对的Mac: \(mac.deviceName)")
            #endif
        } else {
            // 添加新的
            pairedMacs.append(mac)
            #if DEBUG
            print("➕ 添加新配对的Mac: \(mac.deviceName)")
            #endif
        }
        if !savePairedMacs() {
            pairedMacs = originalMacs
            return false
        }
        lastConnectedDeviceId = mac.deviceId
        ConnectionManager.shared.refreshCurrentDevice(
            pairedMacs.first(where: { $0.deviceId == mac.deviceId }) ?? mac
        )
        return true
    }

    /// 移除配对的Mac
    func removePairedMac(deviceId: String, notifyServer: Bool = true) {
        if notifyServer {
            ConnectionManager.shared.sendUnpairRequest(targetDeviceId: deviceId) { [weak self] result in
                switch result {
                case .success:
                    self?.removePairedMac(deviceId: deviceId, notifyServer: false)
                case .failure(let error):
                    ConnectionManager.shared.lastSendError =
                        "解除配对失败：\(error.localizedDescription)，本地记录已保留"
                }
            }
            return
        }

        let originalMacs = pairedMacs
        let originalPending = pendingPairing
        guard originalMacs.contains(where: { $0.deviceId == deviceId }) else { return }
        pairedMacs.removeAll { $0.deviceId == deviceId }
        if pendingPairing?.deviceId == deviceId { pendingPairing = nil }
        guard savePairedMacs() else {
            pairedMacs = originalMacs
            pendingPairing = originalPending
            ConnectionManager.shared.blockForLocalStateFailure(
                "服务端已解除配对，但本地清理失败，请重启应用同步"
            )
            return
        }
        reconcileCurrentDeviceSelection()
        #if DEBUG
        print("➖ 移除配对的Mac: \(deviceId)")
        #endif
    }

    /// 更新Mac的连接信息
    func updateMacConnection(deviceId: String, ip: String, port: Int) {
        if let index = pairedMacs.firstIndex(where: { $0.deviceId == deviceId }) {
            let originalMac = pairedMacs[index]
            pairedMacs[index].updateConnection(ip: ip, port: port)
            if !savePairedMacs() {
                pairedMacs[index] = originalMac
            }
        }
    }

    /// 更新设备的名称和图标
    func updateMacCustomInfo(deviceId: String, name: String?, icon: String?) {
        if let index = pairedMacs.firstIndex(where: { $0.deviceId == deviceId }) {
            let originalMac = pairedMacs[index]
            pairedMacs[index].customName = name
            pairedMacs[index].customIcon = icon
            guard savePairedMacs() else {
                pairedMacs[index] = originalMac
                return
            }
            objectWillChange.send()  // 确保 UI 刷新
            #if DEBUG
            print("📝 更新设备 \(deviceId) 信息: \(name ?? "nil"), \(icon ?? "nil")")
            #endif
        }
    }

    /// 检查设备是否已配对
    func isPaired(deviceId: String) -> Bool {
        return pairedMacs.contains { $0.deviceId == deviceId }
    }

    /// 获取配对的Mac
    func getPairedMac(deviceId: String) -> PairedMac? {
        return pairedMacs.first { $0.deviceId == deviceId }
    }

    private func reconcileCurrentDeviceSelection() {
        if let lastId = lastConnectedDeviceId,
           !pairedMacs.contains(where: { $0.deviceId == lastId }) {
            lastConnectedDeviceId = pairedMacs.first?.deviceId
        }

        guard let currentId = ConnectionManager.shared.currentDevice?.deviceId,
              !pairedMacs.contains(where: { $0.deviceId == currentId })
        else { return }

        if let nextDevice = getLastConnectedMac() {
            ConnectionManager.shared.switchToDevice(nextDevice)
        } else {
            ConnectionManager.shared.currentDevice = nil
            ConnectionManager.shared.disconnect()
        }
    }
}
