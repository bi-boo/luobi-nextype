//
//  ConnectionManager.swift
//  NextypeApp
//
//  统一连接管理器 - 管理与中继服务器的 WebSocket 连接
//  替代原有的 WebSocketManager + RelayClient 双通道架构
//

import Combine
import Foundation
import Network
import UIKit

@MainActor
class ConnectionManager: NSObject, ObservableObject {

    // MARK: - 连接状态

    enum ConnectionState: Equatable {
        case disconnected
        case connecting
        case connected
    }

    @Published var connectionState: ConnectionState = .disconnected
    @Published var currentDevice: PairedMac?
    @Published var connectionError: String?
    @Published var lastSendError: String?
    @Published var showRePairAlert: Bool = false

    var isConnected: Bool { connectionState == .connected }

    // MARK: - 配置

    #if targetEnvironment(simulator)
    private let serverUrl = "ws://localhost:8444"
    #else
    private let serverUrl = "wss://nextypeapi.yuanfengai.cn:8444"
    #endif
    private var deviceId = ""
    private let deviceName: String

    // MARK: - WebSocket

    private var webSocket: URLSessionWebSocketTask?
    private var session: URLSession?
    private var isRegistered = false

    // MARK: - 心跳与重连

    private var heartbeatTimer: Timer?
    private var reconnectTimer: Timer?
    private var reconnectAttempts = 0
    private var connectTimeoutWorkItem: DispatchWorkItem?
    private let pathMonitor = NWPathMonitor()
    private var lastNetworkSignature: String?
    private var terminalConnectionError: String?

    // MARK: - 回调

    var onMessageReceived: ((String, String) -> Void)?
    var onTrustListSync: (([RemoteMac], [PendingPairingAuthority], Bool) -> PairingReconciliationAction)?
    var onDeviceUnpaired: ((String) -> Void)?
    var onRemoteCommand: ((String, [String: Any]) -> Void)?
    var onServerList: (([OnlineServerInfo]) -> Void)?

    // MARK: - 配对

    private var pairingCompletion: ((Result<RemoteMac, Error>) -> Void)?
    private weak var pairingStore: PairedMacManager?
    private var pendingPairingPrivateKey: String?
    private var pendingPairingMessageId: String?
    private var pendingPairingSessionId: String?
    private var pendingPairingRemoteMac: RemoteMac?
    private var pendingPairingServerPublicKey: String?
    private var pairingCommitMayHaveBeenSent = false
    private var pairingDeadline: Date?
    private var pairingTimeoutWorkItem: DispatchWorkItem?
    private var pairingReconciliationInFlight = false
    private var pairingAuthorityPollWorkItem: DispatchWorkItem?
    private var pairingAuthorityPollAttempt = 0
    private var pairingRequestGeneration = 0
    private let replayCache = RelayReplayCache()
    private var pendingDeliveries: [String: PendingDelivery] = [:]
    private var pendingUnpairs: [String: PendingUnpair] = [:]

    // MARK: - 单例

    static let shared = ConnectionManager()

    private override init() {
        self.deviceName = UIDevice.current.name
        super.init()
        startNetworkMonitoring()
    }

    /// 网络恢复或切换（Wi‑Fi 与蜂窝之间）时立即检查连接，不等心跳或重连计时器。
    private func startNetworkMonitoring() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            let interfaces = path.availableInterfaces.map(\.name).joined(separator: ",")
            let signature = "\(satisfied)|\(interfaces)"
            Task { @MainActor [weak self] in
                guard let self else { return }
                // 启动时的第一次回调只记录现状；之后网络真的变了才检查连接
                let previous = self.lastNetworkSignature
                self.lastNetworkSignature = signature
                guard previous != nil, previous != signature, satisfied else { return }
                self.checkAndReconnect()
            }
        }
        pathMonitor.start(queue: DispatchQueue(label: "com.nextype.app.network-monitor"))
    }

    /// 第 N 次重连前等待多久：1、2、4、8 秒，之后固定 15 秒，不设次数上限。
    /// 与桌面端的重连节奏一致。
    nonisolated static func reconnectDelay(attempt: Int) -> TimeInterval {
        switch attempt {
        case ...1: return 1
        case 2: return 2
        case 3: return 4
        case 4: return 8
        default: return 15
        }
    }

    // MARK: - 连接管理

    /// 连接到中继服务器
    func connect() {
        if let terminalConnectionError {
            connectionError = terminalConnectionError
            return
        }
        connectionError = nil

        guard webSocket == nil, connectionState != .connecting else {
            #if DEBUG
            print("⚠️ [连接] 已在连接中或已建立")
            #endif
            return
        }

        guard let url = URL(string: serverUrl) else {
            connectionError = "无效的服务器地址"
            return
        }

        connectionState = .connecting

        #if DEBUG
        print("🌐 [连接] 连接到中继服务器: \(serverUrl)")
        #endif

        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 120
        configuration.timeoutIntervalForResource = 300
        let newSession = URLSession(configuration: configuration, delegate: self, delegateQueue: OperationQueue())
        let newWebSocket = newSession.webSocketTask(with: url)
        session = newSession
        webSocket = newWebSocket
        newWebSocket.resume()
        receiveMessage(on: newWebSocket)

        // 握手可能在网络刚恢复时长时间挂起；10 秒内没完成注册就放弃这次尝试，走重连
        connectTimeoutWorkItem?.cancel()
        let connectTimeout = DispatchWorkItem { [weak self, weak newWebSocket] in
            guard let self, let newWebSocket, self.webSocket === newWebSocket,
                  !self.isRegistered else { return }
            self.handleDisconnection(reason: "connect timeout", socket: newWebSocket)
        }
        connectTimeoutWorkItem = connectTimeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 10, execute: connectTimeout)
    }

    /// 连接到指定设备
    func connectToDevice(_ device: PairedMac) {
        guard device.isReadyForProtocolV2 else {
            currentDevice = nil
            showRePairAlert = true
            connectionError = "该设备需要重新配对"
            return
        }
        currentDevice = device
        #if DEBUG
        print("🔍 [连接] 开始连接设备: \(device.deviceName) (ID: \(device.deviceId))")
        #endif

        if !isConnected {
            connect()
        }
    }

    /// 断开连接
    func disconnect() {
        stopHeartbeat()
        stopReconnectTimer()

        let socket = webSocket
        let currentSession = session
        webSocket = nil
        session = nil
        connectionState = .disconnected
        isRegistered = false
        socket?.cancel(with: .goingAway, reason: nil)
        currentSession?.invalidateAndCancel()
        finishPairing(
            .failure(ConnectionManagerError.notConnected),
            cleanup: pairingCommitMayHaveBeenSent ? .retainProvisional : .rollbackProvisional
        )
        failAllPendingOperations(with: ConnectionManagerError.notConnected)

        #if DEBUG
        print("👋 [连接] 已断开")
        #endif
    }

    /// 切换设备（断开后重连）
    func switchToDevice(_ device: PairedMac) {
        guard device.isReadyForProtocolV2 else {
            currentDevice = nil
            showRePairAlert = true
            return
        }
        currentDevice = device
        if !isConnected {
            connect()
        } else {
            sendScreenInfo()
        }
        #if DEBUG
        print("🔄 [连接] 已切换到设备: \(device.getDisplayName())")
        #endif
    }

    /// 同一设备重新配对后，立即更新当前会话里的密钥快照。
    func refreshCurrentDevice(_ device: PairedMac) {
        guard currentDevice?.deviceId == device.deviceId else { return }
        currentDevice = device
        showRePairAlert = false
        connectionError = nil
    }

    func blockForLocalStateFailure(_ message: String) {
        terminalConnectionError = message
        connectionError = message
        lastSendError = message
        disconnect()
        connectionError = message
    }

    // MARK: - 发送消息

    /// 发送剪贴板内容到 PC
    func sendClipboard(
        content: String,
        action: String,
        to deviceId: String,
        encryptionKey: String,
        completion: @escaping (Result<Void, Error>) -> Void
    ) {
        guard isRegistered else {
            completion(.failure(ConnectionManagerError.notConnected))
            return
        }
        let clipboardMsg: [String: Any] = [
            "type": "clipboard",
            "content": content,
            "action": action,
            "timestamp": Date().timeIntervalSince1970 * 1000,
        ]
        relayToServer(
            serverId: deviceId,
            payload: clipboardMsg,
            encryptionKey: encryptionKey,
            completion: completion
        )
    }

    /// 中继转发消息到指定服务器
    func relayToServer(
        serverId: String,
        payload: [String: Any],
        encryptionKey: String? = nil,
        completion: ((Result<Void, Error>) -> Void)? = nil
    ) {
        guard isRegistered else {
            completion?(.failure(ConnectionManagerError.notConnected))
            return
        }
        let key = encryptionKey ?? currentDevice.flatMap { $0.deviceId == serverId ? $0.encryptionKey : nil }
        guard currentDevice?.deviceId == serverId,
              currentDevice?.keyProtocolVersion == RelayCrypto.protocolVersion,
              let key, !key.isEmpty else {
            completion?(.failure(ConnectionManagerError.repairRequired))
            showRePairAlert = true
            return
        }
        let envelope: [String: Any]
        do {
            envelope = try RelayCrypto.encrypt(payload, keyHex: key, from: deviceId, to: serverId)
        } catch {
            completion?(.failure(error))
            return
        }
        let message: [String: Any] = [
            "type": "relay",
            "to": serverId,
            "data": envelope,
        ]
        guard let completion else {
            send(message)
            return
        }
        guard let messageId = envelope["messageId"] as? String else {
            completion(.failure(ConnectionManagerError.serializationFailed))
            return
        }

        let timeout = DispatchWorkItem { [weak self] in
            self?.finishDelivery(
                messageId: messageId,
                result: .failure(ConnectionManagerError.deliveryTimedOut)
            )
        }
        pendingDeliveries[messageId] = PendingDelivery(completion: completion, timeout: timeout)
        DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: timeout)

        // URLSession 的回调只代表本地写入成功。最终成功只由电脑端加密 ACK 触发。
        send(message) { [weak self] result in
            if case .failure(let error) = result {
                self?.finishDelivery(messageId: messageId, result: .failure(error))
            }
        }
    }

    /// 验证配对码
    func verifyPairingCode(
        _ code: String,
        pairedMacManager: PairedMacManager,
        completion: @escaping (Result<RemoteMac, Error>) -> Void
    ) {
        guard code.count == 6, code.allSatisfy({ $0.isASCII && $0.isNumber }) else {
            completion(.failure(NSError(domain: "ConnectionManager", code: -2,
                                       userInfo: [NSLocalizedDescriptionKey: "配对码必须是 6 位数字"])))
            return
        }
        guard isRegistered, webSocket != nil else {
            completion(.failure(NSError(domain: "ConnectionManager", code: -1,
                                       userInfo: [NSLocalizedDescriptionKey: "未连接到中继服务器，请检查网络"])))
            return
        }
        guard pairingCompletion == nil,
              pendingPairingPrivateKey == nil,
              pendingPairingMessageId == nil else {
            completion(.failure(ConnectionManagerError.operationInProgress))
            return
        }
        guard pairedMacManager.currentPendingPairing() == nil else {
            completion(.failure(ConnectionManagerError.pairingReconciliationPending))
            requestTrustSync()
            return
        }

        self.pairingCompletion = completion
        pairingStore = pairedMacManager
        pairingRequestGeneration += 1
        let requestGeneration = pairingRequestGeneration
        pairingDeadline = Date().addingTimeInterval(40)

        let keyPair = RelayCrypto.generatePairingKeyPair()
        let messageId: String
        do {
            messageId = try RelayCrypto.newMessageId()
        } catch {
            finishPairing(.failure(error))
            return
        }
        pendingPairingPrivateKey = keyPair.privateKey
        pendingPairingMessageId = messageId

        let message: [String: Any] = [
            "type": "verify_code",
            "messageId": messageId,
            "code": code,
            "pairingPublicKey": keyPair.publicKey,
        ]
        send(message) { [weak self] result in
            guard let self, self.pairingRequestGeneration == requestGeneration else { return }
            if case .failure(let error) = result {
                self.finishPairing(.failure(error))
            }
        }
        #if DEBUG
        print("🔢 [配对] 已发送 6 位配对码验证请求")
        #endif

        schedulePairingTimeout(requestGeneration: requestGeneration)
    }

    func cancelPairing() {
        guard pairingCompletion != nil else { return }
        let requiresAuthorityReconciliation = pairingCommitMayHaveBeenSent
        sendPairingAbort(reasonCode: "CLIENT_CANCELLED")
        finishPairing(
            .failure(ConnectionManagerError.pairingCancelled),
            cleanup: requiresAuthorityReconciliation ? .retainProvisional : .rollbackProvisional
        )
        if requiresAuthorityReconciliation {
            requestTrustSync()
            schedulePairingAuthorityPoll()
        }
    }

    /// 发送解除配对请求
    func sendUnpairRequest(
        targetDeviceId: String,
        completion: @escaping (Result<Void, Error>) -> Void
    ) {
        guard isRegistered else {
            completion(.failure(ConnectionManagerError.notConnected))
            return
        }
        guard UnpairTransactionPolicy.canStart(
            pendingOperationCount: pendingUnpairs.count
        ) else {
            completion(.failure(ConnectionManagerError.operationInProgress))
            return
        }
        let message: [String: Any] = [
            "type": "unpair_device",
            "targetDeviceId": targetDeviceId,
        ]
        let timeout = DispatchWorkItem { [weak self] in
            self?.finishUnpair(
                targetDeviceId: targetDeviceId,
                result: .failure(ConnectionManagerError.unpairTimedOut)
            )
        }
        pendingUnpairs[targetDeviceId] = PendingUnpair(completion: completion, timeout: timeout)
        DispatchQueue.main.asyncAfter(deadline: .now() + 10, execute: timeout)
        send(message) { [weak self] result in
            if case .failure(let error) = result {
                self?.finishUnpair(targetDeviceId: targetDeviceId, result: .failure(error))
            }
        }
        #if DEBUG
        print("💔 [配对] 发送解除配对: \(targetDeviceId)")
        #endif
    }

    /// 请求同步信任列表
    func requestTrustSync() {
        let message: [String: Any] = ["type": "sync_trust_list"]
        send(message)
    }

    /// 发现在线设备（用于自动切换到最近活跃的电脑）
    func discoverOnlineDevices() {
        let message: [String: Any] = ["type": "discover"]
        send(message)
        #if DEBUG
        print("🔍 [发现] 发送 discover 请求")
        #endif
    }

    /// 发送屏幕参数
    func sendScreenInfo() {
        guard let device = currentDevice, isConnected else { return }

        let screen = UIScreen.main
        let bounds = screen.bounds
        let scale = screen.scale

        let screenInfo: [String: Any] = [
            "type": "device_info",
            "screenWidth": Int(bounds.width * scale),
            "screenHeight": Int(bounds.height * scale),
            "density": scale,
            "platform": "ios",
        ]
        relayToServer(serverId: device.deviceId, payload: screenInfo)
        #if DEBUG
        print("📱 [屏幕] 已上报屏幕参数: \(Int(bounds.width * scale))x\(Int(bounds.height * scale))")
        #endif
    }

    // MARK: - 内部发送

    private func send(
        _ message: [String: Any],
        completion: ((Result<Void, Error>) -> Void)? = nil
    ) {
        guard connectionState != .disconnected, let ws = webSocket else {
            completion?(.failure(ConnectionManagerError.notConnected))
            return
        }

        guard let data = try? JSONSerialization.data(withJSONObject: message),
              let text = String(data: data, encoding: .utf8)
        else {
            completion?(.failure(ConnectionManagerError.serializationFailed))
            return
        }

        let msgType = message["type"] as? String ?? "unknown"
        let wsMessage = URLSessionWebSocketTask.Message.string(text)
        ws.send(wsMessage) { [weak self] error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let error {
                    if completion != nil {
                        self.lastSendError = "发送失败：\(error.localizedDescription)"
                    }
                    completion?(.failure(error))
                    #if DEBUG
                    print("❌ [发送] \(msgType) 失败: \(error.localizedDescription)")
                    #endif
                } else {
                    completion?(.success(()))
                }
            }
        }
    }

    private func handlePairingPrepare(_ json: [String: Any]) {
        guard RelayCrypto.matchesPendingPairingRequest(
            responseMessageId: json["messageId"] as? String,
            pendingMessageId: pendingPairingMessageId
        ) else {
            #if DEBUG
            print("ℹ️ [配对] 忽略不属于当前请求的 prepare")
            #endif
            return
        }
        guard (json["protocolVersion"] as? NSNumber)?.intValue == RelayCrypto.protocolVersion,
              let pairingSessionId = json["pairingSessionId"] as? String,
              RelayCrypto.isValidPairingSessionId(pairingSessionId),
              let expiresAt = json["expiresAt"] as? NSNumber,
              expiresAt.doubleValue > Date().timeIntervalSince1970 * 1000,
              let server = json["server"] as? [String: Any],
              server["role"] as? String == "server",
              let serverDeviceId = server["deviceId"] as? String,
              let serverDeviceName = server["deviceName"] as? String,
              let serverPublicKey = server["pairingPublicKey"] as? String else {
            finishPairing(.failure(ConnectionManagerError.invalidPairingResponse))
            return
        }
        if let existingSession = pendingPairingSessionId {
            if existingSession != pairingSessionId {
                #if DEBUG
                print("ℹ️ [配对] 忽略过期的 prepare")
                #endif
            }
            return
        }
        guard let privateKey = pendingPairingPrivateKey,
              let messageId = pendingPairingMessageId,
              let store = pairingStore,
              pairingCompletion != nil else {
            finishPairing(.failure(ConnectionManagerError.invalidPairingResponse))
            return
        }

        do {
            let key = try RelayCrypto.deriveSharedKey(
                privateKey: privateKey,
                peerPublicKey: serverPublicKey,
                localDeviceId: deviceId,
                peerDeviceId: serverDeviceId
            )
            let remoteMac = RemoteMac(
                deviceId: serverDeviceId,
                deviceName: serverDeviceName,
                online: true,
                encryptionKey: key
            )
            let provisional = PairedMac(
                deviceId: serverDeviceId,
                deviceName: serverDeviceName,
                ip: "relay",
                port: 8080,
                encryptionKey: key,
                supportRelay: true,
                keyProtocolVersion: RelayCrypto.protocolVersion
            )
            guard store.preparePairing(
                provisional,
                messageId: messageId,
                pairingSessionId: pairingSessionId
            ) else {
                sendPairingAbort(
                    messageId: messageId,
                    pairingSessionId: pairingSessionId,
                    reasonCode: "CLIENT_PERSIST_FAILED"
                )
                finishPairing(.failure(ConnectionManagerError.pairingPreparePersistenceFailed))
                return
            }

            pendingPairingSessionId = pairingSessionId
            pendingPairingRemoteMac = remoteMac
            pendingPairingServerPublicKey = serverPublicKey
            pendingPairingPrivateKey = nil
            let serverDeadline = Date(timeIntervalSince1970: expiresAt.doubleValue / 1000)
                .addingTimeInterval(5)
            if pairingDeadline == nil || serverDeadline > pairingDeadline! {
                pairingDeadline = serverDeadline
                schedulePairingTimeout(requestGeneration: pairingRequestGeneration)
            }

            let commit: [String: Any] = [
                "type": PairingTransactionPolicy.outboundMessageType(afterPrepareSaved: true),
                "messageId": messageId,
                "pairingSessionId": pairingSessionId,
            ]
            let requestGeneration = pairingRequestGeneration
            // URLSession 的回调无法证明 relay 一定没收到：调用 send 前就进入不确定区。
            pairingCommitMayHaveBeenSent = true
            send(commit) { [weak self] result in
                guard let self, self.pairingRequestGeneration == requestGeneration else { return }
                switch result {
                case .success:
                    break
                case .failure:
                    self.sendPairingAbort(reasonCode: "CLIENT_COMMIT_SEND_FAILED")
                    self.requestPairingReconciliation(requestGeneration: requestGeneration)
                }
            }
        } catch {
            sendPairingAbort(
                messageId: messageId,
                pairingSessionId: pairingSessionId,
                reasonCode: "CLIENT_KEY_DERIVATION_FAILED"
            )
            finishPairing(.failure(error))
        }
    }

    private func handlePairingCommitted(_ json: [String: Any]) {
        let responseMessageId = json["messageId"] as? String
        let responseSessionId = json["pairingSessionId"] as? String
        let messageMatches = RelayCrypto.matchesPendingPairingRequest(
            responseMessageId: responseMessageId,
            pendingMessageId: pendingPairingMessageId
        )
        let sessionMatches = responseSessionId == pendingPairingSessionId &&
            RelayCrypto.isValidPairingSessionId(responseSessionId)
        guard messageMatches, sessionMatches,
              let messageId = responseMessageId,
              let sessionId = responseSessionId else {
            #if DEBUG
            print("ℹ️ [配对] 忽略过期的 pairing_committed")
            #endif
            return
        }
        guard (json["protocolVersion"] as? NSNumber)?.intValue == RelayCrypto.protocolVersion,
              let server = json["server"] as? [String: Any],
              let remoteMac = pendingPairingRemoteMac,
              server["deviceId"] as? String == remoteMac.deviceId,
              server["pairingPublicKey"] as? String == pendingPairingServerPublicKey else {
            requestPairingReconciliation(
                requestGeneration: pairingRequestGeneration
            )
            return
        }
        let finalized = pairingStore?.finalizePreparedPairing(
            messageId: messageId,
            pairingSessionId: sessionId
        ) != nil
        guard PairingTransactionPolicy.canReportSuccess(
            responseType: "pairing_committed",
            messageMatches: messageMatches,
            sessionMatches: sessionMatches,
            localFinalizeSucceeded: finalized
        ) else {
            requestPairingReconciliation(
                requestGeneration: pairingRequestGeneration
            )
            return
        }
        finishPairing(.success(remoteMac), cleanup: .alreadyFinalized)
    }

    private func handlePairingAborted(_ json: [String: Any]) {
        guard RelayCrypto.matchesPendingPairingRequest(
                  responseMessageId: json["messageId"] as? String,
                  pendingMessageId: pendingPairingMessageId
              ),
              json["pairingSessionId"] as? String == pendingPairingSessionId else {
            #if DEBUG
            print("ℹ️ [配对] 忽略过期的 pairing_aborted")
            #endif
            return
        }
        let message = json["message"] as? String ?? "配对已取消"
        finishPairing(.failure(NSError(
            domain: "ConnectionManager",
            code: -6,
            userInfo: [NSLocalizedDescriptionKey: message]
        )))
    }

    private func sendPairingAbort(reasonCode: String) {
        guard let messageId = pendingPairingMessageId,
              let sessionId = pendingPairingSessionId else { return }
        sendPairingAbort(
            messageId: messageId,
            pairingSessionId: sessionId,
            reasonCode: reasonCode
        )
    }

    private func sendPairingAbort(
        messageId: String,
        pairingSessionId: String,
        reasonCode: String
    ) {
        guard RelayCrypto.isValidPairingSessionId(pairingSessionId) else { return }
        send([
            "type": "pairing_abort",
            "messageId": messageId,
            "pairingSessionId": pairingSessionId,
            "reasonCode": reasonCode,
        ])
    }

    private func finishDelivery(messageId: String, result: Result<Void, Error>) {
        guard let pending = pendingDeliveries.removeValue(forKey: messageId) else { return }
        pending.timeout.cancel()
        pending.completion(result)
    }

    private func finishPairing(
        _ result: Result<RemoteMac, Error>,
        cleanup: PairingCleanup = .rollbackProvisional
    ) {
        var finalResult = result
        if cleanup == .rollbackProvisional,
           let messageId = pendingPairingMessageId,
           let sessionId = pendingPairingSessionId,
           pairingStore?.rollbackPreparedPairing(
               messageId: messageId,
               pairingSessionId: sessionId
           ) != true {
            finalResult = .failure(ConnectionManagerError.pairingRollbackFailed)
        }
        let completion = pairingCompletion
        pairingTimeoutWorkItem?.cancel()
        pairingTimeoutWorkItem = nil
        pairingAuthorityPollWorkItem?.cancel()
        pairingAuthorityPollWorkItem = nil
        pairingCompletion = nil
        pairingStore = nil
        pendingPairingPrivateKey = nil
        pendingPairingMessageId = nil
        pendingPairingSessionId = nil
        pendingPairingRemoteMac = nil
        pendingPairingServerPublicKey = nil
        pairingCommitMayHaveBeenSent = false
        pairingDeadline = nil
        pairingReconciliationInFlight = false
        pairingAuthorityPollAttempt = 0
        pairingRequestGeneration += 1
        completion?(finalResult)
    }

    private func schedulePairingTimeout(requestGeneration: Int) {
        pairingTimeoutWorkItem?.cancel()
        let delay = max(pairingDeadline?.timeIntervalSinceNow ?? 40, 0.001)
        let work = DispatchWorkItem { [weak self] in
            guard let self,
                  self.pairingRequestGeneration == requestGeneration,
                  self.pairingCompletion != nil else { return }
            if let deadline = self.pairingDeadline, deadline > Date() {
                self.schedulePairingTimeout(requestGeneration: requestGeneration)
                return
            }
            if PairingTransactionPolicy.shouldReconcileAuthorityOnTimeout(
                commitMayHaveBeenSent: self.pairingCommitMayHaveBeenSent
            ) {
                self.requestPairingReconciliation(requestGeneration: requestGeneration)
            } else {
                self.sendPairingAbort(reasonCode: "CLIENT_TIMEOUT")
                self.finishPairing(.failure(ConnectionManagerError.pairingTimedOut))
            }
        }
        pairingTimeoutWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func requestPairingReconciliation(requestGeneration: Int) {
        guard !pairingReconciliationInFlight else { return }
        pairingReconciliationInFlight = true
        requestTrustSync()
        schedulePairingAuthorityPoll(requestGeneration: requestGeneration)
    }

    private func schedulePairingAuthorityPoll(requestGeneration: Int? = nil) {
        guard pairingAuthorityPollWorkItem == nil else { return }
        let delay = PairingTransactionPolicy.reconciliationBackoff(
            attempt: pairingAuthorityPollAttempt
        )
        pairingAuthorityPollAttempt += 1
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.pairingAuthorityPollWorkItem = nil
            if let requestGeneration,
               self.pairingRequestGeneration != requestGeneration { return }
            guard self.isRegistered else { return }
            self.requestTrustSync()
            self.schedulePairingAuthorityPoll(requestGeneration: requestGeneration)
        }
        pairingAuthorityPollWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func reconcileLivePairing(
        serverDeviceIds: Set<String>,
        pendingAuthorities: [PendingPairingAuthority]
    ) -> PairingReconciliationAction {
        guard pairingReconciliationInFlight,
              let messageId = pendingPairingMessageId,
              let sessionId = pendingPairingSessionId,
              let remoteMac = pendingPairingRemoteMac,
              let store = pairingStore else { return .none }

        let matchingPending = pendingAuthorities.contains {
            $0.messageId == messageId &&
                $0.pairingSessionId == sessionId &&
                $0.peerDeviceId == remoteMac.deviceId &&
                PairingTransactionPolicy.shouldPreserveForAuthorityStatus($0.status)
        }
        if matchingPending {
            return .wait
        }
        pairingReconciliationInFlight = false
        if serverDeviceIds.contains(remoteMac.deviceId) {
            guard store.finalizePreparedPairing(
                messageId: messageId,
                pairingSessionId: sessionId
            ) != nil else {
                finishPairing(
                    .failure(ConnectionManagerError.pairingFinalizePersistenceFailed),
                    cleanup: .retainProvisional
                )
                return .finalize
            }
            finishPairing(.success(remoteMac), cleanup: .alreadyFinalized)
            return .finalize
        } else {
            guard store.rollbackPreparedPairing(
                messageId: messageId,
                pairingSessionId: sessionId
            ) else {
                finishPairing(
                    .failure(ConnectionManagerError.pairingRollbackFailed),
                    cleanup: .retainProvisional
                )
                return .rollback
            }
            finishPairing(
                .failure(ConnectionManagerError.pairingNotCommitted),
                cleanup: .alreadyFinalized
            )
            return .rollback
        }
    }

    private func finishUnpair(targetDeviceId: String, result: Result<Void, Error>) {
        guard let pending = pendingUnpairs.removeValue(forKey: targetDeviceId) else { return }
        pending.timeout.cancel()
        pending.completion(result)
    }

    private func failAllPendingUnpairs(message: String) {
        let error = NSError(
            domain: "ConnectionManager",
            code: -5,
            userInfo: [NSLocalizedDescriptionKey: message]
        )
        for targetDeviceId in Array(pendingUnpairs.keys) {
            finishUnpair(targetDeviceId: targetDeviceId, result: .failure(error))
        }
    }

    private func failAllPendingOperations(with error: Error) {
        for messageId in Array(pendingDeliveries.keys) {
            finishDelivery(messageId: messageId, result: .failure(error))
        }
        for targetDeviceId in Array(pendingUnpairs.keys) {
            finishUnpair(targetDeviceId: targetDeviceId, result: .failure(error))
        }
    }

    private func register() {
        let authToken: String
        do {
            authToken = try RelayCredentialStore.shared.authToken()
            deviceId = try DeviceIDManager.shared.getDeviceId(authToken: authToken)
        } catch {
            let message = error.localizedDescription
            terminalConnectionError = message
            connectionError = message
            lastSendError = message
            disconnect()
            connectionError = message
            return
        }
        let message: [String: Any] = [
            "type": "register",
            "protocolVersion": 2,
            "role": "client",
            "deviceId": deviceId,
            "deviceName": deviceName,
            "authToken": authToken,
            "platform": "ios",
        ]
        send(message)
    }

    // MARK: - 消息接收

    private func receiveMessage(on socket: URLSessionWebSocketTask) {
        socket.receive { [weak self, weak socket] result in
            Task { @MainActor [weak self, weak socket] in
                guard let self, let socket, self.webSocket === socket else { return }

                switch result {
                case .success(let message):
                    switch message {
                    case .string(let text):
                        self.handleMessage(text)
                    case .data(let data):
                        if let text = String(data: data, encoding: .utf8) {
                            self.handleMessage(text)
                        }
                    @unknown default:
                        break
                    }
                    self.receiveMessage(on: socket)

                case .failure(let error):
                    #if DEBUG
                    print("❌ [接收] 失败: \(error.localizedDescription)")
                    #endif
                    self.handleDisconnection(
                        reason: "receiveMessage: \(error.localizedDescription)",
                        socket: socket
                    )
                }
            }
        }
    }

    private func handleMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = json["type"] as? String
        else { return }

        switch type {
        case "connected":
            #if DEBUG
            print("✅ [连接] 已连接到中继服务器")
            #endif
            connectionError = nil
            isRegistered = false
            register()

        case "registered":
            #if DEBUG
            print("✅ [连接] 注册成功")
            #endif
            connectionState = .connected
            isRegistered = true
            reconnectAttempts = 0
            terminalConnectionError = nil
            startHeartbeat()
            requestTrustSync()
            sendScreenInfo()

        case "relay":
            guard let from = json["from"] as? String,
                  let envelope = json["data"] as? [String: Any],
                  let device = currentDevice,
                  device.deviceId == from,
                  device.keyProtocolVersion == RelayCrypto.protocolVersion,
                  !device.encryptionKey.isEmpty
            else {
                #if DEBUG
                print("⚠️ [中继] 拒绝非当前配对设备或无密钥消息")
                #endif
                return
            }
            do {
                let command = try RelayCrypto.decrypt(
                    envelope,
                    keyHex: device.encryptionKey,
                    from: from,
                    to: deviceId,
                    replayCache: replayCache
                )
                guard let commandType = command["type"] as? String else { return }
                if let replyTo = RelayCrypto.finalAckReplyTo(command) {
                    finishDelivery(messageId: replyTo, result: .success(()))
                } else if commandType == "delivery_failed", let replyTo = command["replyTo"] as? String {
                    let failure: ConnectionManagerError = (command["code"] as? String) == "ACCESSIBILITY_DENIED"
                        ? .desktopAccessibilityDenied
                        : .desktopPasteFailed
                    finishDelivery(messageId: replyTo, result: .failure(failure))
                } else if (commandType == "remote_command" || commandType == "command"),
                   let action = command["action"] as? String {
                    onRemoteCommand?(action, command)
                } else if commandType == "error", let errorMessage = command["message"] as? String {
                    lastSendError = "发送失败：\(errorMessage)"
                } else if let data = try? JSONSerialization.data(withJSONObject: command),
                          let string = String(data: data, encoding: .utf8) {
                    onMessageReceived?(from, string)
                }
            } catch {
                #if DEBUG
                print("⚠️ [中继] 消息认证失败: \(error.localizedDescription)")
                #endif
            }

        case "server_online":
            #if DEBUG
            print("🖥️ [状态] 服务器上线")
            #endif
            requestTrustSync()

        case "server_offline":
            if let serverId = json["serverId"] as? String {
                #if DEBUG
                print("🖥️ [状态] 服务器离线: \(serverId)")
                #endif
                requestTrustSync()
            }

        case "heartbeat_ack":
            break

        case "error":
            if let errorMsg = json["message"] as? String {
                let errorCode = json["code"] as? String
                let errorData = json["data"] as? [String: Any]
                let failedMessageId = (json["messageId"] as? String) ?? (errorData?["messageId"] as? String)
                #if DEBUG
                print("❌ [服务器] 错误: \(errorMsg)")
                #endif
                if RelayCrypto.matchesPendingPairingRequest(
                    responseMessageId: failedMessageId,
                    pendingMessageId: pendingPairingMessageId
                ) {
                    let error = NSError(
                        domain: "ConnectionManager",
                        code: -1,
                        userInfo: [NSLocalizedDescriptionKey: errorMsg]
                    )
                    if PairingTransactionPolicy.shouldReconcileAfterAmbiguousOutcome(
                        commitMayHaveBeenSent: pairingCommitMayHaveBeenSent
                    ) {
                        #if DEBUG
                        print("ℹ️ [配对] commit 结果不确定，保留 provisional 并核对服务端状态: \(errorCode ?? "SERVER_ERROR")")
                        #endif
                        requestPairingReconciliation(
                            requestGeneration: pairingRequestGeneration
                        )
                    } else {
                        finishPairing(.failure(error))
                    }
                } else if let failedMessageId {
                    finishDelivery(
                        messageId: failedMessageId,
                        result: .failure(NSError(
                            domain: "ConnectionManager",
                            code: -4,
                            userInfo: [NSLocalizedDescriptionKey: errorMsg]
                        ))
                    )
                } else if !pendingUnpairs.isEmpty {
                    failAllPendingUnpairs(message: errorMsg)
                } else if pairingCompletion != nil {
                    #if DEBUG
                    print("ℹ️ [配对] 忽略未关联当前请求的错误响应")
                    #endif
                } else {
                    // 非配对场景的错误（如目标 Mac 离线）
                    let userMsg = errorMsg == "目标设备离线"
                        ? "电脑端未在线，请确认 Mac 应用已启动"
                        : "发送失败：\(errorMsg)"
                    lastSendError = userMsg
                }
                if errorCode == "UPGRADE_REQUIRED" || errorCode == "AUTH_FAILED" ||
                    errorCode == "INVALID_REGISTRATION" {
                    let message: String
                    switch errorCode {
                    case "UPGRADE_REQUIRED":
                        message = "当前客户端版本已停用，请升级后重试"
                    case "INVALID_REGISTRATION":
                        message = "设备注册信息无效，已停止自动重连"
                    default:
                        message = "设备安全认证失败，已停止自动重连"
                    }
                    terminalConnectionError = message
                    connectionError = message
                    lastSendError = message
                    disconnect()
                    connectionError = message
                }
            }

        case "pairing_prepare_client":
            handlePairingPrepare(json)

        case "pairing_committed":
            handlePairingCommitted(json)

        case "pairing_aborted":
            handlePairingAborted(json)

        case "trust_list":
            if let devices = json["devices"] as? [[String: Any]] {
                var macs: [RemoteMac] = []
                for device in devices {
                    if let id = device["id"] as? String,
                       let name = device["name"] as? String
                    {
                        macs.append(RemoteMac(deviceId: id, deviceName: name, online: true))
                    }
                }
                let pendingAuthorities: [PendingPairingAuthority] =
                    (json["pendingPairings"] as? [[String: Any]] ?? []).compactMap { item in
                        guard let messageId = item["messageId"] as? String,
                              RelayCrypto.matchesPendingPairingRequest(
                                  responseMessageId: messageId,
                                  pendingMessageId: messageId
                              ),
                              let sessionId = item["pairingSessionId"] as? String,
                              RelayCrypto.isValidPairingSessionId(sessionId),
                              let peerDeviceId = item["peerDeviceId"] as? String,
                              !peerDeviceId.isEmpty,
                              let status = item["status"] as? String,
                              !status.isEmpty else { return nil }
                        if !["pending", "committing", "cancelling"].contains(status) {
                            #if DEBUG
                            print("⚠️ [配对] 未知权威事务状态，保留 provisional: \(status)")
                            #endif
                        }
                        return PendingPairingAuthority(
                            messageId: messageId,
                            pairingSessionId: sessionId,
                            peerDeviceId: peerDeviceId,
                            status: status,
                            expiresAt: (item["expiresAt"] as? NSNumber)?.int64Value ?? 0
                        )
                    }
                let shouldReconcilePending = pairingReconciliationInFlight || pairingCompletion == nil
                var liveAction: PairingReconciliationAction = .none
                if pairingReconciliationInFlight {
                    liveAction = reconcileLivePairing(
                        serverDeviceIds: Set(macs.map(\.deviceId)),
                        pendingAuthorities: pendingAuthorities
                    )
                }
                let managerAction = onTrustListSync?(
                    macs,
                    pendingAuthorities,
                    shouldReconcilePending
                ) ?? .none
                if liveAction == .wait || managerAction == .wait {
                    schedulePairingAuthorityPoll(
                        requestGeneration: pairingCompletion == nil ? nil : pairingRequestGeneration
                    )
                } else {
                    pairingAuthorityPollWorkItem?.cancel()
                    pairingAuthorityPollWorkItem = nil
                    pairingAuthorityPollAttempt = 0
                }
            }

        case "device_unpaired":
            if let from = json["from"] as? String {
                #if DEBUG
                print("💔 [配对] 收到解除配对: \(from)")
                #endif
                onDeviceUnpaired?(from)
            }

        case "unpair_success":
            if let targetDeviceId = json["targetDeviceId"] as? String {
                finishUnpair(targetDeviceId: targetDeviceId, result: .success(()))
            }
            #if DEBUG
            print("✅ [配对] 解除成功")
            #endif

        case "relay_accepted", "ack":
            // relay_accepted 只是中继层确认，不完成用户消息。
            break

        case "server_list":
            if let servers = json["servers"] as? [[String: Any]] {
                let list: [OnlineServerInfo] = servers.compactMap { server in
                    guard let deviceId = server["deviceId"] as? String,
                          let deviceName = server["deviceName"] as? String
                    else { return nil }
                    let idleTime = server["idleTime"] as? Int ?? Int.max
                    return OnlineServerInfo(deviceId: deviceId, deviceName: deviceName, idleTime: idleTime)
                }
                #if DEBUG
                print("📋 [发现] 收到 server_list，共 \(list.count) 台设备")
                #endif
                onServerList?(list)
            }

        default:
            break
        }
    }

    // MARK: - 心跳

    private func startHeartbeat() {
        stopHeartbeat()
        heartbeatTimer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.sendHeartbeat()
            }
        }
        // 立即发送第一次
        sendHeartbeat()
    }

    private func sendHeartbeat() {
        guard let socket = webSocket else { return }
        // 应用层心跳：让 relay-server 更新 lastHeartbeat，维持在线状态（与 Android 对齐）
        send(["type": "heartbeat"])
        // 协议层 ping：检测 TCP 连接是否存活
        socket.sendPing { [weak self, weak socket] error in
            guard let error else { return }
            Task { @MainActor [weak self, weak socket] in
                guard let self, let socket, self.webSocket === socket else { return }
                #if DEBUG
                print("❌ [心跳] ping 失败: \(error.localizedDescription)")
                #endif
                self.handleDisconnection(reason: "ping failure", socket: socket)
            }
        }
    }

    private func stopHeartbeat() {
        heartbeatTimer?.invalidate()
        heartbeatTimer = nil
    }

    // MARK: - 重连

    private func handleDisconnection(
        reason: String = "unknown",
        socket: URLSessionWebSocketTask
    ) {
        #if DEBUG
        print("🔌 [连接] 断开: \(reason)")
        #endif

        // 忽略陈旧的断开通知，避免覆盖新连接。
        guard webSocket === socket else {
            #if DEBUG
            print("ℹ️ [连接] 忽略陈旧断开通知（新连接已建立）")
            #endif
            return
        }

        connectionState = .disconnected
        isRegistered = false
        webSocket = nil
        let oldSession = session
        session = nil
        stopHeartbeat()
        socket.cancel(with: .abnormalClosure, reason: reason.data(using: .utf8))
        oldSession?.invalidateAndCancel()
        finishPairing(
            .failure(ConnectionManagerError.notConnected),
            cleanup: pairingCommitMayHaveBeenSent ? .retainProvisional : .rollbackProvisional
        )
        failAllPendingOperations(with: ConnectionManagerError.notConnected)

        guard terminalConnectionError == nil else { return }

        // 不设次数上限：App 在前台时一直重试，进后台后系统会暂停计时器
        reconnectAttempts = min(reconnectAttempts + 1, 1000)
        let delay = Self.reconnectDelay(attempt: reconnectAttempts)
        #if DEBUG
        print("🔄 [重连] \(delay)s 后重试（第 \(reconnectAttempts) 次）")
        #endif

        reconnectTimer?.invalidate()
        reconnectTimer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.connect()
            }
        }
    }

    private func stopReconnectTimer() {
        reconnectTimer?.invalidate()
        reconnectTimer = nil
        reconnectAttempts = 0
    }

    /// 回到前台或网络变化时调用：断开则立即重连；看似连着则探测一次，
    /// 3 秒内没有回应就当作连接已死并立即重建。
    /// App 在后台被挂起后，连接通常已被对端丢弃，但本地状态仍是「已连接」。
    func checkAndReconnect() {
        guard terminalConnectionError == nil else { return }
        switch connectionState {
        case .disconnected:
            #if DEBUG
            print("🔄 [连接] 检测到断开，重连中...")
            #endif
            stopReconnectTimer()
            connect()
        case .connecting:
            break
        case .connected:
            guard let socket = webSocket else { return }
            let probe = LivenessProbe()
            let reconnectIfDead: (String) -> Void = { [weak self, weak socket] reason in
                guard let self, let socket, self.webSocket === socket else { return }
                self.handleDisconnection(reason: reason, socket: socket)
                self.stopReconnectTimer()
                self.connect()
            }
            socket.sendPing { error in
                Task { @MainActor in
                    probe.answered = true
                    if error != nil { reconnectIfDead("probe failed") }
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                if !probe.answered { reconnectIfDead("probe timeout") }
            }
        }
    }
}

// MARK: - URLSessionWebSocketDelegate

extension ConnectionManager: URLSessionWebSocketDelegate {
    nonisolated func urlSession(
        _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        #if DEBUG
        print("✅ [WebSocket] 连接已建立")
        #endif
        // 连接建立后等待服务器发送 "connected" 消息来确认
    }

    nonisolated func urlSession(
        _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
    ) {
        #if DEBUG
        print("🔌 [WebSocket] 连接已关闭: \(closeCode)")
        #endif
        Task { @MainActor [weak self, weak webSocketTask] in
            guard let self, let webSocketTask else { return }
            self.handleDisconnection(reason: "didCloseWith: \(closeCode)", socket: webSocketTask)
        }
    }
}

// MARK: - URLSessionTaskDelegate

extension ConnectionManager: URLSessionTaskDelegate {
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error, let webSocketTask = task as? URLSessionWebSocketTask {
            #if DEBUG
            print("❌ [WebSocket] 协议错误: \(error.localizedDescription)")
            #endif
            Task { @MainActor [weak self, weak webSocketTask] in
                guard let self, let webSocketTask else { return }
                guard self.webSocket === webSocketTask else { return }
                self.connectionError = error.localizedDescription
                self.handleDisconnection(
                    reason: "didCompleteWithError: \(error.localizedDescription)",
                    socket: webSocketTask
                )
            }
        }
    }
}

private enum PairingCleanup {
    case rollbackProvisional
    case retainProvisional
    case alreadyFinalized
}

private enum ConnectionManagerError: LocalizedError {
    case notConnected
    case serializationFailed
    case repairRequired
    case deliveryTimedOut
    case desktopAccessibilityDenied
    case desktopPasteFailed
    case unpairTimedOut
    case operationInProgress
    case pairingTimedOut
    case invalidPairingResponse
    case pairingReconciliationPending
    case pairingPreparePersistenceFailed
    case pairingCommitSendFailed
    case pairingFinalizePersistenceFailed
    case pairingRollbackFailed
    case pairingReconciliationTimedOut
    case pairingNotCommitted
    case pairingCancelled

    var errorDescription: String? {
        switch self {
        case .notConnected:
            return "未连接到中继服务器"
        case .serializationFailed:
            return "消息序列化失败"
        case .repairRequired:
            return "目标设备需要使用新版客户端重新配对"
        case .deliveryTimedOut:
            return "电脑端未在限时内确认收到"
        case .desktopAccessibilityDenied:
            return "电脑端未开启辅助功能权限"
        case .desktopPasteFailed:
            return "电脑端粘贴失败"
        case .unpairTimedOut:
            return "解除配对请求超时"
        case .operationInProgress:
            return "同一操作正在处理中"
        case .pairingTimedOut:
            return "配对请求超时，请重试"
        case .invalidPairingResponse:
            return "配对响应缺少有效会话标识"
        case .pairingReconciliationPending:
            return "正在核对上次未完成的配对，请稍后重试"
        case .pairingPreparePersistenceFailed:
            return "无法安全保存配对预提交"
        case .pairingCommitSendFailed:
            return "配对确认发送失败"
        case .pairingFinalizePersistenceFailed:
            return "服务端已确认配对，本地正在恢复保存状态"
        case .pairingRollbackFailed:
            return "配对本地回滚失败，请重启应用后重试"
        case .pairingReconciliationTimedOut:
            return "配对状态核对超时，将在重连后自动恢复"
        case .pairingNotCommitted:
            return "配对未获服务端确认"
        case .pairingCancelled:
            return "配对已取消"
        }
    }
}

private struct PendingDelivery {
    let completion: (Result<Void, Error>) -> Void
    let timeout: DispatchWorkItem
}

private struct PendingUnpair {
    let completion: (Result<Void, Error>) -> Void
    let timeout: DispatchWorkItem
}

// MARK: - 在线设备信息（用于自动切换）

struct OnlineServerInfo {
    let deviceId: String
    let deviceName: String
    let idleTime: Int  // 秒，距上次活跃的时间
}

// MARK: - 远程 Mac 模型

struct RemoteMac: Identifiable {
    let id: String
    let deviceId: String
    let deviceName: String
    let online: Bool
    let encryptionKey: String?

    init(deviceId: String, deviceName: String, online: Bool, encryptionKey: String? = nil) {
        self.id = deviceId
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.online = online
        self.encryptionKey = encryptionKey
    }
}

/// 前台探测的结果标记，只在主线程读写。
@MainActor
private final class LivenessProbe {
    var answered = false
}
