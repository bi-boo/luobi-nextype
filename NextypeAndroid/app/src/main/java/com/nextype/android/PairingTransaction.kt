package com.nextype.android

internal data class PendingDevicePairing(
    val messageId: String,
    val pairingSessionId: String,
    val deviceId: String,
    val provisionalDevice: PairedDevice,
    val previousDevice: PairedDevice?,
    val previousIndex: Int?
)

internal data class DevicePairingState(
    val devices: List<PairedDevice>,
    val pendingPairing: PendingDevicePairing? = null
)

internal enum class PairingReconciliationAction {
    NONE,
    WAIT,
    FINALIZE,
    ROLLBACK
}

internal data class PendingPairingAuthority(
    val messageId: String,
    val pairingSessionId: String,
    val peerDeviceId: String,
    val status: String,
    val expiresAt: Long
)

internal object ActivePairingRegistry {
    private val activeMessageIds = mutableSetOf<String>()

    @Synchronized
    fun markActive(messageId: String) {
        activeMessageIds.add(messageId)
    }

    @Synchronized
    fun clear(messageId: String?) {
        if (messageId != null) activeMessageIds.remove(messageId)
    }

    @Synchronized
    fun isActive(messageId: String): Boolean = messageId in activeMessageIds
}

/**
 * 配对本地事务的纯状态转换。所有网络 commit 都必须以 prepare 持久化成功为前提。
 */
internal object DevicePairingTransactions {
    fun prepare(
        state: DevicePairingState,
        device: PairedDevice,
        messageId: String,
        pairingSessionId: String
    ): DevicePairingState? {
        if (state.pendingPairing != null || messageId.isBlank() || pairingSessionId.isBlank()) return null

        val previousIndex = state.devices.indexOfFirst { it.deviceId == device.deviceId }.takeIf { it >= 0 }
        val previousDevice = previousIndex?.let(state.devices::get)
        val provisional = if (previousDevice != null) {
            device.copy(
                customName = previousDevice.customName,
                customIcon = previousDevice.customIcon
            )
        } else {
            device
        }

        return DevicePairingState(
            devices = state.devices,
            pendingPairing = PendingDevicePairing(
                messageId = messageId,
                pairingSessionId = pairingSessionId,
                deviceId = provisional.deviceId,
                provisionalDevice = provisional,
                previousDevice = previousDevice,
                previousIndex = previousIndex
            )
        )
    }

    fun finalize(
        state: DevicePairingState,
        messageId: String,
        pairingSessionId: String
    ): DevicePairingState? {
        val pending = state.pendingPairing ?: return null
        if (pending.messageId != messageId || pending.pairingSessionId != pairingSessionId) return null
        val devices = state.devices.toMutableList()
        val index = devices.indexOfFirst { it.deviceId == pending.deviceId }
        if (index >= 0) devices[index] = pending.provisionalDevice else devices.add(pending.provisionalDevice)
        return DevicePairingState(devices = devices, pendingPairing = null)
    }

    fun rollback(
        state: DevicePairingState,
        messageId: String,
        pairingSessionId: String
    ): DevicePairingState? {
        val pending = state.pendingPairing ?: return null
        if (pending.messageId != messageId || pending.pairingSessionId != pairingSessionId) return null

        return state.copy(pendingPairing = null)
    }

    fun actionAfterPreparePersistence(saved: Boolean): String = if (saved) {
        "pairing_commit_client"
    } else {
        "pairing_abort"
    }

    fun canReportSuccess(
        responseType: String,
        messageMatches: Boolean,
        sessionMatches: Boolean,
        localFinalizeSucceeded: Boolean
    ): Boolean = responseType == "pairing_committed" &&
        messageMatches && sessionMatches && localFinalizeSucceeded

    fun reconciliationAction(
        serverContainsDevice: Boolean,
        matchingTransactionPending: Boolean = false
    ): PairingReconciliationAction = when {
        matchingTransactionPending -> PairingReconciliationAction.WAIT
        serverContainsDevice -> PairingReconciliationAction.FINALIZE
        else -> PairingReconciliationAction.ROLLBACK
    }

    fun reconciliationBackoffMs(attempt: Int): Long = when (attempt.coerceAtLeast(0)) {
        0 -> 2_000L
        1 -> 4_000L
        2 -> 8_000L
        else -> 10_000L
    }

    fun shouldPreserveForAuthorityStatus(status: String): Boolean = status.isNotBlank()

    fun shouldReconcileAuthorityOnTimeout(commitMayHaveBeenSent: Boolean): Boolean =
        commitMayHaveBeenSent

    fun shouldReconcileAfterAmbiguousOutcome(commitMayHaveBeenSent: Boolean): Boolean =
        commitMayHaveBeenSent

    fun mayRollbackWithoutAuthority(commitMayHaveBeenSent: Boolean): Boolean =
        !commitMayHaveBeenSent

    fun shouldApplyTrustReconciliation(
        livePairingActive: Boolean,
        explicitlyRequestedByPairing: Boolean
    ): Boolean = !livePairingActive || explicitlyRequestedByPairing
}
