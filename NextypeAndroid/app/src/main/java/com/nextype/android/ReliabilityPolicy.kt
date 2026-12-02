package com.nextype.android

/**
 * 连接与远控链路的纯函数判断，便于在不启动 Android 组件的情况下回归验证。
 */
internal object ReliabilityPolicy {
    private val continuousTouchActions = setOf("touch_down", "touch_up", "touch_heartbeat")
    private val pairingSessionIdPattern = Regex("^[A-Za-z0-9_-]{32}$")
    private val messageIdPattern = Regex("^[A-Za-z0-9_-]{16,128}$")

    fun shouldScheduleReconnect(
        isInBackground: Boolean,
        isConnected: Boolean,
        isSmartSwitching: Boolean,
        hasTargetDevice: Boolean,
        reconnectAttempts: Int,
        maxReconnectAttempts: Int
    ): Boolean {
        return canReconnectNow(isInBackground, isConnected, isSmartSwitching, hasTargetDevice) &&
            reconnectAttempts < maxReconnectAttempts
    }

    fun canReconnectNow(
        isInBackground: Boolean,
        isConnected: Boolean,
        isSmartSwitching: Boolean,
        hasTargetDevice: Boolean
    ): Boolean {
        return !isInBackground && !isConnected && !isSmartSwitching && hasTargetDevice
    }

    fun shouldDebounceRemoteCommand(action: String, elapsedMs: Long, debounceMs: Long): Boolean {
        return action !in continuousTouchActions && elapsedMs < debounceMs
    }

    fun staleDeviceIdsAfterTrustSync(localDeviceIds: List<String>, serverDeviceIds: Set<String>): List<String> =
        localDeviceIds.filterNot(serverDeviceIds::contains)

    fun remainingDeviceIdsAfterUnpair(deviceIds: List<String>, unpairedDeviceId: String): List<String> {
        return deviceIds.filterNot { it == unpairedDeviceId }
    }

    fun finalAckReplyTo(messageType: String, replyTo: String?): String? =
        replyTo?.takeIf { messageType == "ack" && it.isNotBlank() }

    fun isValidPairingSessionId(value: String?): Boolean =
        value != null && pairingSessionIdPattern.matches(value)

    fun matchesPendingPairingRequest(responseMessageId: String?, pendingMessageId: String?): Boolean =
        responseMessageId != null &&
            pendingMessageId != null &&
            messageIdPattern.matches(responseMessageId) &&
            responseMessageId == pendingMessageId
}
