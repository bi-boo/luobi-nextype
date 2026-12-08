// ============================================================
// 设备管理和配对码服务
// ============================================================

use parking_lot::RwLock;
use rand::Rng;
use std::time::{Duration, Instant};

/// 配对码信息
#[derive(Debug, Clone)]
pub struct PairingCodeInfo {
    pub code: String,
    pub created_at: Instant,
    pub expires_in: Duration,
}

impl PairingCodeInfo {
    /// 检查配对码是否已过期
    pub fn is_expired(&self) -> bool {
        self.created_at.elapsed() > self.expires_in
    }

    /// 获取剩余有效时间（秒）
    pub fn remaining_seconds(&self) -> u64 {
        if self.is_expired() {
            0
        } else {
            (self.expires_in - self.created_at.elapsed()).as_secs()
        }
    }
}

/// 设备管理器
pub struct DeviceManager {
    current_pairing_code: RwLock<Option<PairingCodeInfo>>,
}

impl DeviceManager {
    pub fn new() -> Self {
        Self {
            current_pairing_code: RwLock::new(None),
        }
    }

    /// 生成配对码
    ///
    /// # Arguments
    /// * `force_random` - 是否强制使用随机模式（用于重试时）
    pub fn generate_pairing_code(&self, _force_random: bool) -> String {
        // 6 位随机码提供约 19.8 bit 熵，并由中继端叠加设备/IP 尝试限制。
        let mut rng = rand::thread_rng();
        let code = format!("{:06}", rng.gen_range(100_000..1_000_000));

        // 存储配对码（60秒有效）
        *self.current_pairing_code.write() = Some(PairingCodeInfo {
            code: code.clone(),
            created_at: Instant::now(),
            expires_in: Duration::from_secs(60),
        });

        tracing::info!("🔑 已生成 6 位随机配对码 (60秒内有效)");
        crate::utils::e2e::record_pairing_code(&code);

        code
    }

    /// 验证配对码
    pub fn verify_pairing_code(&self, code: &str) -> bool {
        let mut pairing_code = self.current_pairing_code.write();

        match &*pairing_code {
            None => {
                tracing::warn!("❌ 没有活跃的配对码");
                false
            }
            Some(info) => {
                if info.is_expired() {
                    tracing::warn!("❌ 配对码已过期");
                    *pairing_code = None;
                    false
                } else if info.code == code {
                    tracing::info!("✅ 配对码验证成功");
                    // 验证成功后清除配对码
                    *pairing_code = None;
                    true
                } else {
                    tracing::warn!("❌ 配对码不匹配");
                    false
                }
            }
        }
    }

    /// 获取当前配对码信息
    pub fn get_current_pairing_code(&self) -> Option<(String, u64)> {
        let pairing_code = self.current_pairing_code.read();

        pairing_code.as_ref().and_then(|info| {
            if info.is_expired() {
                None
            } else {
                Some((info.code.clone(), info.remaining_seconds()))
            }
        })
    }

    /// 清除当前配对码
    pub fn clear_pairing_code(&self) {
        *self.current_pairing_code.write() = None;
    }

    /// 生成加密密钥
    pub fn generate_encryption_key() -> String {
        let mut key = [0u8; 32];
        rand::thread_rng().fill(&mut key);
        hex::encode(key)
    }
}

impl Default for DeviceManager {
    fn default() -> Self {
        Self::new()
    }
}

/// 生成二维码数据 URL
pub fn generate_qr_code_data_url(content: &str) -> Result<String, String> {
    use base64::Engine;
    use image::ImageEncoder;
    use qrcode::QrCode;

    let code = QrCode::new(content.as_bytes()).map_err(|e| e.to_string())?;
    let image = code.render::<image::Luma<u8>>().build();

    // 转换为 PNG 数据
    let mut png_data = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut png_data);
    encoder
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            image::ExtendedColorType::L8,
        )
        .map_err(|e| e.to_string())?;

    // 转换为 base64 data URL
    let base64_data = base64::engine::general_purpose::STANDARD.encode(&png_data);
    Ok(format!("data:image/png;base64,{}", base64_data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_six_digit_numeric_pairing_code() {
        let manager = DeviceManager::new();
        for _ in 0..32 {
            let code = manager.generate_pairing_code(false);
            assert_eq!(code.len(), 6);
            assert!(code.chars().all(|c| c.is_ascii_digit()));
        }
    }
}
