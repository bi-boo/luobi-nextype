package com.nextype.android

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.util.Log
import android.widget.LinearLayout
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import com.google.android.material.button.MaterialButton

class EmptyStateActivity : AppCompatActivity() {

    private var isRecoveryChecked = false
    private var recoveryRelayClient: RelayClient? = null
    private var storageCorruptionDialogShown = false
    private val recoveryTimeoutHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private val recoveryTimeoutRunnable = Runnable {
        val client = recoveryRelayClient ?: return@Runnable
        Log.w("EmptyState", "恢复配对查询超时，关闭临时连接")
        client.disconnect()
        recoveryRelayClient = null
        if (PairedDeviceManager(this).pendingPairing() != null) {
            isRecoveryChecked = false
            recoveryTimeoutHandler.postDelayed({ tryRecoverPairingFromServer() }, 2_000L)
        }
    }
    
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_empty_state)
        
        // 配对电脑按钮
        val addDeviceButton = findViewById<MaterialButton>(R.id.addDeviceButton)
        addDeviceButton.setOnClickListener {
            val intent = Intent(this, PairingActivity::class.java)
            startActivity(intent)
        }
        
        // 复制域名
        val copyUrlLayout = findViewById<LinearLayout>(R.id.copyUrlLayout)
        copyUrlLayout.setOnClickListener {
            val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip = ClipData.newPlainText("网址", "yuanfengai.cn")
            clipboard.setPrimaryClip(clip)
            Toast.makeText(this, "已复制", Toast.LENGTH_SHORT).show()
        }
        
        // 使用场景 - 跳转到 ScenarioActivity
        val scenarioButton = findViewById<android.widget.TextView>(R.id.scenarioButton)
        scenarioButton.setOnClickListener {
            val intent = Intent(this, ScenarioActivity::class.java)
            startActivity(intent)
        }

        // 稍后配对 - 跳过配对直接进入主界面
        val skipButton = findViewById<android.widget.TextView>(R.id.skipButton)
        skipButton.setOnClickListener {
            val intent = Intent(this, MainActivity::class.java)
            startActivity(intent)
            finish()
        }

        if (blockForCorruptedStorage()) return
        
        tryRecoverPairingFromServer()
    }
    
    override fun onResume() {
        super.onResume()
        if (blockForCorruptedStorage()) return
        // 检查是否已有配对设备,如果有则跳转到主界面
        if (hasPairedDevice()) {
            val intent = Intent(this, MainActivity::class.java)
            startActivity(intent)
            finish()
        } else if (recoveryRelayClient == null) {
            // 从配对页返回时，核对可能丢失 final 的持久化 provisional。
            isRecoveryChecked = false
            tryRecoverPairingFromServer()
        }
    }
    
    private fun hasPairedDevice(): Boolean {
        return PairedDeviceManager(this).hasPairedDevices()
    }

    private fun blockForCorruptedStorage(): Boolean {
        if (!PairedDeviceManager(this).hasCorruptedStorage()) {
            findViewById<MaterialButton>(R.id.addDeviceButton).apply {
                isEnabled = true
                text = "配对电脑"
            }
            findViewById<android.widget.TextView>(R.id.skipButton).isEnabled = true
            return false
        }

        recoveryTimeoutHandler.removeCallbacks(recoveryTimeoutRunnable)
        recoveryRelayClient?.disconnect()
        recoveryRelayClient = null
        findViewById<MaterialButton>(R.id.addDeviceButton).apply {
            isEnabled = false
            text = "本地配对数据需要修复"
        }
        findViewById<android.widget.TextView>(R.id.skipButton).isEnabled = false

        if (!storageCorruptionDialogShown && !isFinishing) {
            storageCorruptionDialogShown = true
            androidx.appcompat.app.AlertDialog.Builder(this)
                .setTitle("本地配对数据损坏")
                .setMessage(
                    "为避免覆盖现有安全密钥，已停止配对和连接。" +
                        "请重新安装应用后再配对电脑。"
                )
                .setPositiveButton("知道了", null)
                .show()
        }
        return true
    }
    
    /**
     * 尝试从服务器恢复配对信息
     * 用于设备ID稳定后，卸载重装App时自动恢复配对关系
     */
    private fun tryRecoverPairingFromServer() {
        if (blockForCorruptedStorage()) return
        if (isRecoveryChecked) return
        isRecoveryChecked = true
        
        // 如果本地已有配对设备，无需恢复
        if (hasPairedDevice()) {
            Log.d("EmptyState", "本地已有配对设备，无需恢复")
            return
        }
        
        Log.d("EmptyState", "🔄 尝试从服务器恢复配对信息...")
        
        val relayClient = RelayClient()
        recoveryRelayClient = relayClient
        recoveryTimeoutHandler.postDelayed(recoveryTimeoutRunnable, 15_000)
        relayClient.connect(this, autoSyncTrustList = false) {
            requestRecoverySnapshot(relayClient, attempt = 0)
        }
    }

    private fun requestRecoverySnapshot(relayClient: RelayClient, attempt: Int) {
        relayClient.syncTrustList { snapshot ->
            runOnUiThread {
                if (recoveryRelayClient !== relayClient) return@runOnUiThread
                recoveryTimeoutHandler.removeCallbacks(recoveryTimeoutRunnable)
                val manager = PairedDeviceManager(this)
                if (manager.hasCorruptedStorage()) {
                    blockForCorruptedStorage()
                    return@runOnUiThread
                }
                val reconciliation = manager.reconcilePendingPairing(
                    snapshot.devices.map { it.id }.toSet(),
                    snapshot.pendingPairings
                )
                if (!reconciliation.saved) {
                    Toast.makeText(this, "未完成配对核对失败，请重启应用", Toast.LENGTH_LONG).show()
                } else if (reconciliation.action == PairingReconciliationAction.WAIT) {
                    if (attempt == 0) {
                        Toast.makeText(this, "配对正在安全确认，请稍候…", Toast.LENGTH_LONG).show()
                    }
                    val delay = DevicePairingTransactions.reconciliationBackoffMs(attempt)
                    recoveryTimeoutHandler.postDelayed({
                        if (recoveryRelayClient === relayClient) {
                            recoveryTimeoutHandler.postDelayed(recoveryTimeoutRunnable, 15_000L)
                            requestRecoverySnapshot(relayClient, attempt + 1)
                        }
                    }, delay)
                    return@runOnUiThread
                } else if (manager.hasPairedDevices()) {
                    relayClient.disconnect()
                    recoveryRelayClient = null
                    startActivity(Intent(this, MainActivity::class.java))
                    finish()
                    return@runOnUiThread
                }
                if (snapshot.devices.isNotEmpty()) {
                    Toast.makeText(
                        this,
                        "检测到旧配对记录，请输入电脑上的新配对码恢复安全连接",
                        Toast.LENGTH_LONG
                    ).show()
                }
                relayClient.disconnect()
                recoveryRelayClient = null
            }
        }
    }

    override fun onDestroy() {
        recoveryTimeoutHandler.removeCallbacks(recoveryTimeoutRunnable)
        recoveryRelayClient?.disconnect()
        recoveryRelayClient = null
        super.onDestroy()
    }

}
