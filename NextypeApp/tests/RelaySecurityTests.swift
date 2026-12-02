import Foundation

@main
enum RelaySecurityTests {
    private struct TestPairingRecord: Codable {
        let deviceId: String
        let key: String
    }

    static func main() throws {
        let fixedVectorDeviceId = try RelayCrypto.deviceId(fromAuthToken: String(repeating: "A", count: 43))
        precondition(
            fixedVectorDeviceId == "822b8f6d9b2a5c90775c01f60eb4fc97",
            "v2 设备身份固定向量不匹配"
        )
        precondition(
            RelayCrypto.finalAckReplyTo(["type": "relay_accepted", "messageId": "message-123"]) == nil,
            "中继接收确认被误当成最终 ACK"
        )
        precondition(
            RelayCrypto.finalAckReplyTo(["type": "ack", "replyTo": "message-123"]) == "message-123",
            "最终 ACK 没有关联到原消息"
        )
        precondition(
            RelayV2StorageKeys.pairedMacsAccount == "nextype_paired_macs_v2" &&
                RelayV2StorageKeys.lastConnectedAccount == "nextype_last_connected_device_id_v2" &&
                RelayV2StorageKeys.skipPairingPreference == "skipPairingV2",
            "v2 配对存储未与 1.x 隔离"
        )
        precondition(RelayCrypto.isValidPairingSessionId(String(repeating: "A", count: 32)))
        precondition(!RelayCrypto.isValidPairingSessionId(String(repeating: "A", count: 31)))
        precondition(!RelayCrypto.isValidPairingSessionId("invalid session id with spaces"))
        let oldPairingRequestId = "old_pairing_request_1234"
        let currentPairingRequestId = "new_pairing_request_5678"
        precondition(!RelayCrypto.matchesPendingPairingRequest(
            responseMessageId: oldPairingRequestId,
            pendingMessageId: currentPairingRequestId
        ), "旧 prepare 不应终止或完成新请求")
        precondition(RelayCrypto.matchesPendingPairingRequest(
            responseMessageId: currentPairingRequestId,
            pendingMessageId: currentPairingRequestId
        ), "当前配对响应未匹配当前请求")
        precondition(!RelayCrypto.matchesPendingPairingRequest(
            responseMessageId: "invalid id",
            pendingMessageId: "invalid id"
        ), "非法 messageId 不应被接受")
        precondition(RelayCrypto.isValidAuthToken(String(repeating: "A", count: 43)))
        precondition(!RelayCrypto.isValidAuthToken(String(repeating: "A", count: 42)))
        precondition(!RelayCrypto.isValidAuthToken(String(repeating: "A", count: 42) + "+"))

        precondition(
            PairingTransactionPolicy.outboundMessageType(afterPrepareSaved: false) == "pairing_abort",
            "本地预提交失败不应发 commit"
        )
        let provisionalRecord = TestPairingRecord(deviceId: "mac-new", key: "new-key")
        let initialPrepared = PairingTransactionPolicy.prepare(
            state: PairingStorageEnvelope<TestPairingRecord>(records: []),
            record: provisionalRecord,
            deviceId: provisionalRecord.deviceId,
            messageId: "pairing_request_1234",
            pairingSessionId: String(repeating: "S", count: 32),
            recordDeviceId: { $0.deviceId }
        )!
        precondition(initialPrepared.records.isEmpty, "prepare 阶段不应公开 provisional 设备")
        precondition(!PairingTransactionPolicy.canReportSuccess(
            responseType: "pairing_prepare_client",
            messageMatches: true,
            sessionMatches: true,
            localFinalizeSucceeded: true
        ), "prepare 不应被当成配对成功")
        precondition(!PairingTransactionPolicy.canReportSuccess(
            responseType: "pairing_committed",
            messageMatches: true,
            sessionMatches: true,
            localFinalizeSucceeded: false
        ), "本地 finalize 失败不应显示成功")
        let initialFinalized = PairingTransactionPolicy.finalize(
            state: initialPrepared,
            messageId: "pairing_request_1234",
            pairingSessionId: String(repeating: "S", count: 32),
            recordDeviceId: { $0.deviceId }
        )!
        precondition(initialFinalized.records.map(\.deviceId) == ["mac-new"])

        let oldRecord = TestPairingRecord(deviceId: "mac-a", key: "old-key")
        let replacementRecord = TestPairingRecord(deviceId: "mac-a", key: "new-key")
        let replacementPrepared = PairingTransactionPolicy.prepare(
            state: PairingStorageEnvelope(records: [oldRecord]),
            record: replacementRecord,
            deviceId: replacementRecord.deviceId,
            messageId: "pairing_request_5678",
            pairingSessionId: String(repeating: "T", count: 32),
            recordDeviceId: { $0.deviceId }
        )!
        precondition(replacementPrepared.records.first?.key == "old-key")
        let replacementRolledBack = PairingTransactionPolicy.rollback(
            state: replacementPrepared,
            messageId: "pairing_request_5678",
            pairingSessionId: String(repeating: "T", count: 32)
        )!
        precondition(replacementRolledBack.records.first?.key == "old-key")
        precondition(replacementRolledBack.pendingPairing == nil)
        precondition(PairingTransactionPolicy.shouldReconcileAuthorityOnTimeout(
            commitMayHaveBeenSent: true
        ))
        precondition(!PairingTransactionPolicy.mayRollbackWithoutAuthority(
            commitMayHaveBeenSent: true
        ))
        precondition(PairingTransactionPolicy.shouldReconcileAfterAmbiguousOutcome(
            commitMayHaveBeenSent: true
        ), "commit send failure 后必须进入权威对账")
        precondition(PairingTransactionPolicy.shouldReconcileAfterAmbiguousOutcome(
            commitMayHaveBeenSent: true
        ), "PAIRING_COMMIT_REPLAYED 等 error 后必须进入权威对账")
        precondition(!PairingTransactionPolicy.shouldReconcileAfterAmbiguousOutcome(
            commitMayHaveBeenSent: false
        ))
        precondition(!PairingTransactionPolicy.shouldApplyTrustReconciliation(
            livePairingActive: true,
            explicitlyRequestedByPairing: false
        ), "普通 trust_list 不应回滚 live pairing")
        precondition(PairingTransactionPolicy.shouldApplyTrustReconciliation(
            livePairingActive: true,
            explicitlyRequestedByPairing: true
        ))
        precondition(PairingTransactionPolicy.reconciliationAction(
            serverContainsDevice: false,
            matchingTransactionPending: true
        ) == .wait, "权威事务仍在时不应回滚 provisional")
        precondition(PairingTransactionPolicy.reconciliationAction(
            serverContainsDevice: true,
            matchingTransactionPending: true
        ) == .wait, "devices 中暂时可见但事务仍在 cancelling/committing 时不应提前 finalize")
        precondition(PairingTransactionPolicy.reconciliationAction(
            serverContainsDevice: true,
            matchingTransactionPending: false
        ) == .finalize)
        precondition(PairingTransactionPolicy.reconciliationAction(
            serverContainsDevice: false,
            matchingTransactionPending: false
        ) == .rollback)
        for status in ["committing", "cancelling"] {
            precondition(PairingTransactionPolicy.reconciliationAction(
                serverContainsDevice: true,
                matchingTransactionPending:
                    PairingTransactionPolicy.shouldPreserveForAuthorityStatus(status)
            ) == .wait, "\(status) 事务期间必须等待服务端终态")
        }
        precondition((0...4).map(PairingTransactionPolicy.reconciliationBackoff) == [2, 4, 8, 10, 10])
        precondition(PairingTransactionPolicy.shouldPreserveForAuthorityStatus("future_state"))
        precondition(!PairingTransactionPolicy.shouldPreserveForAuthorityStatus(""))
        precondition(UnpairTransactionPolicy.canStart(pendingOperationCount: 0))
        precondition(
            !UnpairTransactionPolicy.canStart(pendingOperationCount: 1),
            "unpair 错误无 messageId 时不能并发解除不同设备"
        )

        let alice = RelayCrypto.generatePairingKeyPair()
        let bob = RelayCrypto.generatePairingKeyPair()
        let aliceKey = try RelayCrypto.deriveSharedKey(
            privateKey: alice.privateKey,
            peerPublicKey: bob.publicKey,
            localDeviceId: "alice-device",
            peerDeviceId: "bob-device"
        )
        let bobKey = try RelayCrypto.deriveSharedKey(
            privateKey: bob.privateKey,
            peerPublicKey: alice.publicKey,
            localDeviceId: "bob-device",
            peerDeviceId: "alice-device"
        )
        precondition(aliceKey == bobKey, "ECDH 派生密钥不一致")

        let payload: [String: Any] = ["type": "clipboard", "content": "安全消息"]
        let envelope = try RelayCrypto.encrypt(
            payload,
            keyHex: aliceKey,
            from: "alice-device",
            to: "bob-device"
        )
        let replayCache = RelayReplayCache()
        let decrypted = try RelayCrypto.decrypt(
            envelope,
            keyHex: bobKey,
            from: "alice-device",
            to: "bob-device",
            replayCache: replayCache
        )
        precondition(decrypted["content"] as? String == "安全消息", "密文往返失败")

        do {
            _ = try RelayCrypto.decrypt(
                envelope,
                keyHex: bobKey,
                from: "alice-device",
                to: "bob-device",
                replayCache: replayCache
            )
            preconditionFailure("重放消息未被拒绝")
        } catch RelaySecurityError.replayedMessage {
            // 预期结果
        }

        var tampered = envelope
        let ciphertext = tampered["ciphertext"] as! String
        let replacement = ciphertext.first == "A" ? "B" : "A"
        tampered["ciphertext"] = replacement + ciphertext.dropFirst()
        do {
            _ = try RelayCrypto.decrypt(
                tampered,
                keyHex: bobKey,
                from: "alice-device",
                to: "bob-device",
                replayCache: RelayReplayCache()
            )
            preconditionFailure("被篡改的密文未被拒绝")
        } catch RelaySecurityError.authenticationFailed {
            // 预期结果
        }

        print("RelaySecurityTests passed")
    }
}
