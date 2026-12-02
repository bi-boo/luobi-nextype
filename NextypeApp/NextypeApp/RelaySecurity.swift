import CryptoKit
import Foundation
import Security

enum RelaySecurityError: LocalizedError {
    case credentialUnavailable
    case credentialCorrupted
    case invalidKey
    case invalidEnvelope
    case staleMessage
    case replayedMessage
    case authenticationFailed

    var errorDescription: String? {
        switch self {
        case .credentialUnavailable: return "无法安全保存设备凭据"
        case .credentialCorrupted: return "设备安全凭据已损坏，已停止连接"
        case .invalidKey: return "配对密钥无效，请重新配对"
        case .invalidEnvelope: return "消息格式无效"
        case .staleMessage: return "消息已过期"
        case .replayedMessage: return "检测到重复消息"
        case .authenticationFailed: return "消息认证失败"
        }
    }
}

final class RelayCredentialStore {
    static let shared = RelayCredentialStore()

    private let service = "com.nextype.app.relay"
    private let account = "relay-auth-token-v2"
    private var cachedToken: String?

    private init() {}

    func authToken() throws -> String {
        if let cachedToken { return cachedToken }
        if let existing = read() {
            guard RelayCrypto.isValidAuthToken(existing) else {
                throw RelaySecurityError.credentialCorrupted
            }
            cachedToken = existing
            return existing
        }

        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw RelaySecurityError.credentialUnavailable
        }
        let token = Data(bytes).base64URLEncodedString()
        try write(token)
        cachedToken = token
        return token
    }

    private func query() -> [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account
        ]
    }

    private func read() -> String? {
        var query = query()
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data,
              let token = String(data: data, encoding: .utf8) else { return nil }
        return token
    }

    private func write(_ token: String) throws {
        guard let data = token.data(using: .utf8) else { throw RelaySecurityError.credentialUnavailable }
        var item = query()
        item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        item[kSecValueData] = data
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw RelaySecurityError.credentialUnavailable }
    }
}

enum RelayV2StorageKeys {
    static let pairedMacsAccount = "nextype_paired_macs_v2"
    static let lastConnectedAccount = "nextype_last_connected_device_id_v2"
    static let skipPairingPreference = "skipPairingV2"
}

final class RelayReplayCache {
    private let capacity = 1024
    private var ids = Set<String>()
    private var order: [String] = []

    func accept(_ id: String) -> Bool {
        guard !ids.contains(id) else { return false }
        ids.insert(id)
        order.append(id)
        if order.count > capacity {
            ids.remove(order.removeFirst())
        }
        return true
    }
}

enum RelayCrypto {
    static let protocolVersion = 2
    private static let algorithm = "A256GCM"
    private static let maxClockSkewMs: Int64 = 5 * 60 * 1000

    static func deviceId(fromAuthToken authToken: String) throws -> String {
        guard !authToken.isEmpty else { throw RelaySecurityError.credentialUnavailable }
        let digest = SHA256.hash(data: Data("nextype-device-v2\0\(authToken)".utf8))
        return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    static func finalAckReplyTo(_ payload: [String: Any]) -> String? {
        guard payload["type"] as? String == "ack",
              let replyTo = payload["replyTo"] as? String,
              !replyTo.isEmpty else { return nil }
        return replyTo
    }

    static func isValidPairingSessionId(_ value: String?) -> Bool {
        guard let value, value.count == 32 else { return false }
        return value.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) ||
                (48...57).contains($0) || $0 == 95 || $0 == 45
        }
    }

    static func matchesPendingPairingRequest(
        responseMessageId: String?,
        pendingMessageId: String?
    ) -> Bool {
        guard let responseMessageId,
              let pendingMessageId,
              (16...128).contains(responseMessageId.utf8.count),
              responseMessageId.utf8.allSatisfy({
                  (65...90).contains($0) || (97...122).contains($0) ||
                      (48...57).contains($0) || $0 == 95 || $0 == 45
              }) else { return false }
        return responseMessageId == pendingMessageId
    }

    static func isValidAuthToken(_ value: String) -> Bool {
        guard (43...128).contains(value.utf8.count) else { return false }
        return value.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) ||
                (48...57).contains($0) || $0 == 95 || $0 == 45
        }
    }

    static func generatePairingKeyPair() -> (privateKey: String, publicKey: String) {
        let key = P256.KeyAgreement.PrivateKey()
        return (
            key.rawRepresentation.base64EncodedString(),
            key.publicKey.x963Representation.base64EncodedString()
        )
    }

    static func newMessageId() throws -> String {
        try randomData(count: 18).base64URLEncodedString()
    }

    static func deriveSharedKey(
        privateKey: String,
        peerPublicKey: String,
        localDeviceId: String,
        peerDeviceId: String
    ) throws -> String {
        guard let privateData = Data(base64Encoded: privateKey),
              let publicData = Data(base64Encoded: peerPublicKey) else {
            throw RelaySecurityError.invalidKey
        }
        let localPrivate = try P256.KeyAgreement.PrivateKey(rawRepresentation: privateData)
        let remotePublic = try P256.KeyAgreement.PublicKey(x963Representation: publicData)
        let secret = try localPrivate.sharedSecretFromKeyAgreement(with: remotePublic)
        let ids = [localDeviceId, peerDeviceId].sorted()
        let saltInput = Data("\(ids[0])\0\(ids[1])".utf8)
        let salt = Data(SHA256.hash(data: saltInput))
        let key = secret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: salt,
            sharedInfo: Data("nextype-e2e-v2".utf8),
            outputByteCount: 32
        )
        return key.withUnsafeBytes { Data($0).map { String(format: "%02x", $0) }.joined() }
    }

    static func encrypt(
        _ payload: [String: Any],
        keyHex: String,
        from: String,
        to: String
    ) throws -> [String: Any] {
        let key = try symmetricKey(keyHex)
        let messageId = try randomData(count: 18).base64URLEncodedString()
        let sentAt = Int64(Date().timeIntervalSince1970 * 1000)
        let aad = Data(aad(from: from, to: to, messageId: messageId, sentAt: sentAt).utf8)
        let plaintext = try JSONSerialization.data(withJSONObject: payload)
        let nonce = AES.GCM.Nonce()
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: nonce, authenticating: aad)
        let ciphertext = sealed.ciphertext + sealed.tag
        return [
            "version": protocolVersion,
            "algorithm": algorithm,
            "nonce": Data(nonce).base64EncodedString(),
            "ciphertext": ciphertext.base64EncodedString(),
            "messageId": messageId,
            "sentAt": sentAt
        ]
    }

    static func decrypt(
        _ envelope: [String: Any],
        keyHex: String,
        from: String,
        to: String,
        replayCache: RelayReplayCache
    ) throws -> [String: Any] {
        guard envelope["version"] as? Int == protocolVersion,
              envelope["algorithm"] as? String == algorithm,
              let nonceText = envelope["nonce"] as? String,
              let nonceData = Data(base64Encoded: nonceText), nonceData.count == 12,
              let ciphertextText = envelope["ciphertext"] as? String,
              let encrypted = Data(base64Encoded: ciphertextText), encrypted.count >= 16,
              let messageId = envelope["messageId"] as? String, messageId.count >= 16,
              let sentAtNumber = envelope["sentAt"] as? NSNumber else {
            throw RelaySecurityError.invalidEnvelope
        }
        let sentAt = sentAtNumber.int64Value
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        guard abs(now - sentAt) <= maxClockSkewMs else { throw RelaySecurityError.staleMessage }
        let key = try symmetricKey(keyHex)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let box = try AES.GCM.SealedBox(
            nonce: nonce,
            ciphertext: encrypted.dropLast(16),
            tag: encrypted.suffix(16)
        )
        let aad = Data(aad(from: from, to: to, messageId: messageId, sentAt: sentAt).utf8)
        let plaintext: Data
        do {
            plaintext = try AES.GCM.open(box, using: key, authenticating: aad)
        } catch {
            throw RelaySecurityError.authenticationFailed
        }
        guard let object = try JSONSerialization.jsonObject(with: plaintext) as? [String: Any] else {
            throw RelaySecurityError.invalidEnvelope
        }
        guard replayCache.accept(messageId) else { throw RelaySecurityError.replayedMessage }
        return object
    }

    private static func symmetricKey(_ hex: String) throws -> SymmetricKey {
        guard let data = Data(hex: hex), data.count == 32 else { throw RelaySecurityError.invalidKey }
        return SymmetricKey(data: data)
    }

    private static func randomData(count: Int) throws -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else {
            throw RelaySecurityError.credentialUnavailable
        }
        return Data(bytes)
    }

    private static func aad(from: String, to: String, messageId: String, sentAt: Int64) -> String {
        "nextype-relay-v2|\(from)|\(to)|\(messageId)|\(sentAt)"
    }
}

private extension Data {
    init?(hex: String) {
        guard hex.count == 64 else { return nil }
        var bytes = [UInt8]()
        bytes.reserveCapacity(hex.count / 2)
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            guard let byte = UInt8(hex[index..<next], radix: 16) else { return nil }
            bytes.append(byte)
            index = next
        }
        self.init(bytes)
    }

    func base64URLEncodedString() -> String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
