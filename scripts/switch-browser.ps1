<#
.SYNOPSIS
    Switches the active browser ('msedge' or 'chrome') for ioe-qa-pilot (PowerShell 5.1+).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('msedge', 'chrome')]
    [string]$Browser,

    [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'ioe-qa-pilot')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}

$PlaywrightExtUrl = 'https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm'
$SelfTestPrompt = 'T' + [char]0x1EF1 + ' ki' + [char]0x1EC3 + 'm tra k' + [char]0x1EBF + 't n' + [char]0x1ED1 + 'i IOE QA'

function Join-SubPath([string]$Base, [string[]]$Parts) {
    $current = $Base
    foreach ($part in $Parts) { $current = Join-Path $current $part }
    return $current
}

function Write-Utf8NoBomAtomic([string]$Path, [string]$Content) {
    $parent = Split-Path -Path $Path -Parent
    if ($parent -and (-not (Test-Path -LiteralPath $parent))) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $tmpPath = "$Path.$PID.tmp"
    [System.IO.File]::WriteAllText($tmpPath, $Content, (New-Object System.Text.UTF8Encoding $false))
    Move-Item -LiteralPath $tmpPath -Destination $Path -Force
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

$runtimePath = Join-Path $DataDir 'runtime.json'
if (-not (Test-Path -LiteralPath $runtimePath)) {
    Write-Host "ERROR: runtime.json not found at: $runtimePath" -ForegroundColor Red
    Write-Host "Run scripts\setup.ps1 -Browser $Browser first." -ForegroundColor Yellow
    exit 1
}

$rawJson = [System.IO.File]::ReadAllText($runtimePath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
try {
    $parsed = $rawJson | ConvertFrom-Json
} catch {
    Write-Host "ERROR: Failed to parse $runtimePath : $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

$defaults = [ordered]@{
    schemaVersion        = 1
    browser              = 'msedge'
    profileDirName       = ''
    extensionToken       = ''
    ramGb                = 4
    playwrightMcpVersion = '0.0.88'
    audioMode            = 'native-audio'
    installedAt          = ''
}

$updated = [ordered]@{}
foreach ($key in $defaults.Keys) { $updated[$key] = $defaults[$key] }
if ($parsed) {
    foreach ($prop in $parsed.PSObject.Properties) { $updated[$prop.Name] = $prop.Value }
}

$previousBrowser = [string]$updated['browser']
$updated['browser'] = $Browser

Write-Utf8NoBomAtomic -Path $runtimePath -Content (($updated | ConvertTo-Json -Depth 5) + "`n")

$browserDisplay = if ($Browser -eq 'msedge') { 'Microsoft Edge' } else { 'Google Chrome' }
$oldDisplay = if ($previousBrowser -eq 'chrome') { 'Google Chrome' } else { 'Microsoft Edge' }

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host " IOE QA Pilot - Browser Switched ($previousBrowser -> $Browser)" -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host "Config updated: $runtimePath" -ForegroundColor Green

$browserExe = Find-BrowserExecutable -BrowserName $Browser
if ($browserExe) {
    Write-Host "[OK  ] $browserDisplay installed: $browserExe" -ForegroundColor Green
} else {
    Write-Warning "$browserDisplay ($Browser) was not detected on this Windows PC."
    $wingetId = if ($Browser -eq 'chrome') { 'Google.Chrome' } else { 'Microsoft.Edge' }
    Write-Host "  Install via winget: winget install $wingetId" -ForegroundColor Yellow
}

Write-Host "`nLUU Y QUAN TRONG (Tieng Viet):" -ForegroundColor Yellow
Write-Host "  1. QUY TAC IOE: Dong hoan toan tab ioe.vn tren $oldDisplay TRUOC khi mo ioe.vn tren $browserDisplay"
Write-Host '     (IOE nghiem cam 1 tai khoan dang nhap cung luc tren 2 trinh duyet hoac 2 tab!).'
Write-Host "  2. Cai va bat Playwright Extension tren $browserDisplay tai: $PlaywrightExtUrl"
Write-Host '  3. Tat AdBlock / dich tu dong tren ioe.vn va loai tru ioe.vn khoi Sleeping Tabs / Memory Saver.'
Write-Host "  4. Khoi dong lai Antigravity 1 lan de ap dung trinh duyet moi, sau do go: $SelfTestPrompt"
Write-Host "`nIMPORTANT REMINDERS (English):" -ForegroundColor Cyan
Write-Host "  1. IOE RULE: Close ioe.vn on $oldDisplay FIRST before opening ioe.vn on $browserDisplay."
Write-Host "  2. Enable Playwright Extension in $browserDisplay ($PlaywrightExtUrl)."
Write-Host "  3. Restart Antigravity once, then run `"$SelfTestPrompt`"."
