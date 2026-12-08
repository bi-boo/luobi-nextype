package com.nextype.android

import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * 查询官网公布的最新版本。只由设置页在打开时调用，应用不会在后台自行联网检查。
 * 下载地址不取自返回内容，固定打开 GitHub Releases 页面。
 */
internal object UpdateChecker {
    const val RELEASES_URL = "https://github.com/bi-boo/luobi-nextype/releases/latest"
    private const val VERSION_URL = "https://yuanfengai.cn/version.json"

    private val client = OkHttpClient.Builder()
        .callTimeout(5, TimeUnit.SECONDS)
        .build()

    /** 只接受「主.次.修订」三段纯数字；任何一边解析不了都当作没有更新，不打扰用户。 */
    fun isNewerVersion(remote: String, local: String): Boolean {
        fun parse(version: String): List<Int>? {
            val parts = version.trim().split(".")
            if (parts.size != 3) return null
            return parts.map { part ->
                if (part.isEmpty() || !part.all(Char::isDigit)) return null
                part.toIntOrNull() ?: return null
            }
        }
        val remoteParts = parse(remote) ?: return false
        val localParts = parse(local) ?: return false
        for (index in 0 until 3) {
            if (remoteParts[index] != localParts[index]) return remoteParts[index] > localParts[index]
        }
        return false
    }

    /** 有新版本时在后台线程回调最新版本号；没有新版本或请求失败都不回调。 */
    fun check(currentVersion: String, onUpdateAvailable: (String) -> Unit) {
        client.newCall(Request.Builder().url(VERSION_URL).build()).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = Unit

            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (!it.isSuccessful) return
                    val latest = try {
                        JSONObject(it.body?.string().orEmpty()).optString("version")
                    } catch (e: Exception) {
                        return
                    }
                    if (isNewerVersion(latest, currentVersion)) onUpdateAvailable(latest)
                }
            }
        })
    }
}
