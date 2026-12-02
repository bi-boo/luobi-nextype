param(
    [Parameter(Mandatory = $true)]
    [string]$Version,
    [Parameter(Mandatory = $true)]
    [string]$ExpectedSignerThumbprint,
    [Parameter(Mandatory = $true)]
    [string]$TimestampUrl,
    [string]$SourceCommit = ''
)

$ErrorActionPreference = 'Stop'

function Normalize-Thumbprint([string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value)) {
        return ''
    }
    return ($Value -replace '[^0-9A-Fa-f]', '').ToUpperInvariant()
}

function Invoke-Native([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Command failed with exit code $LASTEXITCODE"
    }
}

if ($env:OS -ne 'Windows_NT') {
    throw 'Windows release builds must run on Windows'
}
if ($PSVersionTable.PSVersion.Major -lt 5) {
    throw 'PowerShell 5.1 or newer is required'
}
if ($Version -notmatch '^\d+\.\d+\.\d+$') {
    throw 'Version must be a strict semantic version'
}

$thumbprint = Normalize-Thumbprint $ExpectedSignerThumbprint
if ($thumbprint -notmatch '^[0-9A-F]{40}$') {
    throw 'ExpectedSignerThumbprint must be a 40-character SHA-1 certificate thumbprint'
}

$timestampUri = $null
if (-not [System.Uri]::TryCreate($TimestampUrl, [System.UriKind]::Absolute, [ref]$timestampUri) -or $timestampUri.Scheme -ne 'https') {
    throw 'TimestampUrl must be an absolute HTTPS RFC 3161 timestamp service URL'
}

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$windowsRoot = Join-Path $repoRoot 'NextypeWindows'
$verifyScript = Join-Path $PSScriptRoot 'verify-windows-release.ps1'

$head = (& git -C $repoRoot rev-parse HEAD).Trim().ToLowerInvariant()
if ($LASTEXITCODE -ne 0 -or $head -notmatch '^(?:[0-9a-f]{40}|[0-9a-f]{64})$') {
    throw 'Unable to resolve the source Git commit'
}
if ([string]::IsNullOrWhiteSpace($SourceCommit)) {
    $SourceCommit = $head
} else {
    $SourceCommit = $SourceCommit.Trim().ToLowerInvariant()
    if ($SourceCommit -ne $head) {
        throw "SourceCommit does not match HEAD: $SourceCommit != $head"
    }
}

$status = (& git -C $repoRoot status --porcelain --untracked-files=normal) -join "`n"
if ($LASTEXITCODE -ne 0) {
    throw 'Unable to inspect the Git worktree'
}
if (-not [string]::IsNullOrWhiteSpace($status)) {
    throw 'The Git worktree must be clean for a Windows release build'
}

$privateCertificates = @()
foreach ($store in @('Cert:\CurrentUser\My', 'Cert:\LocalMachine\My')) {
    if (Test-Path $store) {
        $privateCertificates += @(Get-ChildItem -Path $store | Where-Object {
            (Normalize-Thumbprint $_.Thumbprint) -eq $thumbprint -and $_.HasPrivateKey
        })
    }
}
if ($privateCertificates.Count -eq 0) {
    throw 'The expected Authenticode certificate and private key are not available'
}

$temporaryConfig = Join-Path ([System.IO.Path]::GetTempPath()) ("nextype-windows-release-{0}.json" -f [System.Guid]::NewGuid().ToString('N'))
$config = [ordered]@{
    bundle = [ordered]@{
        windows = [ordered]@{
            certificateThumbprint = $thumbprint
            digestAlgorithm = 'sha256'
            timestampUrl = $TimestampUrl
            tsp = $true
        }
    }
}
$utf8WithoutBom = New-Object System.Text.UTF8Encoding($false)

try {
    [System.IO.File]::WriteAllText($temporaryConfig, ($config | ConvertTo-Json -Depth 4 -Compress), $utf8WithoutBom)

    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $acl.SetOwner($identity.User)
    $acl.SetAccessRuleProtection($true, $false)
    $accessRule = [System.Security.AccessControl.FileSystemAccessRule]::new(
        $identity.User,
        [System.Security.AccessControl.FileSystemRights]::FullControl,
        [System.Security.AccessControl.AccessControlType]::Allow
    )
    $acl.AddAccessRule($accessRule)
    Set-Acl -LiteralPath $temporaryConfig -AclObject $acl

    Push-Location $windowsRoot
    try {
        Invoke-Native 'npm.cmd' @('ci')
        $buildStartedUtc = [System.DateTime]::UtcNow.AddSeconds(-2)
        Invoke-Native 'npm.cmd' @('run', 'tauri', '--', 'build', '--config', $temporaryConfig, '--bundles', 'nsis', '--ci')
    } finally {
        Pop-Location
    }

    $headAfterBuild = (& git -C $repoRoot rev-parse HEAD).Trim().ToLowerInvariant()
    if ($LASTEXITCODE -ne 0 -or $headAfterBuild -ne $SourceCommit) {
        throw 'The source commit changed during the Windows release build'
    }
    $statusAfterBuild = (& git -C $repoRoot status --porcelain --untracked-files=normal) -join "`n"
    if ($LASTEXITCODE -ne 0) {
        throw 'Unable to inspect the Git worktree after the Windows release build'
    }
    if (-not [string]::IsNullOrWhiteSpace($statusAfterBuild)) {
        throw 'The Git worktree changed during the Windows release build'
    }

    $bundleDirectory = Join-Path $windowsRoot 'src-tauri\target\release\bundle\nsis'
    $installers = @(Get-ChildItem -LiteralPath $bundleDirectory -Filter '*.exe' -File | Where-Object {
        $_.LastWriteTimeUtc -ge $buildStartedUtc
    })
    if ($installers.Count -ne 1) {
        throw "Expected exactly one newly built NSIS installer, found $($installers.Count)"
    }

    & $verifyScript `
        -Artifact $installers[0].FullName `
        -Version $Version `
        -ExpectedSignerThumbprint $thumbprint `
        -ExpectedSourceCommit $SourceCommit

    Write-Host "Windows release build complete: $($installers[0].FullName)"
    Write-Host "Source commit: $SourceCommit"
} finally {
    if (Test-Path -LiteralPath $temporaryConfig) {
        Remove-Item -LiteralPath $temporaryConfig -Force
    }
}
