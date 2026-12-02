package com.nextype.android

import android.app.Application
import android.content.Intent
import android.util.Log

/**
 * 应用级 Application 类
 * 优化后：移除了独立的控制通道，所有消息统一通过 MainActivity 的 dataWebSocket 处理
 */
class NextypeApplication : Application() {

    companion object {
        private const val TAG = "NextypeApp"

        // 单例访问
        lateinit var instance: NextypeApplication
            private set
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        // 安装全局崩溃收集器
        CrashHandler.install(this)
        Log.d(TAG, "🚀 NextypeApplication 启动")
    }

    /**
     * 处理指定设备的解除配对通知。
     * 仅在删除后没有任何配对设备时跳转空状态页。
     */
    fun handleUnpairNotification(deviceId: String) {
        Log.d(TAG, "💔 开始处理解除配对: $deviceId")

        // 在主线程执行
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            val deviceManager = PairedDeviceManager(this)
            deviceManager.removeDevice(deviceId)

            if (deviceManager.hasPairedDevices()) {
                Log.d(TAG, "💔 已删除指定设备，保留其他配对")
                return@post
            }

            // 跳转到空白页面（使用 FLAG_ACTIVITY_NEW_TASK 因为从 Application 启动）
            val intent = Intent(this, EmptyStateActivity::class.java)
            intent.flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
            startActivity(intent)

            Log.d(TAG, "💔 已无配对设备，跳转到空状态页")
        }
    }
}
