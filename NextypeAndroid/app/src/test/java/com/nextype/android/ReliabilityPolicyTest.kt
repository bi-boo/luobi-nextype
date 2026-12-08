package com.nextype.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ReliabilityPolicyTest {

    @Test
    fun `background never schedules reconnect`() {
        assertFalse(
            ReliabilityPolicy.shouldScheduleReconnect(
                isInBackground = true,
                isConnected = false,
                isSmartSwitching = false,
                hasTargetDevice = true
            )
        )
    }

    @Test
    fun `foreground disconnected device can reconnect`() {
        assertTrue(
            ReliabilityPolicy.shouldScheduleReconnect(
                isInBackground = false,
                isConnected = false,
                isSmartSwitching = false,
                hasTargetDevice = true
            )
        )
    }

    @Test
    fun `reconnect delay backs off to a cap and never stops`() {
        assertEquals(
            listOf(1_000L, 2_000L, 4_000L, 8_000L, 15_000L, 15_000L),
            (1..6).map(ReliabilityPolicy::reconnectDelayMs)
        )
        assertEquals(15_000L, ReliabilityPolicy.reconnectDelayMs(Int.MAX_VALUE))
    }

    @Test
    fun `touch state commands bypass generic debounce`() {
        assertFalse(ReliabilityPolicy.shouldDebounceRemoteCommand("touch_up", 100, 500))
        assertFalse(ReliabilityPolicy.shouldDebounceRemoteCommand("touch_heartbeat", 100, 500))
        assertTrue(ReliabilityPolicy.shouldDebounceRemoteCommand("send", 100, 500))
    }

    @Test
    fun `empty remote trust list removes every ghost pairing`() {
        assertEquals(
            listOf("mac-a", "mac-b"),
            ReliabilityPolicy.staleDeviceIdsAfterTrustSync(
                localDeviceIds = listOf("mac-a", "mac-b"),
                serverDeviceIds = emptySet()
            )
        )
    }

    @Test
    fun `unpair removes only the addressed device`() {
        assertEquals(
            listOf("mac-a", "mac-c"),
            ReliabilityPolicy.remainingDeviceIdsAfterUnpair(
                listOf("mac-a", "mac-b", "mac-c"),
                "mac-b"
            )
        )
    }

    @Test
    fun `v2 device identity matches shared fixed vector`() {
        val authToken = "A".repeat(43)
        assertEquals(
            "822b8f6d9b2a5c90775c01f60eb4fc97",
            RelaySecurity.deviceIdFromAuthToken(authToken)
        )
    }

    @Test
    fun `delivery completes only for matching final receipt`() {
        val tracker = RelayDeliveryTracker()
        val delivery = PendingRelayDelivery("hello", false, true, false)
        tracker.track("message-123456789", delivery)

        assertEquals(null, tracker.take("relay-accepted-is-not-final"))
        assertFalse(tracker.isEmpty())
        assertEquals(delivery, tracker.take("message-123456789"))
        assertTrue(tracker.isEmpty())
    }

    @Test
    fun `relay accepted is intermediate and only ack replyTo is final`() {
        assertEquals(null, ReliabilityPolicy.finalAckReplyTo("relay_accepted", "message-123"))
        assertEquals(null, ReliabilityPolicy.finalAckReplyTo("ack", ""))
        assertEquals("message-123", ReliabilityPolicy.finalAckReplyTo("ack", "message-123"))
    }

    @Test
    fun `v2 pairing storage never overwrites legacy keys`() {
        assertEquals("pairedDevicesListV2", V2StorageKeys.PAIRED_DEVICES_LIST)
        assertEquals("pairedDevicesListV2Backup", V2StorageKeys.PAIRED_DEVICES_BACKUP)
        assertEquals("lastConnectedDeviceIdV2", V2StorageKeys.LAST_CONNECTED_DEVICE_ID)
        assertFalse(V2StorageKeys.PAIRED_DEVICES_LIST == "pairedDevicesList")
        assertFalse(V2StorageKeys.PAIRED_DEVICES_BACKUP == V2StorageKeys.PAIRED_DEVICES_LIST)
        assertFalse(V2StorageKeys.LAST_CONNECTED_DEVICE_ID == "lastConnectedDeviceId")
    }

    @Test
    fun `pairing state uses healthy primary before backup`() {
        val selected = PairingStatePersistencePolicy.select(
            primaryRaw = "valid:primary",
            backupRaw = "valid:backup",
            decode = ::decodeFakePairingState
        )

        assertEquals(PairingStateSource.PRIMARY, selected.source)
        assertEquals("primary", selected.value)
        assertTrue(PairingStatePersistencePolicy.mayOverwrite(selected))
        assertEquals(
            "valid:primary",
            PairingStatePersistencePolicy.rawToBackupBeforeSave(
                "valid:primary",
                "valid:new",
                selected
            )
        )
    }

    @Test
    fun `pairing state recovers from valid backup when primary is corrupt`() {
        val selected = PairingStatePersistencePolicy.select(
            primaryRaw = "corrupt-primary",
            backupRaw = "valid:backup",
            decode = ::decodeFakePairingState
        )

        assertEquals(PairingStateSource.BACKUP, selected.source)
        assertEquals("backup", selected.value)
        assertEquals("valid:backup", selected.rawToRestore)
        assertFalse(PairingStatePersistencePolicy.mayOverwrite(selected))
    }

    @Test
    fun `pairing state fails closed when primary and backup are corrupt`() {
        val selected = PairingStatePersistencePolicy.select(
            primaryRaw = "corrupt-primary",
            backupRaw = "corrupt-backup",
            decode = ::decodeFakePairingState
        )

        assertEquals(PairingStateSource.CORRUPTED, selected.source)
        assertEquals(null, selected.value)
        assertFalse(PairingStatePersistencePolicy.mayOverwrite(selected))
    }

    @Test
    fun `corrupted or unrestored backup state refuses save overwrite`() {
        val corrupted = PairingStatePersistencePolicy.select(
            primaryRaw = "corrupt-primary",
            backupRaw = null,
            decode = ::decodeFakePairingState
        )
        val awaitingRestore = PairingStatePersistencePolicy.select(
            primaryRaw = null,
            backupRaw = "valid:backup",
            decode = ::decodeFakePairingState
        )
        val firstSave = PairingStatePersistencePolicy.select(
            primaryRaw = null,
            backupRaw = null,
            decode = ::decodeFakePairingState
        )

        assertFalse(PairingStatePersistencePolicy.mayOverwrite(corrupted))
        assertFalse(PairingStatePersistencePolicy.mayOverwrite(awaitingRestore))
        assertTrue(PairingStatePersistencePolicy.mayOverwrite(firstSave))
        assertEquals(
            null,
            PairingStatePersistencePolicy.rawToBackupBeforeSave(
                null,
                "valid:new",
                corrupted
            )
        )
        assertEquals(
            "valid:new",
            PairingStatePersistencePolicy.rawToBackupBeforeSave(
                null,
                "valid:new",
                firstSave
            )
        )
    }

    @Test
    fun `pairing session id must be a 24 byte base64url token`() {
        assertTrue(ReliabilityPolicy.isValidPairingSessionId("A".repeat(32)))
        assertFalse(ReliabilityPolicy.isValidPairingSessionId(null))
        assertFalse(ReliabilityPolicy.isValidPairingSessionId("A".repeat(31)))
        assertFalse(ReliabilityPolicy.isValidPairingSessionId("invalid session id with spaces"))
    }

    @Test
    fun `stale pairing response cannot complete a newer request`() {
        val oldRequestId = "old_pairing_request_1234"
        val currentRequestId = "new_pairing_request_5678"

        assertFalse(ReliabilityPolicy.matchesPendingPairingRequest(oldRequestId, currentRequestId))
        assertTrue(ReliabilityPolicy.matchesPendingPairingRequest(currentRequestId, currentRequestId))
        assertFalse(ReliabilityPolicy.matchesPendingPairingRequest(null, currentRequestId))
        assertFalse(ReliabilityPolicy.matchesPendingPairingRequest("invalid id", "invalid id"))
    }

    @Test
    fun `auth token accepts only relay base64url format`() {
        assertTrue(RelaySecurity.isValidAuthToken("A".repeat(43)))
        assertTrue(RelaySecurity.isValidAuthToken("aZ09_-" + "A".repeat(37)))
        assertFalse(RelaySecurity.isValidAuthToken("A".repeat(42)))
        assertFalse(RelaySecurity.isValidAuthToken("A".repeat(129)))
        assertFalse(RelaySecurity.isValidAuthToken("A".repeat(42) + "+"))
    }

    @Test
    fun `prepare persistence failure aborts and never commits`() {
        assertEquals(
            "pairing_abort",
            DevicePairingTransactions.actionAfterPreparePersistence(saved = false)
        )
        assertEquals(
            "pairing_commit_client",
            DevicePairingTransactions.actionAfterPreparePersistence(saved = true)
        )
    }

    @Test
    fun `provisional pairing stays hidden until matching final`() {
        val provisional = pairedDevice("mac-new", "b".repeat(64))
        val prepared = DevicePairingTransactions.prepare(
            DevicePairingState(emptyList()),
            provisional,
            "pairing_request_1234",
            "S".repeat(32)
        )!!

        assertTrue(prepared.devices.isEmpty())
        assertFalse(
            DevicePairingTransactions.canReportSuccess(
                responseType = "pairing_prepare_client",
                messageMatches = true,
                sessionMatches = true,
                localFinalizeSucceeded = true
            )
        )
        assertFalse(
            DevicePairingTransactions.canReportSuccess(
                responseType = "pairing_committed",
                messageMatches = true,
                sessionMatches = true,
                localFinalizeSucceeded = false
            )
        )

        val finalized = DevicePairingTransactions.finalize(
            prepared,
            "pairing_request_1234",
            "S".repeat(32)
        )!!
        assertEquals(listOf("mac-new"), finalized.devices.map { it.deviceId })
        assertTrue(
            DevicePairingTransactions.canReportSuccess(
                responseType = "pairing_committed",
                messageMatches = true,
                sessionMatches = true,
                localFinalizeSucceeded = true
            )
        )
    }

    @Test
    fun `rollback keeps committed key snapshot during rejected re-pair`() {
        val old = pairedDevice("mac-a", "a".repeat(64))
        val replacement = pairedDevice("mac-a", "b".repeat(64))
        val prepared = DevicePairingTransactions.prepare(
            DevicePairingState(listOf(old)),
            replacement,
            "pairing_request_5678",
            "T".repeat(32)
        )!!
        assertEquals("a".repeat(64), prepared.devices.single().encryptionKey)

        val rolledBack = DevicePairingTransactions.rollback(
            prepared,
            "pairing_request_5678",
            "T".repeat(32)
        )!!
        assertEquals("a".repeat(64), rolledBack.devices.single().encryptionKey)
        assertEquals(null, rolledBack.pendingPairing)
    }

    @Test
    fun `sent commit timeout requires authority before rollback`() {
        assertTrue(
            DevicePairingTransactions.shouldReconcileAuthorityOnTimeout(
                commitMayHaveBeenSent = true
            )
        )
        assertFalse(
            DevicePairingTransactions.mayRollbackWithoutAuthority(
                commitMayHaveBeenSent = true
            )
        )
        assertFalse(
            DevicePairingTransactions.shouldReconcileAuthorityOnTimeout(
                commitMayHaveBeenSent = false
            )
        )
        assertTrue(
            DevicePairingTransactions.mayRollbackWithoutAuthority(
                commitMayHaveBeenSent = false
            )
        )
    }

    @Test
    fun `ambiguous commit send failure and server error require authority`() {
        val commitMayHaveBeenSent = true

        assertTrue(
            DevicePairingTransactions.shouldReconcileAfterAmbiguousOutcome(
                commitMayHaveBeenSent
            )
        )
        assertFalse(
            DevicePairingTransactions.mayRollbackWithoutAuthority(
                commitMayHaveBeenSent
            )
        )

        // PAIRING_COMMIT_REPLAYED 等 error 也可能表示 commit 已到达 relay。
        assertTrue(
            DevicePairingTransactions.shouldReconcileAfterAmbiguousOutcome(
                commitMayHaveBeenSent = true
            )
        )
        assertFalse(
            DevicePairingTransactions.shouldReconcileAfterAmbiguousOutcome(
                commitMayHaveBeenSent = false
            )
        )
    }

    @Test
    fun `ambient trust list cannot rollback a live pairing`() {
        assertFalse(
            DevicePairingTransactions.shouldApplyTrustReconciliation(
                livePairingActive = true,
                explicitlyRequestedByPairing = false
            )
        )
        assertTrue(
            DevicePairingTransactions.shouldApplyTrustReconciliation(
                livePairingActive = true,
                explicitlyRequestedByPairing = true
            )
        )
        assertTrue(
            DevicePairingTransactions.shouldApplyTrustReconciliation(
                livePairingActive = false,
                explicitlyRequestedByPairing = false
            )
        )
    }

    @Test
    fun `authority keeps provisional while exact transaction is pending`() {
        assertEquals(
            PairingReconciliationAction.WAIT,
            DevicePairingTransactions.reconciliationAction(
                serverContainsDevice = false,
                matchingTransactionPending = true
            )
        )
        assertEquals(
            PairingReconciliationAction.WAIT,
            DevicePairingTransactions.reconciliationAction(
                serverContainsDevice = true,
                matchingTransactionPending = true
            )
        )
        assertEquals(
            PairingReconciliationAction.FINALIZE,
            DevicePairingTransactions.reconciliationAction(
                serverContainsDevice = true,
                matchingTransactionPending = false
            )
        )
        assertEquals(
            PairingReconciliationAction.ROLLBACK,
            DevicePairingTransactions.reconciliationAction(
                serverContainsDevice = false,
                matchingTransactionPending = false
            )
        )
        assertEquals(listOf(2_000L, 4_000L, 8_000L, 10_000L, 10_000L),
            (0..4).map(DevicePairingTransactions::reconciliationBackoffMs))
        listOf("committing", "cancelling").forEach { status ->
            assertEquals(
                PairingReconciliationAction.WAIT,
                DevicePairingTransactions.reconciliationAction(
                    serverContainsDevice = true,
                    matchingTransactionPending =
                        DevicePairingTransactions.shouldPreserveForAuthorityStatus(status)
                )
            )
        }
        assertTrue(DevicePairingTransactions.shouldPreserveForAuthorityStatus("future_state"))
        assertFalse(DevicePairingTransactions.shouldPreserveForAuthorityStatus(""))
    }

    private fun pairedDevice(deviceId: String, key: String) = PairedDevice(
        deviceId = deviceId,
        deviceName = deviceId,
        host = "relay",
        port = 8080,
        pairedAt = 1L,
        encryptionKey = key,
        keyProtocolVersion = RelaySecurity.PROTOCOL_VERSION
    )

    private fun decodeFakePairingState(raw: String): String? =
        raw.takeIf { it.startsWith("valid:") }?.removePrefix("valid:")
}
