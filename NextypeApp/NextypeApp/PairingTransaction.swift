import Foundation

struct PairingProvisional<Record: Codable>: Codable {
    let messageId: String
    let pairingSessionId: String
    let deviceId: String
    let provisionalRecord: Record
    let previousRecord: Record?
    let previousIndex: Int?
}

struct PairingStorageEnvelope<Record: Codable>: Codable {
    var records: [Record]
    var pendingPairing: PairingProvisional<Record>?

    init(records: [Record], pendingPairing: PairingProvisional<Record>? = nil) {
        self.records = records
        self.pendingPairing = pendingPairing
    }
}

enum PairingReconciliationAction: Equatable {
    case none
    case wait
    case finalize
    case rollback
}

struct PendingPairingAuthority {
    let messageId: String
    let pairingSessionId: String
    let peerDeviceId: String
    let status: String
    let expiresAt: Int64
}

enum PairingTransactionPolicy {
    static func prepare<Record: Codable>(
        state: PairingStorageEnvelope<Record>,
        record: Record,
        deviceId: String,
        messageId: String,
        pairingSessionId: String,
        recordDeviceId: (Record) -> String
    ) -> PairingStorageEnvelope<Record>? {
        guard state.pendingPairing == nil,
              !messageId.isEmpty,
              !pairingSessionId.isEmpty else { return nil }

        let previousIndex = state.records.firstIndex { recordDeviceId($0) == deviceId }
        let previousRecord = previousIndex.map { state.records[$0] }
        return PairingStorageEnvelope(
            records: state.records,
            pendingPairing: PairingProvisional(
                messageId: messageId,
                pairingSessionId: pairingSessionId,
                deviceId: deviceId,
                provisionalRecord: record,
                previousRecord: previousRecord,
                previousIndex: previousIndex
            )
        )
    }

    static func finalize<Record: Codable>(
        state: PairingStorageEnvelope<Record>,
        messageId: String,
        pairingSessionId: String,
        recordDeviceId: (Record) -> String
    ) -> PairingStorageEnvelope<Record>? {
        guard let pending = state.pendingPairing,
              pending.messageId == messageId,
              pending.pairingSessionId == pairingSessionId else { return nil }
        var records = state.records
        if let index = records.firstIndex(where: { recordDeviceId($0) == pending.deviceId }) {
            records[index] = pending.provisionalRecord
        } else {
            records.append(pending.provisionalRecord)
        }
        return PairingStorageEnvelope(records: records)
    }

    static func rollback<Record: Codable>(
        state: PairingStorageEnvelope<Record>,
        messageId: String,
        pairingSessionId: String
    ) -> PairingStorageEnvelope<Record>? {
        guard let pending = state.pendingPairing,
              pending.messageId == messageId,
              pending.pairingSessionId == pairingSessionId else { return nil }

        return PairingStorageEnvelope(records: state.records)
    }

    static func outboundMessageType(afterPrepareSaved saved: Bool) -> String {
        saved ? "pairing_commit_client" : "pairing_abort"
    }

    static func canReportSuccess(
        responseType: String,
        messageMatches: Bool,
        sessionMatches: Bool,
        localFinalizeSucceeded: Bool
    ) -> Bool {
        responseType == "pairing_committed" &&
            messageMatches && sessionMatches && localFinalizeSucceeded
    }

    static func reconciliationAction(
        serverContainsDevice: Bool,
        matchingTransactionPending: Bool = false
    ) -> PairingReconciliationAction {
        if matchingTransactionPending { return .wait }
        if serverContainsDevice { return .finalize }
        return .rollback
    }

    static func reconciliationBackoff(attempt: Int) -> TimeInterval {
        switch max(attempt, 0) {
        case 0: return 2
        case 1: return 4
        case 2: return 8
        default: return 10
        }
    }

    static func shouldPreserveForAuthorityStatus(_ status: String) -> Bool {
        !status.isEmpty
    }

    static func shouldReconcileAuthorityOnTimeout(commitMayHaveBeenSent: Bool) -> Bool {
        commitMayHaveBeenSent
    }

    static func shouldReconcileAfterAmbiguousOutcome(
        commitMayHaveBeenSent: Bool
    ) -> Bool {
        commitMayHaveBeenSent
    }

    static func mayRollbackWithoutAuthority(commitMayHaveBeenSent: Bool) -> Bool {
        !commitMayHaveBeenSent
    }

    static func shouldApplyTrustReconciliation(
        livePairingActive: Bool,
        explicitlyRequestedByPairing: Bool
    ) -> Bool {
        !livePairingActive || explicitlyRequestedByPairing
    }
}

enum UnpairTransactionPolicy {
    /// v2 的 unpair/error 响应尚未携带 messageId，因此同一连接只允许一个解除配对请求在途。
    static func canStart(pendingOperationCount: Int) -> Bool {
        pendingOperationCount == 0
    }
}
