package com.nextype.android

internal enum class PairingStateSource {
    EMPTY,
    PRIMARY,
    BACKUP,
    CORRUPTED
}

internal data class PairingStateSelection<T>(
    val source: PairingStateSource,
    val value: T? = null,
    val rawToRestore: String? = null
)

/**
 * 主备配对状态的纯决策层。解码器由调用方注入，因此可在 JVM 单测中不依赖 Android。
 */
internal object PairingStatePersistencePolicy {
    fun <T> select(
        primaryRaw: String?,
        backupRaw: String?,
        decode: (String) -> T?
    ): PairingStateSelection<T> {
        if (primaryRaw != null) {
            decode(primaryRaw)?.let {
                return PairingStateSelection(PairingStateSource.PRIMARY, it)
            }
        }

        if (backupRaw != null) {
            decode(backupRaw)?.let {
                return PairingStateSelection(
                    source = PairingStateSource.BACKUP,
                    value = it,
                    rawToRestore = backupRaw
                )
            }
        }

        return if (primaryRaw == null && backupRaw == null) {
            PairingStateSelection(PairingStateSource.EMPTY)
        } else {
            PairingStateSelection(PairingStateSource.CORRUPTED)
        }
    }

    fun mayOverwrite(selection: PairingStateSelection<*>): Boolean =
        selection.source == PairingStateSource.EMPTY ||
            selection.source == PairingStateSource.PRIMARY

    fun rawToBackupBeforeSave(
        primaryRaw: String?,
        newRaw: String,
        selection: PairingStateSelection<*>
    ): String? = when (selection.source) {
        PairingStateSource.PRIMARY -> primaryRaw
        PairingStateSource.EMPTY -> newRaw
        PairingStateSource.BACKUP,
        PairingStateSource.CORRUPTED -> null
    }
}
