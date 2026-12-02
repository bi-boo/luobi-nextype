# Windows 发布签名与产物证明

Windows 安装包必须在 Windows 发布机上构建。发布机仅通过证书指纹调用系统证书库中的 RSA 私钥，私钥和证书口令不写入仓库、临时配置或日志。

## 一次性固定验证公钥

首次使用正式签名证书时，构建流程会在安装包旁生成 `*.signer.cer`。通过独立渠道核对证书指纹后，在 macOS/Linux 发布机上仅执行一次：

```bash
openssl x509 -inform DER \
  -in 'Nextype_2.0.0_x64-setup.exe.signer.cer' \
  -pubkey -noout > windows-attestation-public.pem

openssl pkey -pubin \
  -in windows-attestation-public.pem \
  -outform DER \
  | openssl dgst -sha256
```

将 `windows-attestation-public.pem` 和输出的 64 位 SHA-256 保存到受审查的固定配置。每次构建生成的 `.cer` 只用于首次固定或证书轮换，发布检查不能自动信任产物附带的新公钥。

## 在 Windows 上构建

需要预先把正式代码签名证书安装到 `CurrentUser/My` 或 `LocalMachine/My`，并确保当前账号能调用私钥。

```powershell
PowerShell -NoProfile -ExecutionPolicy Bypass `
  -File .\scripts\build-windows-release.ps1 `
  -Version 2.0.0 `
  -ExpectedSignerThumbprint $env:NEXTYPE_WINDOWS_CERT_THUMBPRINT `
  -TimestampUrl 'https://your-rfc3161-timestamp-service' `
  -SourceCommit (git rev-parse HEAD)
```

脚本会：

- 要求工作区默认为干净状态，并在构建前后核对 `HEAD`。
- 用仅当前 Windows 账号可读的临时 `--config` 注入证书指纹、`SHA-256`、RFC 3161 时间戳地址和 `tsp=true`，结束后删除该配置。
- 构建并检查唯一的 NSIS `.exe`，要求 `ProductName=落笔 Nextype`、版本正确、`Authenticode Status=Valid`、签名指纹正确，且 `TimeStamperCertificate` 存在。
- 使用同一张 Authenticode 证书的 RSA 私钥，对原始 UTF-8 无 BOM 证明 JSON 生成 `SHA-256 + PKCS#1 v1.5` detached 签名。

安装包旁会生成：

- `*.attestation.json`：平台、版本、产品名、文件名、安装包 SHA-256、签名指纹、源提交和时间戳证书信息。
- `*.attestation.json.sig`：证明 JSON 的二进制 detached RSA 签名。
- `*.signer.cer`：签名者公开证书，不含私钥。

## 在 macOS/Linux 上验证

```bash
node scripts/release-artifacts.js verify-windows \
  '2.0.0' \
  '/path/Nextype_2.0.0_x64-setup.exe' \
  '/path/Nextype_2.0.0_x64-setup.exe.attestation.json' \
  '/path/Nextype_2.0.0_x64-setup.exe.attestation.json.sig' \
  '/protected/windows-attestation-public.pem' \
  "$NEXTYPE_WINDOWS_ATTESTATION_PUBLIC_KEY_SHA256" \
  "$NEXTYPE_WINDOWS_CERT_THUMBPRINT" \
  "$(git rev-parse HEAD)"
```

验证器先对公钥的标准 DER `SubjectPublicKeyInfo` 计算 SHA-256，再调用 OpenSSL 验证 detached 签名。签名通过后才解析 JSON，并将其中的文件哈希、版本、产品名、证书指纹和源提交与发布现场的期望值逐项对比。

## 证书轮换

证书轮换必须在正式构建前单独完成审查：核对新证书指纹，更新固定的 public PEM 和公钥 SHA-256，然后再运行发布构建。不能在同一次发布中从待验证产物自动接受新公钥。
