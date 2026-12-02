package com.nextype.android

import android.content.Context
import android.util.Log

/**
 * 设备ID管理器
 * 
 * v2 设备 ID 由安全存储中的 authToken 确定性派生。
 * 旧版独立设备 ID 不再迁移，避免 ID 与认证令牌脱节。
 */
class DeviceIDManager private constructor() {
    
    companion object {
        @Volatile
        private var instance: DeviceIDManager? = null
        
        fun getInstance(): DeviceIDManager {
            return instance ?: synchronized(this) {
                instance ?: DeviceIDManager().also { instance = it }
            }
        }
    }
    
    private var cachedDeviceId: String? = null
    
    /**
     * 获取唯一的设备ID
     * 
     * 认证令牌无法安全读写时直接抛错，不生成新身份。
     */
    @Synchronized
    fun getDeviceId(context: Context): String {
        // 从缓存返回
        cachedDeviceId?.let { return it }
        
        val authToken = RelaySecurity.authToken(context.applicationContext)
        val stableId = RelaySecurity.deviceIdFromAuthToken(authToken)
        cachedDeviceId = stableId

        Log.d("DeviceIDManager", "🔐 已从 v2 认证令牌派生设备 ID")
        return stableId
    }
    
    /**
     * 清除内存缓存（仅用于调试）。
     * authToken 不在此删除，因此不会意外改变服务端身份。
     */
    fun resetDeviceId(@Suppress("UNUSED_PARAMETER") context: Context) {
        cachedDeviceId = null
        Log.d("DeviceIDManager", "🔄 已清除设备 ID 内存缓存")
    }
}
