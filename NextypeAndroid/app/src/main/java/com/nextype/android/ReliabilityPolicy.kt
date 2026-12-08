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
        hasTargetDevice: Boolean
    ): Boolean {
        // 不设次数上限：App 在前台时一直重试，进后台后由 isInBackground 拦住
        return canReconnectNow(isInBackground, isConnected, isSmartSwitching, hasTargetDevice)
    }

    /** 第 N 次重连前等待多久：1、2、4、8 秒，之后固定 15 秒。与桌面端和 iOS 的节奏一致。 */
    fun reconnectDelayMs(attempt: Int): Long = when {
        attempt <= 1 -> 1_000L
        attempt == 2 -> 2_000L
        attempt == 3 -> 4_000L
        attempt == 4 -> 8_000L
        else -> 15_000L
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
