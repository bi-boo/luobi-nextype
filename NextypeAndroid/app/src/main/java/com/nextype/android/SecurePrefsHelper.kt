package com.nextype.android

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.util.concurrent.ConcurrentHashMap

/**
 * 加密 SharedPreferences 统一管理。
 * 加密存储不可用时拒绝继续，避免配对密钥静默降级为明文。
 */
object SecurePrefsHelper {

    private val cache = ConcurrentHashMap<String, SharedPreferences>()
    private val cacheLock = Any()

    /**
     * 获取加密 SharedPreferences 实例（线程安全，fail-closed）
     */
    fun getPrefs(context: Context, name: String): SharedPreferences {
        cache[name]?.let { return it }

        return synchronized(cacheLock) {
            cache[name] ?: createEncryptedPrefs(context.applicationContext, name).also {
                cache[name] = it
            }
        }
    }

    /**
     * 将旧的明文 SharedPreferences 迁移到加密存储
     * 已存在的加密值优先，只合并缺失项；全部落盘后清除明文副本。
     */
    fun migrateFromPlaintext(context: Context, name: String) {
        val plainPrefs = context.getSharedPreferences(name, Context.MODE_PRIVATE)
        val encryptedPrefs = getPrefs(context, name)

        val allData = plainPrefs.all
        if (allData.isEmpty()) return

        try {
            val editor = encryptedPrefs.edit()
            allData.forEach { (key, value) ->
                if (encryptedPrefs.contains(key)) return@forEach
                when (value) {
                    is String -> editor.putString(key, value)
                    is Boolean -> editor.putBoolean(key, value)
                    is Int -> editor.putInt(key, value)
                    is Long -> editor.putLong(key, value)
                    is Float -> editor.putFloat(key, value)
                    is Set<*> -> {
                        check(value.all { it is String }) { "不支持的 Set 类型: $key" }
                        @Suppress("UNCHECKED_CAST")
                        editor.putStringSet(key, value as Set<String>)
                    }
                    else -> error("不支持的 SharedPreferences 类型: $key")
                }
            }
            check(editor.commit()) { "加密存储写入失败" }
            // 只有加密写入真正落盘后才清除旧明文数据。
            check(plainPrefs.edit().clear().commit()) { "旧明文数据清理失败" }
            Log.d("SecurePrefsHelper", "已将 $name 迁移到加密存储 (${allData.size} 条)")
        } catch (e: Exception) {
            Log.e("SecurePrefsHelper", "数据迁移失败，保留明文备份", e)
        }
    }

    private fun createEncryptedPrefs(context: Context, name: String): SharedPreferences {
        return try {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                "${name}_encrypted",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        } catch (e: Exception) {
            Log.e("SecurePrefsHelper", "EncryptedSharedPreferences 创建失败，已拒绝明文降级", e)
            throw IllegalStateException("安全存储不可用", e)
        }
    }
}
