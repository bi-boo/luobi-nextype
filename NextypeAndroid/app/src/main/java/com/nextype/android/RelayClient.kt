package com.nextype.android

import android.util.Log
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.*
import org.json.JSONObject
import kotlin.coroutines.resume

data class TrustDeviceInfo(val id: String, val name: String, val customName: String? = null)

internal data class TrustListSnapshot(
    val devices: List<TrustDeviceInfo>,
    val pendingPairings: List<PendingPairingAuthority>
)

data class OnlineDeviceInfo(
    val deviceId: String,
    val deviceName: String,
    val idleTime: Long
)

class RelayClient(
    private val serverUrl: String = BuildConfig.RELAY_URL,
    private val channel: String = "sync"
) {

    @Volatile
    private var webSocket: WebSocket? = null
    
    // 配置 OkHttpClient 启用心跳检测，每60秒发送ping (调松以省电)
    private val client = OkHttpClient.Builder()
        .pingInterval(60, java.util.concurrent.TimeUnit.SECONDS)
        .build()
    @Volatile
    private var isConnected = false
    @Volatile
    private var isRegistered = false
    @Volatile
    private var pendingPairingPrivateKey: String? = null
    @Volatile
    private var pendingPairingMessageId: String? = null
    @Volatile
    private var pendingPairingSessionId: String? = null
    @Volatile
    private var pendingPairingResponse: PairingResponse? = null
    @Volatile
    private var pendingPairingServerPublicKey: String? = null
    @Volatile
    private var pairingCommitMayHaveBeenSent = false
    @Volatile
    private var pairingDeadlineMs = 0L
    @Volatile
    private var pairingReconciliationInFlight = false
    @Volatile
    private var pairingReconciliationAttempt = 0
    @Volatile
    private var pairingCallback: ((Result<PairingResponse>) -> Unit)? = null
    @Volatile
    private var pairingRequestGeneration = 0L
    @Volatile
    private var unpairCallback: ((Result<String>) -> Unit)? = null
    private var trustListCallback: ((TrustListSnapshot) -> Unit)? = null  // 信任列表回调
    private var connectionCallback: (() -> Unit)? = null  // 添加连接回调
    private var onlineDevicesCallback: ((List<OnlineDeviceInfo>) -> Unit)? = null  // 在线设备回调
    
    // 服务器上线/下线回调 (deviceId, deviceName, isOnline)
    var serverStatusCallback: ((String, String, Boolean) -> Unit)? = null
    
    private var context: android.content.Context? = null
    private var shouldAutoSyncTrustList = true
    
    // 应用层心跳，确保服务器的 lastHeartbeat 被更新
    private var heartbeatHandler: android.os.Handler? = null
    private var heartbeatRunnable: Runnable? = null
    
    fun connect(
        context: android.content.Context,
        autoSyncTrustList: Boolean = true,
        onConnected: () -> Unit = {}
    ) {
        this.context = context.applicationContext
        this.shouldAutoSyncTrustList = autoSyncTrustList
        this.connectionCallback = onConnected  // 保存回调
        
        val request = Request.Builder()
            .url(serverUrl)
            .build()
        
        Log.d("RelayClient", "🌐 连接到中继服务器: $serverUrl")
        
        webSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (this@RelayClient.webSocket !== webSocket) {
                    webSocket.close(1000, "Stale connection")
                    return
                }
                Log.d("RelayClient", "✅ WebSocket 已连接")
                isConnected = true
                // 注意:不在这里调用回调,等待服务器发送 "connected" 消息
            }
            
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (this@RelayClient.webSocket !== webSocket) return
                Log.d("RelayClient", "📥 收到消息: $text")
                handleMessage(text)
            }
            
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (this@RelayClient.webSocket !== webSocket) return
                Log.e("RelayClient", "❌ WebSocket 连接失败", t)
                isConnected = false
                isRegistered = false
                this@RelayClient.webSocket = null
                stopHeartbeat()
                failPairing(
                    Exception("连接失败: ${t.message}"),
                    rollbackPrepared = !pairingCommitMayHaveBeenSent
                )
                unpairCallback?.invoke(Result.failure(Exception("连接失败: ${t.message}")))
                unpairCallback = null
                connectionCallback = null
            }
            
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (this@RelayClient.webSocket !== webSocket) return
                Log.d("RelayClient", "👋 WebSocket 已关闭: $reason")
                isConnected = false
                isRegistered = false
                this@RelayClient.webSocket = null
                stopHeartbeat()
                failPairing(
                    Exception("连接已断开: $reason"),
                    rollbackPrepared = !pairingCommitMayHaveBeenSent
                )
                unpairCallback?.invoke(Result.failure(Exception("连接已断开: $reason")))
                unpairCallback = null
            }
        })
    }
    
    private fun handleMessage(text: String) {
        try {
            val json = JSONObject(text)
            val type = json.getString("type")
            Log.d("RelayClient", "📨 收到其消息: $type")
            
            when (type) {
                "connected" -> {
                    Log.d("RelayClient", "✅ 已连接到中继服务器")
                    isConnected = true
                    // 先注册设备，注册成功后再调用回调
                    context?.let { register(it) }
                }
                "registered" -> {
                    Log.d("RelayClient", "✅ 注册成功")
                    isRegistered = true
                    startHeartbeat()
                    val hasPendingRecovery = context?.let {
                        PairedDeviceManager(it).pendingPairing() != null
                    } == true
                    if (hasPendingRecovery) {
                        syncTrustListInternal {
                            connectionCallback?.invoke()
                            connectionCallback = null
                        }
                    } else {
                        if (shouldAutoSyncTrustList) syncTrustListInternal()
                        connectionCallback?.invoke()
                        connectionCallback = null
                    }
                }
                "pairing_prepare_client" -> handlePairingPrepare(json)
                "pairing_committed" -> handlePairingCommitted(json)
                "pairing_aborted" -> handlePairingAborted(json)
                "error" -> {
                    val message = json.optString("message", "未知错误")
                    val code = json.optString("code", "")
                    Log.e("RelayClient", "❌ 服务器错误: $message")
                    val responseMessageId = json.optString("messageId", "")
                    if (ReliabilityPolicy.matchesPendingPairingRequest(
                            responseMessageId,
                            pendingPairingMessageId
                        )) {
                        val error = Exception("${code.ifBlank { "SERVER_ERROR" }}: $message")
                        if (DevicePairingTransactions.shouldReconcileAfterAmbiguousOutcome(
                                pairingCommitMayHaveBeenSent
                            )) {
                            Log.w(
                                "RelayClient",
                                "commit 结果不确定，保留 provisional 并核对服务端状态: $code"
                            )
                            requestPairingReconciliation(pairingRequestGeneration)
                        } else {
                            failPairing(error, rollbackPrepared = true)
                        }
                    } else if (responseMessageId.isBlank()) {
                        unpairCallback?.invoke(Result.failure(Exception(message)))
                        unpairCallback = null
                    } else {
                        Log.w("RelayClient", "忽略不属于当前操作的错误响应")
                    }
                }
                "unpair_success" -> {
                    val targetDeviceId = json.optString("targetDeviceId", "")
                    if (targetDeviceId.isBlank()) {
                        unpairCallback?.invoke(Result.failure(Exception("解除配对响应缺少设备 ID")))
                    } else {
                        unpairCallback?.invoke(Result.success(targetDeviceId))
                    }
                    unpairCallback = null
                }
                "trust_list" -> {
                    // 收到信任列表
                    val devicesArray = json.optJSONArray("devices")
                    val trustDevices = mutableListOf<TrustDeviceInfo>()
                    if (devicesArray != null) {
                        for (i in 0 until devicesArray.length()) {
                            val deviceObj = devicesArray.optJSONObject(i)
                            if (deviceObj != null) {
                                val id = deviceObj.optString("id", "")
                                val name = deviceObj.optString("name", "")
                                val customName = if (deviceObj.has("customName") && !deviceObj.isNull("customName"))
                                    deviceObj.optString("customName") else null
                                if (id.isNotEmpty()) {
                                    trustDevices.add(TrustDeviceInfo(id, name, customName))
                                }
                            }
                        }
                    }
                    val pendingAuthorities = mutableListOf<PendingPairingAuthority>()
                    val pendingArray = json.optJSONArray("pendingPairings")
                    if (pendingArray != null) {
                        for (i in 0 until pendingArray.length()) {
                            val item = pendingArray.optJSONObject(i) ?: continue
                            val messageId = item.optString("messageId", "")
                            val sessionId = item.optString("pairingSessionId", "")
                            val peerDeviceId = item.optString("peerDeviceId", "")
                            val status = item.optString("status", "")
                            if (ReliabilityPolicy.matchesPendingPairingRequest(messageId, messageId) &&
                                ReliabilityPolicy.isValidPairingSessionId(sessionId) &&
                                peerDeviceId.isNotBlank() &&
                                status.isNotBlank()
                            ) {
                                if (status !in setOf("pending", "committing", "cancelling")) {
                                    Log.e("RelayClient", "收到未知配对事务状态，保留本地 provisional: $status")
                                }
                                pendingAuthorities.add(
                                    PendingPairingAuthority(
                                        messageId,
                                        sessionId,
                                        peerDeviceId,
                                        status,
                                        item.optLong("expiresAt", 0L)
                                    )
                                )
                            }
                        }
                    }
                    Log.d("RelayClient", "📋 收到信任列表: ${trustDevices.size} 个设备")
                    trustListCallback?.invoke(TrustListSnapshot(trustDevices, pendingAuthorities))
                    trustListCallback = null
                }
                "server_list" -> {
                    // 收到在线服务器列表
                    val serversArray = json.optJSONArray("servers")
                    val onlineDevices = mutableListOf<OnlineDeviceInfo>()
                    if (serversArray != null) {
                        for (i in 0 until serversArray.length()) {
                            val serverObj = serversArray.optJSONObject(i)
                            if (serverObj != null) {
                                val deviceId = serverObj.optString("deviceId")
                                val deviceName = serverObj.optString("deviceName", "Unknown")
                                val idleTime = serverObj.optLong("idleTime", 999999L)
                                if (deviceId.isNotEmpty()) {
                                    onlineDevices.add(OnlineDeviceInfo(deviceId, deviceName, idleTime))
                                }
                            }
                        }
                    }
                    Log.d("RelayClient", "📋 收到在线服务器列表: ${onlineDevices.size} 个")
                    onlineDevicesCallback?.invoke(onlineDevices)
                    onlineDevicesCallback = null
                }
                "server_online" -> {
                    // PC 设备上线
                    val serverId = json.optString("serverId")
                    val serverName = json.optString("serverName", "Unknown")
                    Log.d("RelayClient", "🟢 PC 上线: $serverName ($serverId)")
                    serverStatusCallback?.invoke(serverId, serverName, true)
                }
                "server_offline" -> {
                    // PC 设备下线
                    val serverId = json.optString("serverId")
                    Log.d("RelayClient", "🔴 PC 下线: $serverId")
                    serverStatusCallback?.invoke(serverId, "", false)
                }
            }
        } catch (e: Exception) {
            Log.e("RelayClient", "❌ 解析消息失败", e)
            if (pairingCallback != null) {
                if (DevicePairingTransactions.shouldReconcileAfterAmbiguousOutcome(
                        pairingCommitMayHaveBeenSent
                    )) {
                    requestPairingReconciliation(pairingRequestGeneration)
                } else {
                    failPairing(Exception("配对响应无效", e), rollbackPrepared = true)
                }
            }
        }
    }

    private fun handlePairingPrepare(json: JSONObject) {
        val messageId = json.optString("messageId", "")
        if (!ReliabilityPolicy.matchesPendingPairingRequest(messageId, pendingPairingMessageId)) {
            Log.w("RelayClient", "忽略不属于当前请求的配对 prepare")
            return
        }
        val pairingSessionId = json.optString("pairingSessionId", "")
        val expiresAt = json.optLong("expiresAt", 0L)
        if (json.optInt("protocolVersion") != RelaySecurity.PROTOCOL_VERSION ||
            !ReliabilityPolicy.isValidPairingSessionId(pairingSessionId) ||
            expiresAt <= System.currentTimeMillis()
        ) {
            failPairing(SecurityException("配对 prepare 格式无效"), rollbackPrepared = true)
            return
        }

        val existingSession = pendingPairingSessionId
        if (existingSession != null) {
            if (existingSession != pairingSessionId) {
                Log.w("RelayClient", "忽略过期的配对 prepare")
            }
            return
        }

        val appContext = context ?: throw SecurityException("设备上下文不可用")
        val server = json.getJSONObject("server")
        require(server.optString("role") == "server") { "配对目标角色无效" }
        val deviceId = server.getString("deviceId")
        val deviceName = server.getString("deviceName")
        val peerPublicKey = server.getString("pairingPublicKey")
        val privateKey = pendingPairingPrivateKey
            ?: throw SecurityException("配对私钥已失效，请重试")
        val localDeviceId = DeviceIDManager.getInstance().getDeviceId(appContext)
        val encryptionKey = RelaySecurity.deriveSharedKey(
            privateKey = privateKey,
            peerPublicKey = peerPublicKey,
            localDeviceId = localDeviceId,
            peerDeviceId = deviceId
        )
        val response = PairingResponse(
            deviceId = deviceId,
            deviceName = deviceName,
            port = 8080,
            encryptionKey = encryptionKey,
            ip = "relay"
        )
        val provisionalDevice = PairedDevice(
            deviceId = deviceId,
            deviceName = deviceName,
            host = "relay",
            port = 8080,
            pairedAt = System.currentTimeMillis(),
            encryptionKey = encryptionKey,
            keyProtocolVersion = RelaySecurity.PROTOCOL_VERSION
        )
        val manager = PairedDeviceManager(appContext)
        if (!manager.preparePairing(provisionalDevice, messageId, pairingSessionId)) {
            sendPairingAbort(messageId, pairingSessionId, "CLIENT_PERSIST_FAILED")
            failPairing(Exception("安全保存配对预提交失败"), rollbackPrepared = true)
            return
        }

        pendingPairingSessionId = pairingSessionId
        pendingPairingResponse = response
        pendingPairingServerPublicKey = peerPublicKey
        pendingPairingPrivateKey = null
        ActivePairingRegistry.markActive(messageId)
        pairingDeadlineMs = maxOf(pairingDeadlineMs, expiresAt + 5_000L)
        val commit = JSONObject().apply {
            put("type", DevicePairingTransactions.actionAfterPreparePersistence(saved = true))
            put("messageId", messageId)
            put("pairingSessionId", pairingSessionId)
        }
        // WebSocket 的 send 结果不能证明服务端一定未收到：在调用前先进入不确定区。
        pairingCommitMayHaveBeenSent = true
        if (webSocket?.send(commit.toString()) != true) {
            sendPairingAbort(messageId, pairingSessionId, "CLIENT_COMMIT_SEND_FAILED")
            requestPairingReconciliation(pairingRequestGeneration)
            return
        }
        Log.d("RelayClient", "已安全预提交配对，等待双方 final")
    }

    private fun handlePairingCommitted(json: JSONObject) {
        val messageId = json.optString("messageId", "")
        val pairingSessionId = json.optString("pairingSessionId", "")
        val messageMatches = ReliabilityPolicy.matchesPendingPairingRequest(
            messageId,
            pendingPairingMessageId
        )
        val sessionMatches = pairingSessionId == pendingPairingSessionId &&
            ReliabilityPolicy.isValidPairingSessionId(pairingSessionId)
        if (!messageMatches || !sessionMatches) {
            Log.w("RelayClient", "忽略过期的 pairing_committed")
            return
        }
        val expected = pendingPairingResponse ?: return
        val server = json.getJSONObject("server")
        if (json.optInt("protocolVersion") != RelaySecurity.PROTOCOL_VERSION ||
            server.optString("deviceId") != expected.deviceId ||
            server.optString("pairingPublicKey") != pendingPairingServerPublicKey
        ) {
            requestPairingReconciliation(pairingRequestGeneration)
            return
        }
        val finalized = context?.let {
            PairedDeviceManager(it).finalizePendingPairing(messageId, pairingSessionId)
        }
        val canReportSuccess = DevicePairingTransactions.canReportSuccess(
            responseType = "pairing_committed",
            messageMatches = messageMatches,
            sessionMatches = sessionMatches,
            localFinalizeSucceeded = finalized != null
        )
        if (!canReportSuccess) {
            requestPairingReconciliation(pairingRequestGeneration)
            return
        }
        completePairing(expected)
    }

    private fun handlePairingAborted(json: JSONObject) {
        val messageId = json.optString("messageId", "")
        val pairingSessionId = json.optString("pairingSessionId", "")
        if (!ReliabilityPolicy.matchesPendingPairingRequest(messageId, pendingPairingMessageId) ||
            pairingSessionId != pendingPairingSessionId
        ) {
            Log.w("RelayClient", "忽略过期的 pairing_aborted")
            return
        }
        failPairing(
            Exception(json.optString("message", "配对已取消")),
            rollbackPrepared = true
        )
    }

    private fun sendPairingAbort(messageId: String, pairingSessionId: String, reasonCode: String) {
        if (!ReliabilityPolicy.isValidPairingSessionId(pairingSessionId)) return
        webSocket?.send(JSONObject().apply {
            put("type", "pairing_abort")
            put("messageId", messageId)
            put("pairingSessionId", pairingSessionId)
            put("reasonCode", reasonCode)
        }.toString())
    }

    private fun rollbackPreparedPairing(): Boolean {
        val messageId = pendingPairingMessageId ?: return true
        val sessionId = pendingPairingSessionId ?: return true
        return context?.let {
            PairedDeviceManager(it).rollbackPendingPairing(messageId, sessionId)
        } ?: false
    }

    private fun failPairing(error: Throwable, rollbackPrepared: Boolean) {
        var finalError = error
        if (rollbackPrepared && !rollbackPreparedPairing()) {
            finalError = Exception("配对失败且本地回滚未完成，请重启应用后重试", error)
        }
        val callback = pairingCallback
        clearPairingRuntime()
        callback?.invoke(Result.failure(finalError))
    }

    private fun completePairing(response: PairingResponse) {
        val callback = pairingCallback
        clearPairingRuntime()
        callback?.invoke(Result.success(response))
    }

    private fun clearPairingRuntime() {
        ActivePairingRegistry.clear(pendingPairingMessageId)
        pairingCallback = null
        pendingPairingPrivateKey = null
        pendingPairingMessageId = null
        pendingPairingSessionId = null
        pendingPairingResponse = null
        pendingPairingServerPublicKey = null
        pairingCommitMayHaveBeenSent = false
        pairingDeadlineMs = 0L
        pairingReconciliationInFlight = false
        pairingReconciliationAttempt = 0
        pairingRequestGeneration += 1
    }
    
    private fun register(context: android.content.Context) {
        val deviceName = android.os.Build.MODEL
        val (deviceId, authToken) = try {
            val token = RelaySecurity.authToken(context)
            RelaySecurity.deviceIdFromAuthToken(token) to token
        } catch (error: Exception) {
            Log.e("RelayClient", "❌ 无法读取 v2 安全身份", error)
            failPairing(error, rollbackPrepared = true)
            disconnect()
            return
        }
        val registeredDeviceId = if (channel == "primary") deviceId else "${deviceId}_$channel"
        val message = JSONObject().apply {
            put("type", "register")
            put("protocolVersion", 2)
            put("role", "client")
            put("deviceId", registeredDeviceId)
            put("deviceName", deviceName)
            put("authToken", authToken)
            put("platform", "android")
            put("channel", channel)
        }
        
        Log.d("RelayClient", "📝 发送注册请求 (设备ID: $deviceId)")
        webSocket?.send(message.toString())
    }
    
    suspend fun verifyPairingCode(code: String): Result<PairingResponse> {
        return suspendCancellableCoroutine { continuation ->
            if (!isRegistered || channel != "primary") {
                continuation.resume(Result.failure(Exception("未连接到中继服务器")))
                return@suspendCancellableCoroutine
            }
            if (!code.matches(Regex("\\d{6}"))) {
                continuation.resume(Result.failure(Exception("配对码必须是 6 位数字")))
                return@suspendCancellableCoroutine
            }
            if (pairingCallback != null || pendingPairingPrivateKey != null || pendingPairingMessageId != null) {
                continuation.resume(Result.failure(Exception("已有配对请求正在处理")))
                return@suspendCancellableCoroutine
            }
            val deviceManager = context?.let(::PairedDeviceManager)
            if (deviceManager?.hasCorruptedStorage() == true) {
                continuation.resume(
                    Result.failure(Exception("本地配对数据损坏，已停止配对以避免覆盖密钥"))
                )
                return@suspendCancellableCoroutine
            }
            if (deviceManager?.pendingPairing() != null) {
                continuation.resume(Result.failure(Exception("正在核对上次未完成的配对，请稍后重试")))
                return@suspendCancellableCoroutine
            }

            pairingRequestGeneration += 1
            val requestGeneration = pairingRequestGeneration
            pairingDeadlineMs = System.currentTimeMillis() + 40_000L
            
            pairingCallback = { result ->
                if (continuation.isActive) continuation.resume(result)
            }
            
            val keyPair = RelaySecurity.generatePairingKeyPair()
            val messageId = RelaySecurity.newMessageId()
            pendingPairingPrivateKey = keyPair.privateKey
            pendingPairingMessageId = messageId
            val message = JSONObject().apply {
                put("type", "verify_code")
                put("messageId", messageId)
                put("code", code)
                put("pairingPublicKey", keyPair.publicKey)
            }
            Log.d("RelayClient", "🔢 发送 6 位配对码验证请求")
            if (webSocket?.send(message.toString()) != true) {
                failPairing(Exception("配对请求发送失败"), rollbackPrepared = true)
                return@suspendCancellableCoroutine
            }

            continuation.invokeOnCancellation {
                if (pairingRequestGeneration == requestGeneration) {
                    val requestMessageId = pendingPairingMessageId
                    val session = pendingPairingSessionId
                    val requiresAuthorityReconciliation = pairingCommitMayHaveBeenSent
                    if (requestMessageId != null && session != null) {
                        sendPairingAbort(requestMessageId, session, "CLIENT_CANCELLED")
                    }
                    failPairing(
                        Exception("配对已取消"),
                        rollbackPrepared = !requiresAuthorityReconciliation
                    )
                    if (requiresAuthorityReconciliation && isRegistered) {
                        syncTrustListInternal()
                    }
                }
            }

            schedulePairingTimeout(requestGeneration)
        }
    }

    private fun schedulePairingTimeout(requestGeneration: Long) {
        val remaining = (pairingDeadlineMs - System.currentTimeMillis()).coerceAtLeast(1L)
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
            if (pairingRequestGeneration != requestGeneration || pairingCallback == null) return@postDelayed
            val extra = pairingDeadlineMs - System.currentTimeMillis()
            if (extra > 0) {
                schedulePairingTimeout(requestGeneration)
                return@postDelayed
            }
            val message = pendingPairingMessageId
            val session = pendingPairingSessionId
            if (!pairingCommitMayHaveBeenSent && message != null && session != null) {
                sendPairingAbort(message, session, "CLIENT_TIMEOUT")
            }
            if (DevicePairingTransactions.shouldReconcileAuthorityOnTimeout(
                    pairingCommitMayHaveBeenSent
                )) {
                requestPairingReconciliation(requestGeneration)
                return@postDelayed
            }
            failPairing(
                Exception("配对请求超时，请重试"),
                rollbackPrepared = true
            )
        }, remaining)
    }

    private fun requestPairingReconciliation(requestGeneration: Long) {
        if (pairingReconciliationInFlight) return
        if (!isConnected || !isRegistered) {
            failPairing(
                Exception("连接中断，已保留未完成配对并将在重连后核对"),
                rollbackPrepared = false
            )
            return
        }
        pairingReconciliationInFlight = true
        syncTrustList { snapshot ->
            if (pairingRequestGeneration != requestGeneration || pairingCallback == null) return@syncTrustList
            pairingReconciliationInFlight = false
            val appContext = context
            val response = pendingPairingResponse
            if (appContext == null || response == null) {
                failPairing(Exception("无法核对配对状态"), rollbackPrepared = false)
                return@syncTrustList
            }
            val reconciliation = PairedDeviceManager(appContext).reconcilePendingPairing(
                snapshot.devices.map { it.id }.toSet(),
                snapshot.pendingPairings,
                explicitlyRequestedByPairing = true
            )
            when {
                !reconciliation.saved -> failPairing(
                    Exception("配对状态核对后无法安全保存"),
                    rollbackPrepared = false
                )
                reconciliation.action == PairingReconciliationAction.FINALIZE -> completePairing(response)
                reconciliation.action == PairingReconciliationAction.WAIT -> {
                    pairingReconciliationInFlight = false
                    val delay = DevicePairingTransactions.reconciliationBackoffMs(
                        pairingReconciliationAttempt++
                    )
                    android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                        if (pairingRequestGeneration == requestGeneration && pairingCallback != null) {
                            requestPairingReconciliation(requestGeneration)
                        }
                    }, delay)
                }
                else -> failPairing(Exception("配对未获服务端确认"), rollbackPrepared = false)
            }
        }
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
            if (pairingRequestGeneration == requestGeneration && pairingReconciliationInFlight) {
                pairingReconciliationInFlight = false
                val delay = DevicePairingTransactions.reconciliationBackoffMs(
                    pairingReconciliationAttempt++
                )
                android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                    if (pairingRequestGeneration == requestGeneration && pairingCallback != null) {
                        requestPairingReconciliation(requestGeneration)
                    }
                }, delay)
            }
        }, 12_000L)
    }

    fun cancelPairing() {
        if (pairingCallback == null) return
        val messageId = pendingPairingMessageId
        val sessionId = pendingPairingSessionId
        val requiresAuthorityReconciliation = pairingCommitMayHaveBeenSent
        if (messageId != null && sessionId != null) {
            sendPairingAbort(messageId, sessionId, "CLIENT_CANCELLED")
        }
        failPairing(
            Exception("配对已取消"),
            rollbackPrepared = !requiresAuthorityReconciliation
        )
        if (requiresAuthorityReconciliation && isRegistered) {
            syncTrustListInternal()
        }
    }
    
    /**
     * 发送解除配对请求到中继服务器
     * @param targetDeviceId 要解除配对的目标设备ID（PC端）
     */
    fun sendUnpairRequest(targetDeviceId: String, callback: (Result<String>) -> Unit) {
        if (!isRegistered) {
            Log.w("RelayClient", "⚠️ 无法发送解除配对请求: 未连接到中继服务器")
            callback(Result.failure(Exception("未连接到中继服务器")))
            return
        }
        
        val message = JSONObject().apply {
            put("type", "unpair_device")
            put("targetDeviceId", targetDeviceId)
        }
        
        unpairCallback = callback
        Log.d("RelayClient", "💔 发送解除配对请求: $targetDeviceId")
        if (webSocket?.send(message.toString()) != true) {
            unpairCallback = null
            callback(Result.failure(Exception("解除配对请求发送失败")))
            return
        }

        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
            val pending = unpairCallback ?: return@postDelayed
            unpairCallback = null
            pending(Result.failure(Exception("解除配对请求超时")))
        }, 10_000)
    }

    /**
     * 设置设备备注名（同步到服务器）
     * @param targetDeviceId 目标设备ID
     * @param alias 备注名，传 null 或空字符串则清除备注
     */
    fun setDeviceAlias(targetDeviceId: String, alias: String?) {
        if (!isConnected) {
            Log.w("RelayClient", "⚠️ 无法设置备注名: 未连接到中继服务器")
            return
        }

        val message = JSONObject().apply {
            put("type", "set_device_alias")
            put("targetDeviceId", targetDeviceId)
            put("alias", alias ?: JSONObject.NULL)
        }

        Log.d("RelayClient", "✏️ 发送设备备注: $targetDeviceId -> $alias")
        webSocket?.send(message.toString())
    }

    /**
     * 请求同步信任列表
     * @param callback 回调函数，返回服务器上当前有效的配对设备列表
     */
    internal fun syncTrustList(callback: (TrustListSnapshot) -> Unit) {
        if (!isConnected) {
            Log.w("RelayClient", "⚠️ 无法同步信任列表: 未连接到中继服务器")
            callback(TrustListSnapshot(emptyList(), emptyList()))
            return
        }
        
        trustListCallback = callback
        
        val message = JSONObject().apply {
            put("type", "sync_trust_list")
        }
        
        Log.d("RelayClient", "📋 请求同步信任列表")
        webSocket?.send(message.toString())
    }
    
    /**
     * 内部同步方法：启动时自动调用，以服务器配对列表为准覆盖本地
     */
    private fun syncTrustListInternal(recoveryAttempt: Int = 0, onComplete: () -> Unit = {}) {
        if (!isConnected) {
            Log.w("RelayClient", "⚠️ 无法同步信任列表: 未连接到中继服务器")
            return
        }
        
        // 设置回调处理服务器返回的信任列表 - 以服务器为准覆盖本地
        trustListCallback = trustCallback@ { snapshot ->
            var waitingForAuthority = false
            context?.let { ctx ->
                val deviceManager = PairedDeviceManager(ctx)
                val serverDevices = snapshot.devices
                val serverDeviceIdSet = serverDevices.map { it.id }.toSet()
                val reconciliation = deviceManager.reconcilePendingPairing(
                    serverDeviceIdSet,
                    snapshot.pendingPairings
                )
                if (!reconciliation.saved) {
                    Log.e("RelayClient", "核对未完成配对时持久化失败")
                }
                val localDevices = deviceManager.getPairedDevices()
                val protectedPendingId = deviceManager.pendingPairing()?.deviceId

                // 1. 删除服务器上不存在的本地设备
                var removedCount = 0
                val staleDeviceIds = ReliabilityPolicy.staleDeviceIdsAfterTrustSync(
                    localDevices.map { it.deviceId },
                    serverDeviceIdSet
                ).filterNot { it == protectedPendingId }.toSet()
                localDevices.forEach { localDevice ->
                    if (localDevice.deviceId in staleDeviceIds) {
                        if (deviceManager.removeDevice(localDevice.deviceId)) {
                            Log.d("RelayClient", "➖ 移除本地过期配对: ${localDevice.getDisplayName()}")
                            removedCount++
                        } else {
                            Log.e("RelayClient", "移除本地过期配对失败: ${localDevice.deviceId}")
                        }
                    }
                }

                // 2. 用服务器返回的名称更新本地设备信息
                serverDevices.forEach { trustDevice ->
                    val localDevice = localDevices.firstOrNull { it.deviceId == trustDevice.id }
                    if (localDevice != null) {
                        var needUpdate = false
                        var updatedDevice = localDevice

                        // 更新 deviceName（原始名称）
                        if (trustDevice.name.isNotEmpty() && trustDevice.name != localDevice.deviceName) {
                            updatedDevice = updatedDevice.copy(deviceName = trustDevice.name)
                            needUpdate = true
                        }

                        // 用服务器备注名恢复本地备注（如果本地没有而服务器有）
                        if (trustDevice.customName != null && localDevice.customName == null) {
                            updatedDevice = updatedDevice.copy(customName = trustDevice.customName)
                            needUpdate = true
                        }

                        if (needUpdate) {
                            deviceManager.addDevice(updatedDevice)
                            Log.d("RelayClient", "🔄 更新设备信息: ${trustDevice.id} -> name=${trustDevice.name}, customName=${trustDevice.customName}")
                        }
                    }
                }

                if (removedCount > 0) {
                    Log.d("RelayClient", "✅ 同步完成: 移除 $removedCount 个过期配对")
                } else {
                    Log.d("RelayClient", "✅ 本地与服务器配对列表一致")
                }
                if (reconciliation.action == PairingReconciliationAction.WAIT) {
                    waitingForAuthority = true
                    val delay = DevicePairingTransactions.reconciliationBackoffMs(recoveryAttempt)
                    android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                        if (isRegistered) syncTrustListInternal(recoveryAttempt + 1, onComplete)
                    }, delay)
                }
            }
            if (waitingForAuthority) return@trustCallback
            onComplete()
        }

        val message = JSONObject().apply {
            put("type", "sync_trust_list")
        }

        Log.d("RelayClient", "🔄 启动时自动同步信任列表")
        if (webSocket?.send(message.toString()) != true) onComplete()
    }
    
    /**
     * 查询在线的 PC 设备列表
     * 增加等待机制：如果当前未连接，会尝试等待一小段时间看是否能连上
     * @param callback 回调函数，返回在线设备列表
     */
    fun discoverOnlineDevices(callback: (List<OnlineDeviceInfo>) -> Unit) {
        val maxWaitMs = 3000L
        val checkIntervalMs = 500L
        var waitedMs = 0L

        fun performDiscover() {
            if (!isConnected) {
                Log.w("RelayClient", "⚠️ 无法查询在线设备: 尝试等待 $maxWaitMs ms 后仍未连接")
                callback(emptyList())
                return
            }

            onlineDevicesCallback = callback
            val message = JSONObject().apply {
                put("type", "discover")
            }
            Log.d("RelayClient", "🔍 [DEBUG] 发送 DISCOVER 请求...")
            webSocket?.send(message.toString())

            // 5秒请求超时
            android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                if (onlineDevicesCallback != null) {
                    Log.w("RelayClient", "⚠️ 查询在线设备超时")
                    onlineDevicesCallback?.invoke(emptyList())
                    onlineDevicesCallback = null
                }
            }, 5000)
        }

        // 递归检查连接逻辑
        fun checkAndProceed() {
            if (isConnected) {
                if (waitedMs > 0) Log.i("RelayClient", "✅ 等待 $waitedMs ms 后连接已恢复，继续执行 DISCOVER")
                performDiscover()
            } else if (waitedMs < maxWaitMs) {
                waitedMs += checkIntervalMs
                android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                    checkAndProceed()
                }, checkIntervalMs)
            } else {
                performDiscover() // 最终尝试
            }
        }

        checkAndProceed()
    }
    
    fun disconnect() {
        stopHeartbeat()
        webSocket?.let { socket ->
            if (!socket.close(1000, "正常关闭")) {
                socket.cancel()
            }
        }
        webSocket = null
        isConnected = false
        isRegistered = false
        connectionCallback = null
        failPairing(
            Exception("连接已主动断开"),
            rollbackPrepared = !pairingCommitMayHaveBeenSent
        )
        unpairCallback?.invoke(Result.failure(Exception("连接已主动断开")))
        unpairCallback = null
        trustListCallback = null
        onlineDevicesCallback = null
        serverStatusCallback = null
        context = null
        Log.d("RelayClient", "👋 已断开中继服务器连接")
    }
    
    /**
     * 启动应用层心跳
     * 每30秒发送一次 {type:"heartbeat"} 消息，确保服务器的 lastHeartbeat 被更新
     */
    private fun startHeartbeat() {
        stopHeartbeat()
        heartbeatHandler = android.os.Handler(android.os.Looper.getMainLooper())
        heartbeatRunnable = object : Runnable {
            override fun run() {
                if (isConnected) {
                    try {
                        webSocket?.send("""{"type":"heartbeat"}""")
                        Log.d("RelayClient", "💓 发送心跳")
                    } catch (e: Exception) {
                        Log.e("RelayClient", "💓 心跳发送失败", e)
                    }
                    heartbeatHandler?.postDelayed(this, 30000)
                }
            }
        }
        heartbeatHandler?.postDelayed(heartbeatRunnable!!, 30000)
    }
    
    /**
     * 停止心跳
     */
    private fun stopHeartbeat() {
        heartbeatRunnable?.let { heartbeatHandler?.removeCallbacks(it) }
        heartbeatHandler = null
        heartbeatRunnable = null
    }
}
