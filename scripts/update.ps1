<#
.SYNOPSIS
    Safe 1-command auto-updater for ioe-qa-pilot (PowerShell 5.1+, UTF-8 no-BOM).
    Supports auto-detected worker (Sealed Core), git, and zip update channels.
    Never modifies %LOCALAPPDATA%\ioe-qa-pilot user runtime, token, or DPAPI keys.
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$Force,
    [ValidateSet('auto', 'git', 'zip', 'worker')]
    [string]$Channel = 'auto',
    [string]$RepoOwner = 'ttpt1402mfs',
    [string]$RepoName = 'ioe-qa-pilot',
    [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'ioe-qa-pilot')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$InstallDir = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$PluginDest = Join-Path (Join-Path (Join-Path (Join-Path $env:USERPROFILE '.gemini') 'config') 'plugins') 'ioe-qa-pilot'
$ManagedPaths = @('plugin.json', 'mcp_config.json', 'hooks.json', 'README.md', 'AGENT_SETUP.md', 'REMOTE_AGENT_GUIDE.md', 'assets', 'agents', 'rules', 'skills', 'scripts')

function Ensure-Directory([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { New-Item -ItemType Directory -Path $Path -Force | Out-Null }
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
    $parent = Split-Path -Path $Path -Parent
    if ($parent) { Ensure-Directory -Path $parent }
    [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding $false))
}

function Read-JsonSafe([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    try {
        $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
        if (-not $raw.Trim()) { return $null }
        return ($raw | ConvertFrom-Json)
    } catch { return $null }
}

function Get-StringSha256([string]$Value) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Value)
        return ([System.BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant())
    } finally { $sha.Dispose() }
}

function Get-PreserveSnapshot([string]$Dir) {
    $cfg = Read-JsonSafe (Join-Path $Dir 'runtime.json')
    $browser = ''
    $tokenHash = ''
    if ($cfg) {
        if ($cfg.PSObject.Properties['browser'] -and $cfg.browser) { $browser = [string]$cfg.browser }
        if ($cfg.PSObject.Properties['extensionToken'] -and [string]$cfg.extensionToken) {
            $trimmed = ([string]$cfg.extensionToken).Trim()
            if ($trimmed) { $tokenHash = Get-StringSha256 $trimmed }
        }
    }
    return @{
        HasRuntime   = ($null -ne $cfg)
        Browser      = $browser
        TokenHash    = $tokenHash
        HasDeviceKey = (Test-Path -LiteralPath (Join-Path $Dir 'device.key.dpapi'))
        WorkerUrl    = if ($cfg -and $cfg.PSObject.Properties['workerUrl'] -and $cfg.workerUrl) { ([string]$cfg.workerUrl).Trim() } else { '' }
    }
}

function Test-ShouldMirrorPluginFile([string]$RelativePath) {
    $norm = $RelativePath.Replace('/', '\').TrimStart('\')
    $segments = $norm.Split('\')
    $excludedDirs = @('.git', 'node_modules', 'tests', 'cloud-worker', 'templates', 'pw-runtime', 'tmp', 'tmp_audio', 'tmp_artifacts', 'screenshots', '.vscode')
    for ($i = 0; $i -lt ($segments.Length - 1); $i++) {
        if ($excludedDirs -contains $segments[$i].ToLowerInvariant()) { return $false }
    }
    if ($norm -ieq 'assets\selftest-hello.wav') { return $true }
    $lowerName = $segments[$segments.Length - 1].ToLowerInvariant()
    if (($lowerName -in @('runtime.json', 'state.json', '.env', '.gitignore', '.ds_store', 'thumbs.db', '.install-meta.json')) -or $lowerName.StartsWith('.env.')) {
        return $false
    }
    $blockedExts = @('.exe', '.dll', '.bin', '.zip', '.jsonl', '.log', '.mp3', '.wav', '.ogg')
    if (($blockedExts -contains [System.IO.Path]::GetExtension($lowerName)) -or $lowerName.EndsWith('.tar.gz')) { return $false }
    return $true
}

function Remove-StaleEntries([string]$RootClean, $ExpectedSet) {
    $removed = 0
    foreach ($existing in (Get-ChildItem -LiteralPath $RootClean -Recurse -File -Force -ErrorAction SilentlyContinue)) {
        $rel = $existing.FullName.Substring($RootClean.Length).TrimStart('\')
        if (-not $ExpectedSet.Contains($rel)) {
            Remove-Item -LiteralPath $existing.FullName -Force -ErrorAction SilentlyContinue
            if (-not (Test-Path -LiteralPath $existing.FullName)) { $removed++ }
        }
    }
    $dirs = @(Get-ChildItem -LiteralPath $RootClean -Recurse -Directory -Force -ErrorAction SilentlyContinue | Sort-Object { $_.FullName.Length } -Descending)
    foreach ($dir in $dirs) {
        if (@(Get-ChildItem -LiteralPath $dir.FullName -Force -ErrorAction SilentlyContinue).Count -eq 0) {
            Remove-Item -LiteralPath $dir.FullName -Force -ErrorAction SilentlyContinue
        }
    }
    return $removed
}

function Sync-PluginDirectory([string]$SourceRoot, [string]$TargetRoot) {
    $srcClean = $SourceRoot.TrimEnd('\')
    $dstClean = $TargetRoot.TrimEnd('\')
    if ([string]::Equals($srcClean, $dstClean, [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Host "  [SKIP] Already running inside installed plugin directory: $TargetRoot" -ForegroundColor DarkGray
        return
    }
    Ensure-Directory -Path $dstClean
    $expected = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $copiedCount = 0
    foreach ($file in (Get-ChildItem -LiteralPath $srcClean -Recurse -File -Force)) {
        $rel = $file.FullName.Substring($srcClean.Length).TrimStart('\')
        if (-not (Test-ShouldMirrorPluginFile -RelativePath $rel)) { continue }
        [void]$expected.Add($rel)
        $destFile = Join-Path $dstClean $rel
        Ensure-Directory -Path (Split-Path -Path $destFile -Parent)
        Copy-Item -LiteralPath $file.FullName -Destination $destFile -Force
        $copiedCount++
    }
    $removedCount = Remove-StaleEntries -RootClean $dstClean -ExpectedSet $expected
    Write-Host "  [OK  ] Synced $copiedCount managed plugin files in-place (removed $removedCount stale) to: $TargetRoot" -ForegroundColor Green
}

function Invoke-PostUpdateValidation([string]$RootDir, [string]$UserDataDir, [hashtable]$Snap) {
    $validator = Join-Path (Join-Path $RootDir 'scripts') 'validate-plugin.mjs'
    if (-not (Test-Path -LiteralPath $validator)) { throw "Validator missing: $validator" }
    $vArgs = @($validator)
    if ($Snap.HasRuntime) {
        $vArgs += @('--preserve-check', $UserDataDir)
        if ($Snap.Browser) { $vArgs += @('--expect-browser', $Snap.Browser) }
        if ($Snap.TokenHash) { $vArgs += @('--expect-token-hash', $Snap.TokenHash) }
        if ($Snap.HasDeviceKey) { $vArgs += '--expect-device-key' }
    }
    & node @vArgs
    if ($LASTEXITCODE -ne 0) { throw "Post-update validation failed (exit $LASTEXITCODE)." }
}

function Resolve-UpdateChannel([string]$Requested, [string]$RootDir, [hashtable]$Snap) {
    if ($Requested -ne 'auto') { return $Requested }
    if ($Snap.HasDeviceKey -and $Snap.WorkerUrl) { return 'worker' }
    if ((Test-Path -LiteralPath (Join-Path $RootDir '.git')) -and (Get-Command git -ErrorAction SilentlyContinue)) { return 'git' }
    return 'zip'
}

function Invoke-WorkerChannel([string]$RootDir, [string]$UserDataDir, [hashtable]$Snap) {
    $bootstrap = Join-Path (Join-Path $RootDir 'scripts') 'bootstrap.mjs'
    if (-not (Test-Path -LiteralPath $bootstrap)) { throw "Worker bootstrap script missing: $bootstrap" }
    $modeArg = if ($CheckOnly) { '--check-only' } else { '--update' }
    Write-Host "[update:worker] Running node scripts/bootstrap.mjs $modeArg ..." -ForegroundColor Cyan
    & node $bootstrap $modeArg
    $code = $LASTEXITCODE
    if ($CheckOnly) { exit $code }
    if ($code -ne 0) { throw "bootstrap.mjs --update failed (exit $code)." }
    Invoke-PostUpdateValidation -RootDir $RootDir -UserDataDir $UserDataDir -Snap $Snap
    Write-Host '[update:worker] Sealed Core update verified and complete.' -ForegroundColor Green
    exit 0
}

function Invoke-GitChannel([string]$RootDir, [string]$UserDataDir, [hashtable]$Snap) {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'git command is not available on PATH.' }
    if (-not (Test-Path -LiteralPath (Join-Path $RootDir '.git'))) { throw "Not a git repository: $RootDir" }
    Write-Host '[update:git] Fetching origin main...' -ForegroundColor Cyan
    $fetchOk = $false
    for ($attempt = 1; $attempt -le 2; $attempt++) {
        & git -C $RootDir fetch origin main --quiet
        if ($LASTEXITCODE -eq 0) { $fetchOk = $true; break }
        if ($attempt -lt 2) { Start-Sleep -Milliseconds 1200 }
    }
    if (-not $fetchOk) { throw "git fetch origin main failed (exit $LASTEXITCODE)." }

    $localSha = (& git -C $RootDir rev-parse HEAD 2>&1 | Out-String).Trim()
    $remoteSha = (& git -C $RootDir rev-parse origin/main 2>&1 | Out-String).Trim()
    $behindStr = (& git -C $RootDir rev-list --count 'HEAD..origin/main' 2>&1 | Out-String).Trim()
    $behind = 0
    [void][int]::TryParse($behindStr, [ref]$behind)

    if ($behind -gt 0) {
        Write-Host "[update:git] Update available: $behind commit(s) behind origin/main ($($localSha.Substring(0, 7)) -> $($remoteSha.Substring(0, 7)))." -ForegroundColor Yellow
        if ($CheckOnly) { exit 10 }
        & git -C $RootDir pull --ff-only origin main
        if ($LASTEXITCODE -ne 0) { throw "git pull --ff-only origin main failed (exit $LASTEXITCODE)." }
        Sync-PluginDirectory -SourceRoot $RootDir -TargetRoot $PluginDest
        Invoke-PostUpdateValidation -RootDir $RootDir -UserDataDir $UserDataDir -Snap $Snap
        Write-Host '[update:git] Plugin updated and validated.' -ForegroundColor Green
        exit 0
    }

    Write-Host "[update:git] Up to date (HEAD=$($localSha.Substring(0, 7)))." -ForegroundColor Green
    if ($CheckOnly) { exit 0 }
    if ($Force) {
        Sync-PluginDirectory -SourceRoot $RootDir -TargetRoot $PluginDest
        Invoke-PostUpdateValidation -RootDir $RootDir -UserDataDir $UserDataDir -Snap $Snap
    }
    exit 0
}

function Get-GitHubZipMetadata([string]$Owner, [string]$Name) {
    $headers = @{ 'User-Agent' = 'ioe-qa-pilot-updater'; 'Accept' = 'application/vnd.github+json' }
    $releaseUrl = "https://api.github.com/repos/$Owner/$Name/releases/latest"
    try {
        $rel = Invoke-RestMethod -Uri $releaseUrl -Headers $headers -TimeoutSec 15 -ErrorAction Stop
        if ($rel -and $rel.tag_name -and $rel.zipball_url) {
            $sha = ''
            if ($rel.PSObject.Properties['body'] -and $rel.body -and ($rel.body -match '(?i)sha256[:=\s]+([0-9a-f]{64})')) {
                $sha = $Matches[1].ToLowerInvariant()
            }
            return @{ Ref = [string]$rel.tag_name; ZipUrl = [string]$rel.zipball_url; ExpectedSha256 = $sha; Source = 'release' }
        }
    } catch {}

    $commitUrl = "https://api.github.com/repos/$Owner/$Name/commits/main"
    $commit = Invoke-RestMethod -Uri $commitUrl -Headers $headers -TimeoutSec 15 -ErrorAction Stop
    if (-not $commit -or -not $commit.sha) { throw "Failed to query latest commit from $commitUrl" }
    return @{
        Ref            = [string]$commit.sha
        ZipUrl         = "https://api.github.com/repos/$Owner/$Name/zipball/$([string]$commit.sha)"
        ExpectedSha256 = ''
        Source         = 'commit'
    }
}

function Copy-ManagedItemInPlace([string]$SrcPath, [string]$DstPath) {
    if (-not (Test-Path -LiteralPath $SrcPath)) { return }
    if (-not (Test-Path -LiteralPath $SrcPath -PathType Container)) {
        Ensure-Directory -Path (Split-Path -Path $DstPath -Parent)
        Copy-Item -LiteralPath $SrcPath -Destination $DstPath -Force
        return
    }
    $srcClean = $SrcPath.TrimEnd('\')
    $dstClean = $DstPath.TrimEnd('\')
    Ensure-Directory -Path $dstClean
    $expected = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($f in (Get-ChildItem -LiteralPath $srcClean -Recurse -File -Force)) {
        $rel = $f.FullName.Substring($srcClean.Length).TrimStart('\')
        [void]$expected.Add($rel)
        $targetFile = Join-Path $dstClean $rel
        Ensure-Directory -Path (Split-Path -Path $targetFile -Parent)
        Copy-Item -LiteralPath $f.FullName -Destination $targetFile -Force
    }
    [void](Remove-StaleEntries -RootClean $dstClean -ExpectedSet $expected)
}

function Restore-ManagedBackup([string]$BackupDir, [string]$RootDir) {
    foreach ($item in $ManagedPaths) {
        Copy-ManagedItemInPlace -SrcPath (Join-Path $BackupDir $item) -DstPath (Join-Path $RootDir $item)
    }
}

function Invoke-ZipChannel([string]$RootDir, [string]$UserDataDir, [hashtable]$Snap) {
    Write-Host "[update:zip] Checking latest version on github.com/$RepoOwner/$RepoName ..." -ForegroundColor Cyan
    $metaPath = Join-Path $RootDir '.install-meta.json'
    $localMeta = Read-JsonSafe $metaPath
    $localRef = if ($localMeta -and $localMeta.PSObject.Properties['ref'] -and $localMeta.ref) { [string]$localMeta.ref } else { '' }

    $remote = Get-GitHubZipMetadata -Owner $RepoOwner -Name $RepoName
    if ((-not $Force) -and $localRef -and ($localRef -eq $remote.Ref)) {
        Write-Host "[update:zip] Up to date (ref=$localRef)." -ForegroundColor Green
        exit 0
    }
    Write-Host "[update:zip] New version available ($($remote.Source)=$($remote.Ref); local='$localRef')." -ForegroundColor Yellow
    if ($CheckOnly) { exit 10 }

    $stageRoot = Join-Path $env:TEMP ('ioe-update-' + [guid]::NewGuid().ToString('N'))
    $zipFile = Join-Path $stageRoot 'bundle.zip'
    $extractDir = Join-Path $stageRoot 'extract'
    $backupDir = Join-Path $stageRoot 'backup'
    Ensure-Directory -Path $stageRoot
    Ensure-Directory -Path $backupDir
    $backedUp = $false

    try {
        $headers = @{ 'User-Agent' = 'ioe-qa-pilot-updater' }
        Invoke-WebRequest -Uri $remote.ZipUrl -Headers $headers -OutFile $zipFile -UseBasicParsing -TimeoutSec 60
        $actualSha = (Get-FileHash -LiteralPath $zipFile -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($remote.ExpectedSha256 -and ($actualSha -ne $remote.ExpectedSha256)) {
            throw "SHA-256 verification failed: expected $($remote.ExpectedSha256), got $actualSha"
        }

        Expand-Archive -LiteralPath $zipFile -DestinationPath $extractDir -Force
        $topDirs = @(Get-ChildItem -LiteralPath $extractDir -Directory)
        $extractedRoot = if ($topDirs.Count -eq 1) { $topDirs[0].FullName } else { $extractDir }
        if (-not (Test-Path -LiteralPath (Join-Path $extractedRoot 'plugin.json'))) {
            throw 'Downloaded archive does not contain plugin.json at root.'
        }

        foreach ($item in $ManagedPaths) {
            $curPath = Join-Path $RootDir $item
            if (Test-Path -LiteralPath $curPath) { Copy-Item -LiteralPath $curPath -Destination (Join-Path $backupDir $item) -Recurse -Force }
        }
        $backedUp = $true

        foreach ($item in $ManagedPaths) {
            Copy-ManagedItemInPlace -SrcPath (Join-Path $extractedRoot $item) -DstPath (Join-Path $RootDir $item)
        }

        $nowIso = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        $newMeta = [ordered]@{
            channel   = 'zip'
            repoOwner = $RepoOwner
            repoName  = $RepoName
            source    = $remote.Source
            ref       = $remote.Ref
            zipSha256 = $actualSha
            updatedAt = $nowIso
        }
        Write-Utf8NoBom -Path $metaPath -Content (($newMeta | ConvertTo-Json -Depth 4) + "`n")
        Sync-PluginDirectory -SourceRoot $RootDir -TargetRoot $PluginDest
        Invoke-PostUpdateValidation -RootDir $RootDir -UserDataDir $UserDataDir -Snap $Snap
        Write-Host "[update:zip] Updated cleanly to $($remote.Ref) (SHA256=$($actualSha.Substring(0, 12))...)." -ForegroundColor Green
    } catch {
        if ($backedUp) {
            Write-Warning "Update failed ($($_.Exception.Message)); rolling back managed files..."
            Restore-ManagedBackup -BackupDir $backupDir -RootDir $RootDir
        }
        throw
    } finally {
        if (Test-Path -LiteralPath $stageRoot) { Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
    exit 0
}

# Safety check: refuse destructive update while exam_active is true (read-only CheckOnly is allowed)
if (-not $CheckOnly -and -not $Force) {
    $examState = Read-JsonSafe (Join-Path $DataDir 'state.json')
    if ($examState -and $examState.PSObject.Properties['exam_active'] -and ($examState.exam_active -eq $true)) {
        Write-Host '[update] Refusing to update while exam_active is true. Finish the active exam part first.' -ForegroundColor Red
        exit 2
    }
}

$preserveSnap = Get-PreserveSnapshot -Dir $DataDir
$resolvedChannel = Resolve-UpdateChannel -Requested $Channel -RootDir $InstallDir -Snap $preserveSnap

switch ($resolvedChannel) {
    'worker' { Invoke-WorkerChannel -RootDir $InstallDir -UserDataDir $DataDir -Snap $preserveSnap }
    'git'    { Invoke-GitChannel -RootDir $InstallDir -UserDataDir $DataDir -Snap $preserveSnap }
    'zip'    { Invoke-ZipChannel -RootDir $InstallDir -UserDataDir $DataDir -Snap $preserveSnap }
}
