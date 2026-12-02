param(
    [Parameter(Mandatory = $true)]
    [string]$Artifact,
    [Parameter(Mandatory = $true)]
    [string]$Version,
    [Parameter(Mandatory = $true)]
    [string]$ExpectedSignerThumbprint,
    [Parameter(Mandatory = $true)]
    [string]$ExpectedSourceCommit,
    [string]$ExpectedProductName = '',
    [string]$AttestationOutput = '',
    [string]$SignatureOutput = '',
    [string]$SignerCertificateOutput = ''
)

$ErrorActionPreference = 'Stop'

function Normalize-Thumbprint([string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value)) {
        return ''
    }
    return ($Value -replace '[^0-9A-Fa-f]', '').ToUpperInvariant()
}

function Resolve-PrivateSigningCertificate([string]$Thumbprint) {
    $matches = @()
    foreach ($store in @('Cert:\CurrentUser\My', 'Cert:\LocalMachine\My')) {
        if (-not (Test-Path $store)) {
            continue
        }
        $matches += @(Get-ChildItem -Path $store | Where-Object {
            (Normalize-Thumbprint $_.Thumbprint) -eq $Thumbprint -and $_.HasPrivateKey
        })
    }
    if ($matches.Count -eq 0) {
        throw 'The Authenticode signing certificate private key is not available in CurrentUser/My or LocalMachine/My'
    }
    return $matches[0]
}

function Resolve-OutputPath([string]$ConfiguredPath, [string]$DefaultPath) {
    $selected = if ([string]::IsNullOrWhiteSpace($ConfiguredPath)) { $DefaultPath } else { $ConfiguredPath }
    $fullPath = [System.IO.Path]::GetFullPath($selected)
    $parent = [System.IO.Path]::GetDirectoryName($fullPath)
    if (-not [string]::IsNullOrWhiteSpace($parent)) {
        [System.IO.Directory]::CreateDirectory($parent) | Out-Null
    }
    return $fullPath
}

if ([string]::IsNullOrWhiteSpace($ExpectedProductName)) {
    $ExpectedProductName = ([char]0x843D).ToString() + ([char]0x7B14).ToString() + ' Nextype'
}

$expectedThumbprint = Normalize-Thumbprint $ExpectedSignerThumbprint
if ($expectedThumbprint -notmatch '^[0-9A-F]{40}$') {
    throw 'ExpectedSignerThumbprint must be a 40-character SHA-1 certificate thumbprint'
}

$sourceCommit = $ExpectedSourceCommit.Trim().ToLowerInvariant()
if ($sourceCommit -notmatch '^(?:[0-9a-f]{40}|[0-9a-f]{64})$') {
    throw 'ExpectedSourceCommit must be a full 40- or 64-character Git object ID'
}

$resolved = (Resolve-Path -LiteralPath $Artifact).Path
if ([System.IO.Path]::GetExtension($resolved).ToLowerInvariant() -ne '.exe') {
    throw 'Windows release artifact must be the signed NSIS .exe installer'
}

$versionInfo = (Get-Item -LiteralPath $resolved).VersionInfo
if ($versionInfo.ProductName -ne $ExpectedProductName) {
    throw "Windows artifact ProductName mismatch: $($versionInfo.ProductName)"
}
$escapedVersion = [System.Text.RegularExpressions.Regex]::Escape($Version)
$versionPattern = '^' + $escapedVersion + '(?:\.0)?(?:[ +].*)?$'
if ($versionInfo.ProductVersion -notmatch $versionPattern) {
    throw "Windows artifact version mismatch: $($versionInfo.ProductVersion) != $Version"
}

$authenticode = Get-AuthenticodeSignature -FilePath $resolved
if ($authenticode.Status -ne 'Valid') {
    throw "Windows Authenticode signature is not valid: $($authenticode.Status)"
}
if ($null -eq $authenticode.SignerCertificate) {
    throw 'Windows Authenticode signer certificate is missing'
}
$actualThumbprint = Normalize-Thumbprint $authenticode.SignerCertificate.Thumbprint
if ($actualThumbprint -ne $expectedThumbprint) {
    throw "Windows signer certificate thumbprint mismatch: $actualThumbprint"
}
if ($null -eq $authenticode.TimeStamperCertificate) {
    throw 'Windows Authenticode signature has no trusted timestamp certificate'
}

$timestampThumbprint = Normalize-Thumbprint $authenticode.TimeStamperCertificate.Thumbprint
if ($timestampThumbprint -notmatch '^[0-9A-F]{40}$') {
    throw 'Windows Authenticode timestamp certificate thumbprint is invalid'
}

$privateCertificate = Resolve-PrivateSigningCertificate $actualThumbprint
$rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($privateCertificate)
if ($null -eq $rsa) {
    throw 'The Authenticode signing certificate must expose an RSA private key for detached attestation signing'
}

$attestationPath = Resolve-OutputPath $AttestationOutput "$resolved.attestation.json"
$signaturePath = Resolve-OutputPath $SignatureOutput "$attestationPath.sig"
$certificatePath = Resolve-OutputPath $SignerCertificateOutput "$resolved.signer.cer"

$attestation = [ordered]@{
    platform = 'windows'
    version = $Version
    productName = $ExpectedProductName
    fileName = [System.IO.Path]::GetFileName($resolved)
    sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $resolved).Hash.ToLowerInvariant()
    signatureStatus = 'Valid'
    signer = $authenticode.SignerCertificate.Subject
    signerThumbprint = $actualThumbprint
    sourceCommit = $sourceCommit
    timestamp = [ordered]@{
        type = 'RFC3161'
        certificateSubject = $authenticode.TimeStamperCertificate.Subject
        certificateThumbprint = $timestampThumbprint
        certificateSerialNumber = $authenticode.TimeStamperCertificate.SerialNumber
        notBeforeUtc = $authenticode.TimeStamperCertificate.NotBefore.ToUniversalTime().ToString('o', [System.Globalization.CultureInfo]::InvariantCulture)
        notAfterUtc = $authenticode.TimeStamperCertificate.NotAfter.ToUniversalTime().ToString('o', [System.Globalization.CultureInfo]::InvariantCulture)
    }
}

$json = $attestation | ConvertTo-Json -Depth 4 -Compress
$utf8WithoutBom = New-Object System.Text.UTF8Encoding($false)
$jsonBytes = $utf8WithoutBom.GetBytes($json)
[System.IO.File]::WriteAllBytes($attestationPath, $jsonBytes)

try {
    $detachedSignature = $rsa.SignData(
        $jsonBytes,
        [System.Security.Cryptography.HashAlgorithmName]::SHA256,
        [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
    )
} finally {
    $rsa.Dispose()
}
[System.IO.File]::WriteAllBytes($signaturePath, $detachedSignature)
[System.IO.File]::WriteAllBytes(
    $certificatePath,
    $privateCertificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
)

Write-Host "Windows release artifact verified: $resolved"
Write-Host "Attestation: $attestationPath"
Write-Host "Detached signature: $signaturePath"
Write-Host "Signer certificate: $certificatePath"
