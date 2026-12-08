use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use hkdf::Hkdf;
use p256::ecdh::diffie_hellman;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};

const ALGORITHM: &str = "A256GCM";
const PROTOCOL_VERSION: u8 = 2;
const MAX_CLOCK_SKEW_MS: i64 = 5 * 60 * 1000;
const MAX_REPLAY_IDS: usize = 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedEnvelope {
    pub version: u8,
    pub algorithm: String,
    pub nonce: String,
    pub ciphertext: String,
    pub message_id: String,
    pub sent_at: i64,
}

#[derive(Debug, Default)]
pub struct ReplayCache {
    ids: HashSet<String>,
    order: VecDeque<String>,
}

impl ReplayCache {
    pub fn accept(&mut self, message_id: &str) -> bool {
        if self.ids.contains(message_id) {
            return false;
        }
        let owned = message_id.to_string();
        self.ids.insert(owned.clone());
        self.order.push_back(owned);
        while self.order.len() > MAX_REPLAY_IDS {
            if let Some(expired) = self.order.pop_front() {
                self.ids.remove(&expired);
            }
        }
        true
    }
}

pub fn generate_auth_token() -> String {
    let mut token = [0_u8; 32];
    OsRng.fill_bytes(&mut token);
    URL_SAFE_NO_PAD.encode(token)
}

/// 将本机身份绑定到系统凭据库中的随机认证令牌。
/// 仅取 SHA-256 的前 16 字节作为公开设备 ID，不暴露令牌本身。
pub fn derive_device_id(auth_token: &str) -> String {
    let digest = Sha256::digest(format!("nextype-device-v2\0{auth_token}").as_bytes());
    hex::encode(&digest[..16])
}

pub fn generate_pairing_keypair() -> (String, String) {
    let secret = SecretKey::random(&mut OsRng);
    let public = secret.public_key();
    (
        hex::encode(secret.to_bytes()),
        STANDARD.encode(public.to_encoded_point(false).as_bytes()),
    )
}

pub fn derive_shared_key(
    private_key_hex: &str,
    peer_public_key_b64: &str,
    local_device_id: &str,
    peer_device_id: &str,
) -> Result<String, String> {
    let private_bytes = hex::decode(private_key_hex).map_err(|_| "配对私钥格式无效".to_string())?;
    let secret = SecretKey::from_slice(&private_bytes).map_err(|_| "配对私钥无效".to_string())?;
    let public_bytes = STANDARD
        .decode(peer_public_key_b64)
        .map_err(|_| "对端公钥格式无效".to_string())?;
    let public =
        PublicKey::from_sec1_bytes(&public_bytes).map_err(|_| "对端公钥无效".to_string())?;
    let shared = diffie_hellman(secret.to_nonzero_scalar(), public.as_affine());

    let mut ids = [local_device_id, peer_device_id];
    ids.sort_unstable();
    let salt = Sha256::digest(format!("{}\0{}", ids[0], ids[1]).as_bytes());
    let hkdf = Hkdf::<Sha256>::new(Some(&salt), shared.raw_secret_bytes().as_slice());
    let mut key = [0_u8; 32];
    hkdf.expand(b"nextype-e2e-v2", &mut key)
        .map_err(|_| "共享密钥派生失败".to_string())?;
    Ok(hex::encode(key))
}

pub fn encrypt_payload(
    key_hex: &str,
    from: &str,
    to: &str,
    data: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let key = decode_key(key_hex)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "加密密钥无效".to_string())?;
    let mut nonce_bytes = [0_u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let mut message_id_bytes = [0_u8; 18];
    OsRng.fill_bytes(&mut message_id_bytes);
    let message_id = URL_SAFE_NO_PAD.encode(message_id_bytes);
    let sent_at = chrono::Utc::now().timestamp_millis();
    let aad = aad(from, to, &message_id, sent_at);
    let plaintext = serde_json::to_vec(data).map_err(|_| "消息序列化失败".to_string())?;
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "消息加密失败".to_string())?;

    serde_json::to_value(EncryptedEnvelope {
        version: PROTOCOL_VERSION,
        algorithm: ALGORITHM.to_string(),
        nonce: STANDARD.encode(nonce_bytes),
        ciphertext: STANDARD.encode(ciphertext),
        message_id,
        sent_at,
    })
    .map_err(|_| "加密信封序列化失败".to_string())
}

pub fn decrypt_payload(
    key_hex: &str,
    from: &str,
    to: &str,
    envelope_value: &serde_json::Value,
    replay_cache: &mut ReplayCache,
) -> Result<serde_json::Value, String> {
    decrypt_payload_at(
        chrono::Utc::now().timestamp_millis(),
        key_hex,
        from,
        to,
        envelope_value,
        replay_cache,
    )
}

fn decrypt_payload_at(
    now: i64,
    key_hex: &str,
    from: &str,
    to: &str,
    envelope_value: &serde_json::Value,
    replay_cache: &mut ReplayCache,
) -> Result<serde_json::Value, String> {
    let envelope: EncryptedEnvelope = serde_json::from_value(envelope_value.clone())
        .map_err(|_| "加密信封格式无效".to_string())?;
    if envelope.version != PROTOCOL_VERSION || envelope.algorithm != ALGORITHM {
        return Err("不支持的加密协议".to_string());
    }
    if now.saturating_sub(envelope.sent_at).abs() > MAX_CLOCK_SKEW_MS {
        return Err("消息已过期".to_string());
    }
    if envelope.message_id.len() < 16 {
        return Err("消息标识无效".to_string());
    }

    let nonce = STANDARD
        .decode(&envelope.nonce)
        .map_err(|_| "随机数格式无效".to_string())?;
    if nonce.len() != 12 {
        return Err("随机数长度无效".to_string());
    }
    let ciphertext = STANDARD
        .decode(&envelope.ciphertext)
        .map_err(|_| "密文格式无效".to_string())?;
    let key = decode_key(key_hex)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "解密密钥无效".to_string())?;
    let aad = aad(from, to, &envelope.message_id, envelope.sent_at);
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "消息认证失败".to_string())?;
    let value = serde_json::from_slice(&plaintext).map_err(|_| "消息内容格式无效".to_string())?;
    if !replay_cache.accept(&envelope.message_id) {
        return Err("检测到重复消息".to_string());
    }
    Ok(value)
}

fn decode_key(key_hex: &str) -> Result<[u8; 32], String> {
    let decoded = hex::decode(key_hex).map_err(|_| "共享密钥格式无效".to_string())?;
    decoded
        .try_into()
        .map_err(|_| "共享密钥长度无效".to_string())
}

fn aad(from: &str, to: &str, message_id: &str, sent_at: i64) -> String {
    format!("nextype-relay-v2|{from}|{to}|{message_id}|{sent_at}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peers_derive_the_same_key_and_reject_tampering_and_replay() {
        let (alice_secret, alice_public) = generate_pairing_keypair();
        let (bob_secret, bob_public) = generate_pairing_keypair();
        let alice_key =
            derive_shared_key(&alice_secret, &bob_public, "alice-dev", "bob-device").unwrap();
        let bob_key =
            derive_shared_key(&bob_secret, &alice_public, "bob-device", "alice-dev").unwrap();
        assert_eq!(alice_key, bob_key);

        let data =
            serde_json::json!({"type": "clipboard", "action": "paste-enter", "content": "hello"});
        let envelope = encrypt_payload(&alice_key, "alice-dev", "bob-device", &data).unwrap();
        let mut cache = ReplayCache::default();
        let decrypted =
            decrypt_payload(&bob_key, "alice-dev", "bob-device", &envelope, &mut cache).unwrap();
        assert_eq!(decrypted, data);
        assert!(
            decrypt_payload(&bob_key, "alice-dev", "bob-device", &envelope, &mut cache).is_err()
        );

        let mut tampered = envelope;
        tampered["ciphertext"] = serde_json::Value::String(STANDARD.encode([0_u8; 32]));
        assert!(decrypt_payload(
            &bob_key,
            "alice-dev",
            "bob-device",
            &tampered,
            &mut ReplayCache::default()
        )
        .is_err());
    }

    // 与 relay-server/test/e2e.test.js 共用的固定向量。
    // 任何一方改动密钥派生或信封格式，对应测试都会失败。
    #[test]
    fn key_derivation_and_envelope_match_cross_platform_fixed_vector() {
        let phone_id = derive_device_id(&"A".repeat(43));
        let desktop_id = derive_device_id(&"B".repeat(43));
        let phone_public = "BAIX5hfwtkQ5KCePlpmeaaI6TywVK99tbN9m5bgCgtTtGUp968uXcS0t2jyoWqh2Wlb0X8dYWZZS8ol8ZTBuV5Q=";
        let key =
            derive_shared_key(&"22".repeat(32), phone_public, &desktop_id, &phone_id).unwrap();
        assert_eq!(
            key,
            "17630e034c4b0981d74c475067538ce48c1b05b29b5dc33c85f7272ff5eb4844"
        );

        let sent_at = 1_783_785_600_000_i64;
        let envelope = serde_json::json!({
            "version": 2,
            "algorithm": "A256GCM",
            "nonce": STANDARD.encode([7_u8; 12]),
            "ciphertext": "p5qPmW5OHZ+iH/M4JsmYci3+J/Tk4OYe8tK9X06EGyRFwpSJkm3k731hUX6zrD2TPUypW/W0TVuhzCV4mAJ5FZvlltJO6zxB",
            "messageId": "fixed-vector-message-id",
            "sentAt": sent_at
        });
        let decrypted = decrypt_payload_at(
            sent_at,
            &key,
            &phone_id,
            &desktop_id,
            &envelope,
            &mut ReplayCache::default(),
        )
        .unwrap();
        assert_eq!(
            decrypted,
            serde_json::json!({"type": "clipboard", "content": "你好", "action": "paste"})
        );
    }

    #[test]
    fn device_id_is_bound_to_auth_token_with_fixed_vector() {
        let token = "A".repeat(43);
        assert_eq!(derive_device_id(&token), "822b8f6d9b2a5c90775c01f60eb4fc97");
    }
}
