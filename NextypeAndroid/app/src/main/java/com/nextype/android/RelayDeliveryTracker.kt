package com.nextype.android

/**
 * 等待电脑端最终加密 ACK 的用户消息。
 * relay_accepted 只表示中继已写入目标 socket，不能作为业务成功。
 */
internal data class PendingRelayDelivery(
    val content: String,
    val copyToClipboard: Boolean,
    val clearInputOnAck: Boolean,
    val isResend: Boolean
)

internal class RelayDeliveryTracker {
    private val pending = LinkedHashMap<String, PendingRelayDelivery>()

    @Synchronized
    fun track(messageId: String, delivery: PendingRelayDelivery) {
        require(messageId.isNotBlank()) { "messageId 不能为空" }
        check(pending.putIfAbsent(messageId, delivery) == null) { "messageId 重复" }
    }

    @Synchronized
    fun take(messageId: String): PendingRelayDelivery? = pending.remove(messageId)

    @Synchronized
    fun drain(): List<PendingRelayDelivery> = pending.values.toList().also { pending.clear() }

    @Synchronized
    fun isEmpty(): Boolean = pending.isEmpty()
}
