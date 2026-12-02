package com.nextype.android

import android.content.Context
import android.util.Base64
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONObject
import java.math.BigInteger
import java.nio.charset.StandardCharsets
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.security.spec.PKCS8EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

object RelaySecurity {
    const val PROTOCOL_VERSION = 2
    private const val ALGORITHM = "A256GCM"
    private const val MAX_CLOCK_SKEW_MS = 5 * 60 * 1000L
    private const val CREDENTIALS_FILE = "nextype_relay_credentials_v2"
    private const val AUTH_TOKEN_KEY = "relay_auth_token"
    private val random = SecureRandom()

    class InvalidCredentialException(message: String) : SecurityException(message)

    data class PairingKeyPair(val privateKey: String, val publicKey: String)

    @Throws(SecurityException::class)
    @Synchronized
    fun authToken(context: Context): String {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        val preferences = EncryptedSharedPreferences.create(
            context,
            CREDENTIALS_FILE,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
        preferences.getString(AUTH_TOKEN_KEY, null)?.let { existing ->
            if (!isValidAuthToken(existing)) {
                throw InvalidCredentialException("设备安全凭据已损坏，已停止连接")
            }
            return existing
        }

        val token = randomBytes(32).base64Url()
        check(preferences.edit().putString(AUTH_TOKEN_KEY, token).commit()) {
            "无法安全保存中继认证令牌"
        }
        return token
    }

    fun isValidAuthToken(value: String): Boolean =
        value.length in 43..128 && value.all {
            it in 'A'..'Z' || it in 'a'..'z' || it in '0'..'9' || it == '_' || it == '-'
        }

    /**
     * v2 设备身份只由安全存储中的认证令牌派生。
     * 这保证 deviceId 与 authToken 始终成对，不会复用 1.x 时代的独立设备 ID。
     */
    fun deviceIdFromAuthToken(authToken: String): String {
        require(authToken.isNotBlank()) { "设备认证令牌不能为空" }
        val digest = MessageDigest.getInstance("SHA-256").digest(
            "nextype-device-v2\u0000$authToken".toByteArray(StandardCharsets.UTF_8)
        )
        return digest.take(16).joinToString("") { "%02x".format(it) }
    }

    fun generatePairingKeyPair(): PairingKeyPair {
        val generator = KeyPairGenerator.getInstance("EC")
        generator.initialize(ECGenParameterSpec("secp256r1"), random)
        val pair = generator.generateKeyPair()
        return PairingKeyPair(
            privateKey = pair.private.encoded.base64(),
            publicKey = encodeUncompressed(pair.public as ECPublicKey).base64()
        )
    }

    fun newMessageId(): String = randomBytes(18).base64Url()

    fun deriveSharedKey(
        privateKey: String,
        peerPublicKey: String,
        localDeviceId: String,
        peerDeviceId: String
    ): String {
        val keyFactory = KeyFactory.getInstance("EC")
        val private = keyFactory.generatePrivate(PKCS8EncodedKeySpec(privateKey.base64Decode()))
        val peer = keyFactory.generatePublic(ECPublicKeySpec(
            decodeUncompressed(peerPublicKey.base64Decode()),
            p256Parameters()
        ))
        val agreement = KeyAgreement.getInstance("ECDH")
        agreement.init(private)
        agreement.doPhase(peer, true)
        val ids = listOf(localDeviceId, peerDeviceId).sorted()
        val saltInput = "${ids[0]}\u0000${ids[1]}".toByteArray(StandardCharsets.UTF_8)
        val salt = java.security.MessageDigest.getInstance("SHA-256").digest(saltInput)
        return hkdfSha256(agreement.generateSecret(), salt, "nextype-e2e-v2".toByteArray(), 32).toHex()
    }

    fun encrypt(payload: JSONObject, keyHex: String, from: String, to: String): JSONObject {
        val key = decodeKey(keyHex)
        val nonce = randomBytes(12)
        val messageId = randomBytes(18).base64Url()
        val sentAt = System.currentTimeMillis()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad(from, to, messageId, sentAt))
        val encrypted = cipher.doFinal(payload.toString().toByteArray(StandardCharsets.UTF_8))
        return JSONObject().apply {
            put("version", PROTOCOL_VERSION)
            put("algorithm", ALGORITHM)
            put("nonce", nonce.base64())
            put("ciphertext", encrypted.base64())
            put("messageId", messageId)
            put("sentAt", sentAt)
        }
    }

    fun decrypt(
        envelope: JSONObject,
        keyHex: String,
        from: String,
        to: String,
        replayCache: ReplayCache
    ): JSONObject {
        require(envelope.optInt("version") == PROTOCOL_VERSION && envelope.optString("algorithm") == ALGORITHM) {
            "不支持的加密协议"
        }
        val messageId = envelope.getString("messageId")
        val sentAt = envelope.getLong("sentAt")
        require(kotlin.math.abs(System.currentTimeMillis() - sentAt) <= MAX_CLOCK_SKEW_MS) { "消息已过期" }
        val nonce = envelope.getString("nonce").base64Decode()
        require(nonce.size == 12) { "随机数长度无效" }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(decodeKey(keyHex), "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad(from, to, messageId, sentAt))
        val plaintext = cipher.doFinal(envelope.getString("ciphertext").base64Decode())
        require(replayCache.accept(messageId)) { "检测到重复消息" }
        return JSONObject(String(plaintext, StandardCharsets.UTF_8))
    }

    class ReplayCache(private val capacity: Int = 1024) {
        private val ids = LinkedHashSet<String>()

        @Synchronized
        fun accept(messageId: String): Boolean {
            if (messageId.length < 16 || !ids.add(messageId)) return false
            while (ids.size > capacity) ids.remove(ids.first())
            return true
        }
    }

    private fun p256Parameters(): ECParameterSpec {
        val parameters = AlgorithmParameters.getInstance("EC")
        parameters.init(ECGenParameterSpec("secp256r1"))
        return parameters.getParameterSpec(ECParameterSpec::class.java)
    }

    private fun encodeUncompressed(publicKey: ECPublicKey): ByteArray {
        return byteArrayOf(4) + unsigned32(publicKey.w.affineX) + unsigned32(publicKey.w.affineY)
    }

    private fun decodeUncompressed(encoded: ByteArray): ECPoint {
        require(encoded.size == 65 && encoded[0] == 4.toByte()) { "P-256 公钥格式无效" }
        return ECPoint(BigInteger(1, encoded.copyOfRange(1, 33)), BigInteger(1, encoded.copyOfRange(33, 65)))
    }

    private fun unsigned32(value: BigInteger): ByteArray {
        val bytes = value.toByteArray()
        val unsigned = if (bytes.size == 33 && bytes[0] == 0.toByte()) bytes.copyOfRange(1, 33) else bytes
        require(unsigned.size <= 32)
        return ByteArray(32 - unsigned.size) + unsigned
    }

    private fun hkdfSha256(secret: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(salt, "HmacSHA256"))
        val prk = mac.doFinal(secret)
        val output = ByteArray(length)
        var previous = ByteArray(0)
        var offset = 0
        var counter = 1
        while (offset < length) {
            mac.init(SecretKeySpec(prk, "HmacSHA256"))
            mac.update(previous)
            mac.update(info)
            mac.update(counter.toByte())
            previous = mac.doFinal()
            val count = minOf(previous.size, length - offset)
            previous.copyInto(output, offset, 0, count)
            offset += count
            counter += 1
        }
        return output
    }

    private fun aad(from: String, to: String, messageId: String, sentAt: Long): ByteArray =
        "nextype-relay-v2|$from|$to|$messageId|$sentAt".toByteArray(StandardCharsets.UTF_8)

    private fun decodeKey(hex: String): ByteArray {
        require(hex.length == 64) { "共享密钥长度无效" }
        return ByteArray(32) { index -> hex.substring(index * 2, index * 2 + 2).toInt(16).toByte() }
    }

    private fun randomBytes(size: Int) = ByteArray(size).also(random::nextBytes)
    private fun ByteArray.base64() = Base64.encodeToString(this, Base64.NO_WRAP)
    private fun ByteArray.base64Url() = Base64.encodeToString(this, Base64.NO_WRAP or Base64.URL_SAFE).trimEnd('=')
    private fun String.base64Decode() = Base64.decode(this, Base64.DEFAULT)
    private fun ByteArray.toHex() = joinToString("") { "%02x".format(it) }
}
