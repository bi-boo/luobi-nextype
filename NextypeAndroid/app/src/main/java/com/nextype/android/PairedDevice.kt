package com.nextype.android

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * 配对响应数据（中继服务器返回）
 */
data class PairingResponse(
    val deviceId: String,
    val deviceName: String,
    val port: Int,
    val encryptionKey: String,
    val ip: String
)

/**
 * 已配对设备的数据模型
 * 
 * @param deviceId 设备唯一标识符
 * @param deviceName 设备原始名称（从PC端获取）
 * @param host 设备主机地址
 * @param port 设备端口
 * @param pairedAt 配对时间戳
 * @param customName 用户自定义别名（可选，为空时使用 deviceName）
 * @param customIcon 用户自定义图标标识（默认 "laptop"）
 */
data class PairedDevice(
    val deviceId: String,
    val deviceName: String,
    val host: String,
    val port: Int,
    val pairedAt: Long,
    val encryptionKey: String = "",
    val keyProtocolVersion: Int = 0,
    val customName: String? = null,
    val customIcon: String = "laptop"
) {
    fun isReadyForProtocolV2(): Boolean =
        keyProtocolVersion == RelaySecurity.PROTOCOL_VERSION &&
            encryptionKey.length == 64 &&
            encryptionKey.all { it.isDigit() || it.lowercaseChar() in 'a'..'f' }

    /**
     * 获取显示名称：优先使用自定义名称，否则使用原始名称
     */
    fun getDisplayName(): String = customName ?: deviceName
    
    /**
     * 创建一个更新了自定义属性的副本
     */
    fun withCustomization(newName: String?, newIcon: String): PairedDevice {
        return copy(customName = newName, customIcon = newIcon)
    }
    
    fun toJson(): JSONObject {
        return JSONObject().apply {
            put("deviceId", deviceId)
            put("deviceName", deviceName)
            put("host", host)
            put("port", port)
            put("pairedAt", pairedAt)
            put("encryptionKey", encryptionKey)
            put("keyProtocolVersion", keyProtocolVersion)
            put("customName", customName ?: JSONObject.NULL)
            put("customIcon", customIcon)
        }
    }
    
    companion object {
        // 可用图标列表
        val AVAILABLE_ICONS = listOf(
            "laptop" to "笔记本",
            "desktop" to "台式机",
            "imac" to "一体机",
            "macmini" to "迷你主机",
            "monitor" to "显示器",
            "server" to "服务器"
        )
        
        fun fromJson(json: JSONObject): PairedDevice {
            return PairedDevice(
                deviceId = json.getString("deviceId"),
                deviceName = json.getString("deviceName"),
                host = json.getString("host"),
                port = json.getInt("port"),
                pairedAt = json.getLong("pairedAt"),
                encryptionKey = json.optString("encryptionKey", ""),
                keyProtocolVersion = json.optInt("keyProtocolVersion", 0),
                customName = if (json.has("customName") && !json.isNull("customName"))
                    json.getString("customName") else null,
                customIcon = json.optString("customIcon", "laptop")
            )
        }
    }
}

/**
 * 配对设备管理器 - 支持多设备配对
 */
internal data class PairingReconciliationResult(
    val action: PairingReconciliationAction,
    val deviceId: String? = null,
    val saved: Boolean = true
)

internal enum class PairingStorageHealth {
    HEALTHY,
    RECOVERED_FROM_BACKUP,
    CORRUPTED
}

private data class LoadedPairingState(
    val state: DevicePairingState?,
    val health: PairingStorageHealth
)

class PairedDeviceManager(private val context: Context) {

    companion object {
        private val stateLock = Any()
    }

    private val prefs by lazy { SecurePrefsHelper.getPrefs(context, "NextypeDevices") }
    private val devicesKey = V2StorageKeys.PAIRED_DEVICES_LIST
    private val devicesBackupKey = V2StorageKeys.PAIRED_DEVICES_BACKUP
    private val lastConnectedKey = V2StorageKeys.LAST_CONNECTED_DEVICE_ID

    fun getPairedDevices(): List<PairedDevice> = synchronized(stateLock) {
        validatedState()?.devices.orEmpty()
    }

    internal fun pendingPairing(): PendingDevicePairing? = synchronized(stateLock) {
        validatedState()?.pendingPairing
    }

    internal fun storageHealth(): PairingStorageHealth = synchronized(stateLock) {
        loadState().health
    }

    fun hasCorruptedStorage(): Boolean = storageHealth() == PairingStorageHealth.CORRUPTED

    fun preparePairing(
        device: PairedDevice,
        messageId: String,
        pairingSessionId: String
    ): Boolean = synchronized(stateLock) {
        if (!device.isReadyForProtocolV2()) return@synchronized false
        val current = validatedState() ?: return@synchronized false
        val prepared = DevicePairingTransactions.prepare(
            current,
            device,
            messageId,
            pairingSessionId
        ) ?: return@synchronized false
        saveState(prepared)
    }

    fun finalizePendingPairing(messageId: String, pairingSessionId: String): PairedDevice? =
        synchronized(stateLock) {
            val current = validatedState() ?: return@synchronized null
            val pending = current.pendingPairing ?: return@synchronized null
            val finalized = DevicePairingTransactions.finalize(
                current,
                messageId,
                pairingSessionId
            ) ?: return@synchronized null
            if (!saveState(finalized)) return@synchronized null
            lastConnectedDeviceId = pending.deviceId
            finalized.devices.firstOrNull { it.deviceId == pending.deviceId }
        }

    fun rollbackPendingPairing(messageId: String, pairingSessionId: String): Boolean =
        synchronized(stateLock) {
            val current = validatedState() ?: return@synchronized false
            val pending = current.pendingPairing ?: return@synchronized false
            val rolledBack = DevicePairingTransactions.rollback(
                current,
                messageId,
                pairingSessionId
            ) ?: return@synchronized false
            if (!saveState(rolledBack)) return@synchronized false
            if (lastConnectedDeviceId == pending.deviceId && pending.previousDevice == null) {
                lastConnectedDeviceId = rolledBack.devices.firstOrNull()?.deviceId
            }
            true
        }

    internal fun reconcilePendingPairing(
        serverDeviceIds: Set<String>,
        serverPendingPairings: List<PendingPairingAuthority> = emptyList(),
        explicitlyRequestedByPairing: Boolean = false
    ): PairingReconciliationResult =
        synchronized(stateLock) {
            val current = validatedState() ?: return@synchronized PairingReconciliationResult(
                PairingReconciliationAction.NONE,
                saved = false
            )
            val pending = current.pendingPairing
                ?: return@synchronized PairingReconciliationResult(PairingReconciliationAction.NONE)
            if (!DevicePairingTransactions.shouldApplyTrustReconciliation(
                    livePairingActive = ActivePairingRegistry.isActive(pending.messageId),
                    explicitlyRequestedByPairing = explicitlyRequestedByPairing
                )) {
                return@synchronized PairingReconciliationResult(
                    PairingReconciliationAction.NONE,
                    pending.deviceId
                )
            }
            val matchingPending = serverPendingPairings.any {
                it.messageId == pending.messageId &&
                    it.pairingSessionId == pending.pairingSessionId &&
                    it.peerDeviceId == pending.deviceId &&
                    DevicePairingTransactions.shouldPreserveForAuthorityStatus(it.status)
            }
            val action = DevicePairingTransactions.reconciliationAction(
                serverContainsDevice = pending.deviceId in serverDeviceIds,
                matchingTransactionPending = matchingPending
            )
            if (action == PairingReconciliationAction.WAIT) {
                return@synchronized PairingReconciliationResult(action, pending.deviceId)
            }
            val next = when (action) {
                PairingReconciliationAction.FINALIZE -> DevicePairingTransactions.finalize(
                    current,
                    pending.messageId,
                    pending.pairingSessionId
                )
                PairingReconciliationAction.ROLLBACK -> DevicePairingTransactions.rollback(
                    current,
                    pending.messageId,
                    pending.pairingSessionId
                )
                PairingReconciliationAction.NONE,
                PairingReconciliationAction.WAIT -> current
            } ?: return@synchronized PairingReconciliationResult(action, pending.deviceId, false)
            val saved = saveState(next)
            if (saved) {
                if (action == PairingReconciliationAction.FINALIZE) {
                    lastConnectedDeviceId = pending.deviceId
                } else if (lastConnectedDeviceId == pending.deviceId && pending.previousDevice == null) {
                    lastConnectedDeviceId = next.devices.firstOrNull()?.deviceId
                }
            }
            PairingReconciliationResult(action, pending.deviceId, saved)
        }

    fun addDevice(device: PairedDevice): Boolean = synchronized(stateLock) {
        val state = validatedState() ?: return@synchronized false
        val devices = state.devices.toMutableList()
        val existingIndex = devices.indexOfFirst { it.deviceId == device.deviceId }
        if (existingIndex >= 0) devices[existingIndex] = device else devices.add(device)
        saveState(state.copy(devices = devices))
    }

    fun removeDevice(deviceId: String): Boolean = synchronized(stateLock) {
        val state = validatedState() ?: return@synchronized false
        val pending = state.pendingPairing.takeUnless { it?.deviceId == deviceId }
        val next = state.copy(
            devices = state.devices.filterNot { it.deviceId == deviceId },
            pendingPairing = pending
        )
        if (!saveState(next)) return@synchronized false
        if (lastConnectedDeviceId == deviceId) lastConnectedDeviceId = next.devices.firstOrNull()?.deviceId
        android.util.Log.d("PairedDeviceManager", "➖ 移除设备: $deviceId")
        true
    }

    fun updateDevice(deviceId: String, customName: String?, customIcon: String) = synchronized(stateLock) {
        val state = validatedState() ?: return@synchronized
        val devices = state.devices.toMutableList()
        val index = devices.indexOfFirst { it.deviceId == deviceId }
        if (index >= 0) {
            devices[index] = devices[index].withCustomization(customName, customIcon)
            saveState(state.copy(devices = devices))
        }
        Unit
    }

    fun updateDeviceName(deviceId: String, newName: String) = synchronized(stateLock) {
        val state = validatedState() ?: return@synchronized
        val devices = state.devices.toMutableList()
        val index = devices.indexOfFirst { it.deviceId == deviceId }
        if (index >= 0 && devices[index].deviceName != newName) {
            devices[index] = devices[index].copy(deviceName = newName)
            saveState(state.copy(devices = devices))
        }
        Unit
    }

    var lastConnectedDeviceId: String?
        get() = try {
            prefs.getString(lastConnectedKey, null)
        } catch (error: Exception) {
            android.util.Log.e("PairedDeviceManager", "读取最后连接设备失败", error)
            null
        }
        set(value) {
            if (hasCorruptedStorage()) {
                android.util.Log.e("PairedDeviceManager", "本地配对状态损坏，拒绝更新最后连接设备")
                return
            }
            if (!prefs.edit().putString(lastConnectedKey, value).commit()) {
                android.util.Log.e("PairedDeviceManager", "保存上次连接设备失败")
            }
        }

    fun getLastConnectedDevice(): PairedDevice? {
        if (hasCorruptedStorage()) return null
        val devices = getPairedDevices()
        val lastId = lastConnectedDeviceId
        return devices.firstOrNull { it.deviceId == lastId } ?: devices.firstOrNull()
    }

    fun hasPairedDevices(): Boolean = getPairedDevices().isNotEmpty()

    private fun validatedState(): DevicePairingState? {
        var state = loadState().state ?: return null
        var needsSave = false
        val pending = state.pendingPairing
        if (pending != null && !pending.provisionalDevice.isReadyForProtocolV2()) {
            state = DevicePairingTransactions.rollback(
                state,
                pending.messageId,
                pending.pairingSessionId
            ) ?: DevicePairingState(state.devices.filter { it.isReadyForProtocolV2() })
            needsSave = true
        }
        val usable = state.devices.filter { it.isReadyForProtocolV2() }
        if (usable.size != state.devices.size) {
            state = state.copy(devices = usable)
            needsSave = true
        }
        if (needsSave && !saveState(state)) {
            android.util.Log.e("PairedDeviceManager", "无法持久化配对状态规范化结果")
        }
        return state
    }

    private fun loadState(): LoadedPairingState {
        return try {
            val primaryRaw = prefs.getString(devicesKey, null)
            val backupRaw = prefs.getString(devicesBackupKey, null)
            val selection = PairingStatePersistencePolicy.select(
                primaryRaw,
                backupRaw,
                ::decodeState
            )
            when (selection.source) {
                PairingStateSource.EMPTY -> LoadedPairingState(
                    DevicePairingState(emptyList()),
                    PairingStorageHealth.HEALTHY
                )
                PairingStateSource.PRIMARY -> LoadedPairingState(
                    selection.value,
                    PairingStorageHealth.HEALTHY
                )
                PairingStateSource.BACKUP -> {
                    val restoreRaw = selection.rawToRestore
                    val restored = restoreRaw != null &&
                        prefs.edit().putString(devicesKey, restoreRaw).commit()
                    if (restored) {
                        android.util.Log.w("PairedDeviceManager", "v2 配对主状态损坏，已从备份恢复")
                        LoadedPairingState(
                            selection.value,
                            PairingStorageHealth.RECOVERED_FROM_BACKUP
                        )
                    } else {
                        android.util.Log.e("PairedDeviceManager", "v2 配对备份可用，但恢复主状态失败")
                        LoadedPairingState(null, PairingStorageHealth.CORRUPTED)
                    }
                }
                PairingStateSource.CORRUPTED -> {
                    android.util.Log.e("PairedDeviceManager", "v2 配对主备状态均已损坏，已闭锁本地写入")
                    LoadedPairingState(null, PairingStorageHealth.CORRUPTED)
                }
            }
        } catch (error: Exception) {
            android.util.Log.e("PairedDeviceManager", "读取 v2 配对主备状态失败，已闭锁本地写入", error)
            LoadedPairingState(null, PairingStorageHealth.CORRUPTED)
        }
    }

    private fun saveState(state: DevicePairingState): Boolean {
        return try {
            val primaryRaw = prefs.getString(devicesKey, null)
            val backupRaw = prefs.getString(devicesBackupKey, null)
            val current = PairingStatePersistencePolicy.select(
                primaryRaw,
                backupRaw,
                ::decodeState
            )
            if (!PairingStatePersistencePolicy.mayOverwrite(current)) {
                android.util.Log.e("PairedDeviceManager", "当前 v2 配对主状态不可验证，拒绝覆盖")
                return false
            }

            val newRaw = encodeState(state)
            if (decodeState(newRaw) == null) {
                android.util.Log.e("PairedDeviceManager", "拒绝写入无法验证的 v2 配对状态")
                return false
            }

            val editor = prefs.edit()
            PairingStatePersistencePolicy.rawToBackupBeforeSave(
                primaryRaw,
                newRaw,
                current
            )?.let {
                editor.putString(devicesBackupKey, it)
            }
            val saved = editor.putString(devicesKey, newRaw).commit()
            if (!saved) android.util.Log.e("PairedDeviceManager", "保存 v2 配对主备事务失败")
            saved
        } catch (error: Exception) {
            android.util.Log.e("PairedDeviceManager", "保存 v2 配对主备事务异常", error)
            false
        }
    }

    private fun encodeState(state: DevicePairingState): String = JSONObject().apply {
        put("schemaVersion", 2)
        put("devices", devicesToJson(state.devices))
        put("pendingPairing", state.pendingPairing?.let(::pendingToJson) ?: JSONObject.NULL)
    }.toString()

    private fun decodeState(raw: String): DevicePairingState? = try {
        require(raw.isNotBlank()) { "配对状态为空" }
        if (raw.trimStart().startsWith("[")) {
            DevicePairingState(devicesFromJson(JSONArray(raw)))
        } else {
            val root = JSONObject(raw)
            require(root.optInt("schemaVersion", -1) == 2) { "不支持的配对状态版本" }
            val devicesJson = root.optJSONArray("devices")
                ?: throw IllegalArgumentException("配对状态缺少 devices")
            require(root.has("pendingPairing")) { "配对状态缺少 pendingPairing" }
            val pending = when {
                root.isNull("pendingPairing") -> null
                else -> pendingFromJson(root.getJSONObject("pendingPairing"))
            }
            DevicePairingState(
                devices = devicesFromJson(devicesJson),
                pendingPairing = pending
            )
        }
    } catch (_: Exception) {
        null
    }

    private fun devicesToJson(devices: List<PairedDevice>) = JSONArray().apply {
        devices.forEach { put(it.toJson()) }
    }

    private fun devicesFromJson(array: JSONArray): List<PairedDevice> =
        (0 until array.length()).map { PairedDevice.fromJson(array.getJSONObject(it)) }

    private fun pendingToJson(pending: PendingDevicePairing) = JSONObject().apply {
        put("messageId", pending.messageId)
        put("pairingSessionId", pending.pairingSessionId)
        put("deviceId", pending.deviceId)
        put("provisionalDevice", pending.provisionalDevice.toJson())
        put("previousDevice", pending.previousDevice?.toJson() ?: JSONObject.NULL)
        put("previousIndex", pending.previousIndex ?: JSONObject.NULL)
    }

    private fun pendingFromJson(json: JSONObject) = PendingDevicePairing(
        messageId = json.getString("messageId"),
        pairingSessionId = json.getString("pairingSessionId"),
        deviceId = json.getString("deviceId"),
        provisionalDevice = PairedDevice.fromJson(json.getJSONObject("provisionalDevice")),
        previousDevice = json.optJSONObject("previousDevice")?.let(PairedDevice::fromJson),
        previousIndex = if (json.isNull("previousIndex")) null else json.getInt("previousIndex")
    )
}

internal object V2StorageKeys {
    const val PAIRED_DEVICES_LIST = "pairedDevicesListV2"
    const val PAIRED_DEVICES_BACKUP = "pairedDevicesListV2Backup"
    const val LAST_CONNECTED_DEVICE_ID = "lastConnectedDeviceIdV2"
}
