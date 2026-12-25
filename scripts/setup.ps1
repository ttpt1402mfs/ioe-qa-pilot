<#
.SYNOPSIS
    Installs and configures ioe-qa-pilot Antigravity plugin on Windows 10/11 (PowerShell 5.1+).
    Uses Antigravity native audio listening (read_file) — zero local Whisper binaries or models.
#>
[CmdletBinding()]
param(
    [ValidateSet('msedge', 'chrome')]
    [string]$Browser = 'msedge',
    [string]$ExtensionToken = '',
    [switch]$SkipPluginCopy,
    [switch]$ForceDownload,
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

$PlaywrightMcpVersion = '0.0.88'
$PlaywrightExtUrl = 'https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm'
$SelfTestPrompt = 'T' + [char]0x1EF1 + ' ki' + [char]0x1EC3 + 'm tra k' + [char]0x1EBF + 't n' + [char]0x1ED1 + 'i IOE QA'

function Join-SubPath([string]$Base, [string[]]$Parts) {
    $current = $Base
    foreach ($part in $Parts) { $current = Join-Path $current $part }
    return $current
}

function Ensure-Directory([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { New-Item -ItemType Directory -Path $Path -Force | Out-Null }
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
    $parent = Split-Path -Path $Path -Parent
    if ($parent) { Ensure-Directory -Path $parent }
    [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding $false))
}

function Find-BrowserExecutable([string]$BrowserName) {
    $sub = if ($BrowserName -eq 'msedge') { @('Microsoft', 'Edge', 'Application', 'msedge.exe') } else { @('Google', 'Chrome', 'Application', 'chrome.exe') }
    $exeName = $sub[3]
    foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
        if (-not $root) { continue }
        $candidate = Join-SubPath $root $sub
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    foreach ($hive in @('HKLM:', 'HKCU:')) {
        $regKey = "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$exeName"
        try {
            if (Test-Path -LiteralPath $regKey) {
                $val = (Get-ItemProperty -LiteralPath $regKey -ErrorAction SilentlyContinue).'(default)'
                if ($val -and (Test-Path -LiteralPath $val)) { return $val }
            }
        } catch {}
    }
    return $null
}

function Test-ShouldCopyPluginFile([string]$RelativePath) {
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
    $ext = [System.IO.Path]::GetExtension($lowerName)
    if (($blockedExts -contains $ext) -or $lowerName.EndsWith('.tar.gz')) { return $false }
    return $true
}

function Copy-PluginBundle([string]$SourceRoot, [string]$TargetRoot) {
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
        if (-not (Test-ShouldCopyPluginFile -RelativePath $rel)) { continue }
        [void]$expected.Add($rel)
        $destFile = Join-Path $dstClean $rel
        Ensure-Directory -Path (Split-Path -Path $destFile -Parent)
        Copy-Item -LiteralPath $file.FullName -Destination $destFile -Force
        $copiedCount++
    }
    $removedCount = 0
    foreach ($existing in (Get-ChildItem -LiteralPath $dstClean -Recurse -File -Force -ErrorAction SilentlyContinue)) {
        $rel = $existing.FullName.Substring($dstClean.Length).TrimStart('\')
        if (-not $expected.Contains($rel)) {
            Remove-Item -LiteralPath $existing.FullName -Force -ErrorAction SilentlyContinue
            if (-not (Test-Path -LiteralPath $existing.FullName)) { $removedCount++ }
        }
    }
    $dirs = @(Get-ChildItem -LiteralPath $dstClean -Recurse -Directory -Force -ErrorAction SilentlyContinue | Sort-Object { $_.FullName.Length } -Descending)
    foreach ($dir in $dirs) {
        $items = @(Get-ChildItem -LiteralPath $dir.FullName -Force -ErrorAction SilentlyContinue)
        if ($items.Count -eq 0) {
            Remove-Item -LiteralPath $dir.FullName -Force -ErrorAction SilentlyContinue
        }
    }
    Write-Host "  [OK  ] Synced $copiedCount plugin files in-place (removed $removedCount stale) to: $TargetRoot" -ForegroundColor Green
}

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$PluginDest = Join-SubPath $env:USERPROFILE @('.gemini', 'config', 'plugins', 'ioe-qa-pilot')

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ' IOE QA Pilot - Windows Installer (Lightweight, No Whisper)' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host "Repo Root : $RepoRoot`nData Dir  : $DataDir`nBrowser   : $Browser`n"

# Step 1: Verify Node.js >= 20, npm, browsers, and Vietnamese IME warnings
Write-Host '[Step 1/6] Checking prerequisites (Node.js >= 20, npm, browsers, IME)...' -ForegroundColor Yellow
if ((-not (Get-Command node -ErrorAction SilentlyContinue)) -or (-not (Get-Command npm -ErrorAction SilentlyContinue))) {
    Write-Host 'ERROR: Node.js (>= 20) and npm are required.' -ForegroundColor Red
    Write-Host 'Install via winget: winget install OpenJS.NodeJS.LTS' -ForegroundColor White
    exit 1
}
$nodeVer = (& node -v 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or ($nodeVer -notmatch '^v?(\d+)\.')) {
    Write-Host "ERROR: Unable to parse Node.js version: $nodeVer" -ForegroundColor Red
    exit 1
}
if ([int]$Matches[1] -lt 20) {
    Write-Host "ERROR: Node.js $nodeVer is too old (>= 20 required). Upgrade: winget install OpenJS.NodeJS.LTS" -ForegroundColor Red
    exit 1
}
$npmVer = (& npm -v 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: npm check failed: $npmVer" -ForegroundColor Red; exit 1 }
Write-Host "  [OK  ] Node.js $nodeVer | npm $npmVer" -ForegroundColor Green

$edgeExe = Find-BrowserExecutable -BrowserName 'msedge'
$chromeExe = Find-BrowserExecutable -BrowserName 'chrome'
Write-Host ("  [{0}] Microsoft Edge: {1}" -f $(if ($edgeExe) { 'OK  ' } else { 'INFO' }), $(if ($edgeExe) { $edgeExe } else { 'not detected' })) -ForegroundColor $(if ($edgeExe) { 'Green' } else { 'DarkYellow' })
Write-Host ("  [{0}] Google Chrome : {1}" -f $(if ($chromeExe) { 'OK  ' } else { 'INFO' }), $(if ($chromeExe) { $chromeExe } else { 'not detected' })) -ForegroundColor $(if ($chromeExe) { 'Green' } else { 'DarkYellow' })
$selectedBrowserExe = if ($Browser -eq 'msedge') { $edgeExe } else { $chromeExe }
if (-not $selectedBrowserExe) {
    Write-Warning "Selected browser '$Browser' was not found on this PC. Install it or run scripts\switch-browser.ps1 later."
}
$runningImes = @(Get-Process -Name 'UniKeyNT', 'EVKey64' -ErrorAction SilentlyContinue)
if ($runningImes.Count -gt 0) {
    $imeNames = ($runningImes | Select-Object -ExpandProperty ProcessName -Unique) -join ', '
    Write-Warning "Detected Vietnamese IME running ($imeNames). Switch it to English (E) mode before running IOE typing tests."
} else {
    Write-Host '  [OK  ] No active UniKeyNT / EVKey64 conflict detected.' -ForegroundColor Green
}

# Step 2: Detect physical RAM in GB
Write-Host "`n[Step 2/6] Detecting physical RAM..." -ForegroundColor Yellow
$ramGb = 4.0
try {
    $cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop
    if ($cs -and $cs.TotalPhysicalMemory) { $ramGb = [math]::Round(($cs.TotalPhysicalMemory / 1GB), 2) }
} catch {
    try {
        $csAlt = Get-WmiObject -Class Win32_ComputerSystem -ErrorAction Stop
        if ($csAlt -and $csAlt.TotalPhysicalMemory) { $ramGb = [math]::Round(($csAlt.TotalPhysicalMemory / 1GB), 2) }
    } catch {
        Write-Warning 'Could not query TotalPhysicalMemory; defaulting to 4 GB.'
    }
}
Write-Host "  [OK  ] Physical RAM: $ramGb GB (Audio mode: native-audio via Antigravity read_file)" -ForegroundColor Green

# Step 3: Install @playwright/mcp@0.0.88 into $DataDir\pw-runtime
Write-Host "`n[Step 3/6] Installing @playwright/mcp@$PlaywrightMcpVersion into isolated pw-runtime..." -ForegroundColor Yellow
$pwRuntimeDir = Join-Path $DataDir 'pw-runtime'
Ensure-Directory -Path $pwRuntimeDir
$pwPkgJsonPath = Join-Path $pwRuntimeDir 'package.json'
if (-not (Test-Path -LiteralPath $pwPkgJsonPath)) {
    $minimalPkg = [ordered]@{ name = 'ioe-qa-pilot-pw-runtime'; private = $true; description = 'Isolated Playwright MCP runtime' }
    Write-Utf8NoBom -Path $pwPkgJsonPath -Content (($minimalPkg | ConvertTo-Json -Depth 4) + "`n")
}
$pwCliJs = Join-SubPath $pwRuntimeDir @('node_modules', '@playwright', 'mcp', 'cli.js')
$pwInstalledPkgPath = Join-SubPath $pwRuntimeDir @('node_modules', '@playwright', 'mcp', 'package.json')
$needNpmInstall = $true
if ((-not $ForceDownload) -and (Test-Path -LiteralPath $pwCliJs) -and (Test-Path -LiteralPath $pwInstalledPkgPath)) {
    try {
        $installedPkg = [System.IO.File]::ReadAllText($pwInstalledPkgPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF) | ConvertFrom-Json
        if ($installedPkg.version -eq $PlaywrightMcpVersion) {
            $needNpmInstall = $false
            Write-Host "  [SKIP] @playwright/mcp@$PlaywrightMcpVersion already installed." -ForegroundColor DarkGray
        }
    } catch { $needNpmInstall = $true }
}
if ($needNpmInstall) {
    $prevSkip = $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD
    $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
    Push-Location -LiteralPath $pwRuntimeDir
    try {
        & npm install --no-audit --no-fund "@playwright/mcp@$PlaywrightMcpVersion"
        if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
        if ($null -eq $prevSkip) { Remove-Item Env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD -ErrorAction SilentlyContinue }
        else { $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = $prevSkip }
    }
}
if (-not (Test-Path -LiteralPath $pwCliJs)) {
    Write-Host "ERROR: @playwright/mcp cli.js not found at: $pwCliJs" -ForegroundColor Red
    exit 1
}
Write-Host "  [OK  ] Playwright MCP CLI verified: $pwCliJs" -ForegroundColor Green

# Step 4: Write runtime.json and initialize state.json (UTF-8 without BOM)
Write-Host "`n[Step 4/6] Writing runtime.json and initializing state.json (UTF-8 no BOM)..." -ForegroundColor Yellow
Ensure-Directory -Path (Join-Path $DataDir 'tmp_audio')
Ensure-Directory -Path (Join-Path $DataDir 'tmp_artifacts')
$runtimeJsonPath = Join-Path $DataDir 'runtime.json'
$existingToken = ''
$existingProfile = ''
$existingWorkerUrl = ''
if (Test-Path -LiteralPath $runtimeJsonPath) {
    try {
        $prevCfg = [System.IO.File]::ReadAllText($runtimeJsonPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($prevCfg.PSObject.Properties['extensionToken'] -and $prevCfg.extensionToken) { $existingToken = [string]$prevCfg.extensionToken }
        if ($prevCfg.PSObject.Properties['profileDirName'] -and $prevCfg.profileDirName) { $existingProfile = [string]$prevCfg.profileDirName }
        if ($prevCfg.PSObject.Properties['workerUrl'] -and $prevCfg.workerUrl) { $existingWorkerUrl = [string]$prevCfg.workerUrl }
    } catch {}
}
$finalToken = if ($ExtensionToken.Trim()) { $ExtensionToken.Trim() } else { $existingToken }
$nowIso = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
$runtimeConfig = [ordered]@{
    schemaVersion        = 1
    browser              = $Browser
    profileDirName       = $existingProfile
    extensionToken       = $finalToken
    ramGb                = $ramGb
    playwrightMcpVersion = $PlaywrightMcpVersion
    audioMode            = 'native-audio'
    installedAt          = $nowIso
    workerUrl            = $existingWorkerUrl
}
Write-Utf8NoBom -Path $runtimeJsonPath -Content (($runtimeConfig | ConvertTo-Json -Depth 5) + "`n")
Write-Host "  [OK  ] Wrote: $runtimeJsonPath" -ForegroundColor Green

$stateJsonPath = Join-Path $DataDir 'state.json'
if (-not (Test-Path -LiteralPath $stateJsonPath)) {
    $initialState = [ordered]@{ exam_active = $false; round = $null; part = $null; exam_url = ''; updated_at = $nowIso }
    Write-Utf8NoBom -Path $stateJsonPath -Content (($initialState | ConvertTo-Json -Depth 5) + "`n")
    Write-Host "  [OK  ] Initialized: $stateJsonPath" -ForegroundColor Green
} else {
    Write-Host "  [SKIP] Existing state.json preserved: $stateJsonPath" -ForegroundColor DarkGray
}

# Step 5: Copy plugin to user Antigravity plugins directory
Write-Host "`n[Step 5/6] Installing plugin bundle into Antigravity config..." -ForegroundColor Yellow
if ($SkipPluginCopy) {
    Write-Host '  [SKIP] -SkipPluginCopy flag was set.' -ForegroundColor DarkGray
} else {
    Copy-PluginBundle -SourceRoot $RepoRoot -TargetRoot $PluginDest
}

# Step 6: Validate plugin and print bilingual next steps
Write-Host "`n[Step 6/6] Validating plugin configuration..." -ForegroundColor Yellow
$validateScript = Join-SubPath $RepoRoot @('scripts', 'validate-plugin.mjs')
if (Test-Path -LiteralPath $validateScript) {
    Push-Location -LiteralPath $RepoRoot
    try {
        & node $validateScript
        if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: validate-plugin.mjs failed (exit $LASTEXITCODE)" -ForegroundColor Red; exit $LASTEXITCODE }
        Write-Host '  [OK  ] node scripts/validate-plugin.mjs passed.' -ForegroundColor Green
    } finally { Pop-Location }
}
if (Get-Command agy -ErrorAction SilentlyContinue) {
    Push-Location -LiteralPath $RepoRoot
    try {
        & agy plugin validate --strict
        if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: agy plugin validate --strict failed (exit $LASTEXITCODE)" -ForegroundColor Red; exit $LASTEXITCODE }
        Write-Host '  [OK  ] agy plugin validate --strict passed.' -ForegroundColor Green
    } finally { Pop-Location }
} else {
    Write-Host '  [INFO] agy CLI not on PATH; skipped agy plugin validate --strict.' -ForegroundColor DarkGray
}

Write-Host "`n============================================================" -ForegroundColor Green
Write-Host ' CAI DAT HOAN TAT / INSTALLATION COMPLETE' -ForegroundColor Green
Write-Host '============================================================' -ForegroundColor Green
Write-Host "Browser  : $Browser | RAM: $ramGb GB | Audio: native-audio (0% CPU)"
Write-Host "Data Dir : $DataDir"
if (-not $SkipPluginCopy) { Write-Host "Plugin   : $PluginDest" }
Write-Host "`nBUOC TIEP THEO (Tieng Viet):" -ForegroundColor Cyan
Write-Host "  1. Cai Playwright Extension tren $Browser tai: $PlaywrightExtUrl"
Write-Host '  2. Lay PLAYWRIGHT_MCP_EXTENSION_TOKEN (1 lan duy nhat) gui cho Antigravity luu vao runtime.json.'
Write-Host '  3. Mo ioe.vn tren trinh duyet da chon (1 tab duy nhat), tat AdBlock/dich tu dong va KHONG thu nho (_) cua so.'
Write-Host "  4. Khoi dong lai Antigravity 1 lan, sau do go: $SelfTestPrompt"
