use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

const SERVICE: &str = "com.nextype.desktop.relay.v2";
const AUTH_TOKEN_ACCOUNT: &str = "device-auth-token";

/// 进程内的凭据缓存：每个凭据项在一次运行中最多访问系统凭据库一次。
///
/// 设备令牌在每次重连时都要用，配对密钥在每条消息上都要用。不缓存的话，
/// macOS 用户在钥匙串弹窗里点「允许」（而不是「始终允许」）后，下一次读取还会再弹。
/// 读取失败不缓存，下次调用会重试；「不存在」会缓存，写入和删除同步更新缓存。
struct SecretCache {
    entries: Mutex<HashMap<String, Option<String>>>,
}

impl SecretCache {
    fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// 读取期间持有锁：并发读取排队进行，系统授权弹窗不会同时弹出多个。
    fn get_or_load(
        &self,
        account: &str,
        load: impl FnOnce() -> Result<Option<String>, String>,
    ) -> Result<Option<String>, String> {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cached) = entries.get(account) {
            return Ok(cached.clone());
        }
        let loaded = load()?;
        entries.insert(account.to_string(), loaded.clone());
        Ok(loaded)
    }

    fn store(&self, account: &str, value: Option<String>) {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(account.to_string(), value);
    }
}

static CACHE: LazyLock<SecretCache> = LazyLock::new(SecretCache::new);

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, account).map_err(|error| error.to_string())
}

pub fn get_secret(account: &str) -> Result<Option<String>, String> {
    if let Some(dir) = crate::utils::e2e::dir() {
        return crate::utils::e2e::read_secret(&dir, account);
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        CACHE.get_or_load(account, || match entry(account)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        })
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = account;
        Err("当前系统没有可用的安全凭据存储".to_string())
    }
}

pub fn set_secret(account: &str, secret: &str) -> Result<(), String> {
    if secret.is_empty() {
        return Err("拒绝保存空凭据".to_string());
    }
    if let Some(dir) = crate::utils::e2e::dir() {
        return crate::utils::e2e::write_secret(&dir, account, secret);
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        entry(account)?
            .set_password(secret)
            .map_err(|error| error.to_string())?;
        CACHE.store(account, Some(secret.to_string()));
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = account;
        Err("当前系统没有可用的安全凭据存储".to_string())
    }
}

pub fn delete_secret(account: &str) -> Result<(), String> {
    if let Some(dir) = crate::utils::e2e::dir() {
        return crate::utils::e2e::delete_secret(&dir, account);
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        match entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {
                CACHE.store(account, None);
                Ok(())
            }
            Err(error) => Err(error.to_string()),
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = account;
        Err("当前系统没有可用的安全凭据存储".to_string())
    }
}

pub fn get_auth_token() -> Result<Option<String>, String> {
    get_secret(AUTH_TOKEN_ACCOUNT)
}

pub fn set_auth_token(token: &str) -> Result<(), String> {
    set_secret(AUTH_TOKEN_ACCOUNT, token)
}

fn peer_account(device_id: &str) -> String {
    format!("peer-key:{device_id}")
}

fn pending_peer_account(pairing_session_id: &str) -> String {
    format!("pending-peer-key:{pairing_session_id}")
}

fn legacy_peer_account(device_id: &str) -> String {
    format!("legacy-v1-peer-key:{device_id}")
}

pub fn get_peer_key(device_id: &str) -> Result<Option<String>, String> {
    get_secret(&peer_account(device_id))
}

pub fn set_peer_key(device_id: &str, key: &str) -> Result<(), String> {
    set_secret(&peer_account(device_id), key)
}

pub fn delete_peer_key(device_id: &str) -> Result<(), String> {
    delete_secret(&peer_account(device_id))
}

pub fn get_pending_peer_key(pairing_session_id: &str) -> Result<Option<String>, String> {
    get_secret(&pending_peer_account(pairing_session_id))
}

pub fn set_pending_peer_key(pairing_session_id: &str, key: &str) -> Result<(), String> {
    set_secret(&pending_peer_account(pairing_session_id), key)
}

pub fn delete_pending_peer_key(pairing_session_id: &str) -> Result<(), String> {
    delete_secret(&pending_peer_account(pairing_session_id))
}

/// 为 1.x 手工回滚保留旧配对密钥；已有备份绝不覆盖。
pub fn backup_legacy_peer_key(device_id: &str, key: &str) -> Result<(), String> {
    let account = legacy_peer_account(device_id);
    if get_secret(&account)?.is_none() {
        set_secret(&account, key)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::SecretCache;
    use std::cell::Cell;

    #[test]
    fn each_account_hits_the_system_store_at_most_once() {
        let cache = SecretCache::new();
        let loads = Cell::new(0);
        let load = || {
            loads.set(loads.get() + 1);
            Ok(Some("secret".to_string()))
        };
        assert_eq!(
            cache.get_or_load("token", load).unwrap().as_deref(),
            Some("secret")
        );
        assert_eq!(
            cache.get_or_load("token", load).unwrap().as_deref(),
            Some("secret")
        );
        assert_eq!(loads.get(), 1);

        // 「不存在」也缓存；另一个凭据项各自读取一次
        assert_eq!(cache.get_or_load("missing", || Ok(None)).unwrap(), None);
        assert_eq!(
            cache
                .get_or_load("missing", || panic!("不应再次访问系统凭据库"))
                .unwrap(),
            None
        );
    }

    #[test]
    fn failed_reads_are_retried_and_writes_update_the_cache() {
        let cache = SecretCache::new();
        assert!(cache
            .get_or_load("token", || Err("用户拒绝".to_string()))
            .is_err());
        assert_eq!(
            cache
                .get_or_load("token", || Ok(Some("after-retry".to_string())))
                .unwrap()
                .as_deref(),
            Some("after-retry")
        );

        cache.store("token", Some("rotated".to_string()));
        assert_eq!(
            cache
                .get_or_load("token", || panic!("写入后应直接命中缓存"))
                .unwrap()
                .as_deref(),
            Some("rotated")
        );
        cache.store("token", None);
        assert_eq!(
            cache
                .get_or_load("token", || panic!("删除后应直接命中缓存"))
                .unwrap(),
            None
        );
    }
}
