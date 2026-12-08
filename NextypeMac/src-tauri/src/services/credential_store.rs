const SERVICE: &str = "com.nextype.desktop.relay.v2";
const AUTH_TOKEN_ACCOUNT: &str = "device-auth-token";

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
        match entry(account)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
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
            .map_err(|error| error.to_string())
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
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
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
