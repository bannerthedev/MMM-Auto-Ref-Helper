@echo off
setlocal
set "SELF=%~f0"
net session >nul 2>&1
if not "%errorlevel%"=="0" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$raw = Get-Content -LiteralPath $env:SELF -Raw; $marker = '#__PS' + '_START__'; $idx = $raw.LastIndexOf($marker); & ([ScriptBlock]::Create($raw.Substring($idx + $marker.Length)))"
exit /b
#__PS_START__
# Repairs an incomplete BepInEx install so AutoRef loads into Gorilla Tag.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message) { Write-Host "    $Message" -ForegroundColor Green }

function Find-GorillaTag {
    $candidates = New-Object System.Collections.Generic.List[string]
    $steamRoots = New-Object System.Collections.Generic.List[string]
    foreach ($key in @('HKCU:\Software\Valve\Steam', 'HKLM:\SOFTWARE\WOW6432Node\Valve\Steam', 'HKLM:\SOFTWARE\Valve\Steam')) {
        try {
            $item = Get-ItemProperty -Path $key -ErrorAction Stop
            if ($item.SteamPath) { $steamRoots.Add([string]$item.SteamPath) }
            if ($item.InstallPath) { $steamRoots.Add([string]$item.InstallPath) }
        } catch { }
    }
    $steamRoots.Add('C:\Program Files (x86)\Steam')
    $steamRoots.Add('C:\Program Files\Steam')
    foreach ($steam in $steamRoots) {
        $steam = ([string]$steam).Replace('/', '\')
        $candidates.Add((Join-Path $steam 'steamapps\common\Gorilla Tag'))
        $vdf = Join-Path $steam 'steamapps\libraryfolders.vdf'
        if (Test-Path -LiteralPath $vdf) {
            $text = Get-Content -LiteralPath $vdf -Raw
            if ($text) {
                foreach ($m in [regex]::Matches($text, '"path"\s*"([^"]+)"')) {
                    $lib = $m.Groups[1].Value.Replace('\\', '\').Replace('/', '\')
                    $candidates.Add((Join-Path $lib 'steamapps\common\Gorilla Tag'))
                }
            }
        }
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath (Join-Path $candidate 'Gorilla Tag.exe'))) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    return $null
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host 'ERROR: Right-click Fix-AutoRef.bat and choose Run as administrator.' -ForegroundColor Red
    Read-Host 'Press Enter to close' | Out-Null
    exit 1
}

try {
    $gameDir = Find-GorillaTag
    if (-not $gameDir) { throw 'Gorilla Tag was not found. Install it through Steam and launch it once, then try again.' }
    Write-Step "Gorilla Tag: $gameDir"

    $gameProcs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^Gorilla ?Tag$' })
    foreach ($proc in $gameProcs) {
        try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
    }
    if ($gameProcs.Count -gt 0) {
        Write-Ok 'Closed Gorilla Tag.'
        Start-Sleep -Milliseconds 2000
    } else {
        Write-Ok 'Gorilla Tag is closed.'
    }

    Write-Step 'Downloading a complete BepInEx 5.4.23.4...'
    $tmpDir = Join-Path $env:TEMP ('autoref-repair-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
    try {
        $zip = Join-Path $tmpDir 'BepInEx_win_x64_5.4.23.4.zip'
        $extract = Join-Path $tmpDir 'extract'
        $url = 'https://github.com/BepInEx/BepInEx/releases/download/v5.4.23.4/BepInEx_win_x64_5.4.23.4.zip'
        Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec 180
        Expand-Archive -Path $zip -DestinationPath $extract -Force
        $srcWinhttp = Join-Path $extract 'winhttp.dll'
        $srcBepCore = Join-Path $extract 'BepInEx\core\BepInEx.dll'
        if (-not (Test-Path -LiteralPath $srcWinhttp)) { throw 'Downloaded BepInEx archive is missing winhttp.dll.' }
        if (-not (Test-Path -LiteralPath $srcBepCore)) { throw 'Downloaded BepInEx archive is missing BepInEx core.' }
        Copy-Item -Path (Join-Path $extract '*') -Destination $gameDir -Recurse -Force
    } finally {
        Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    $winhttpDst = Join-Path $gameDir 'winhttp.dll'
    $bepCoreDst = Join-Path $gameDir 'BepInEx\core\BepInEx.dll'
    $doorstopDst = Join-Path $gameDir 'doorstop_config.ini'
    if (-not (Test-Path -LiteralPath $winhttpDst)) { throw 'winhttp.dll is still missing after repair.' }
    if (-not (Test-Path -LiteralPath $bepCoreDst)) { throw 'BepInEx core is missing after repair.' }
    if (-not (Test-Path -LiteralPath $doorstopDst)) { throw 'doorstop_config.ini is missing after repair.' }
    $bepVersion = (Get-Item -LiteralPath $bepCoreDst).VersionInfo.FileVersion
    Write-Ok ("BepInEx " + $bepVersion + " installed with winhttp.dll.")

    $pluginsDir = Join-Path $gameDir 'BepInEx\plugins'
    New-Item -ItemType Directory -Path $pluginsDir -Force | Out-Null
    $dstDll = Join-Path $pluginsDir 'AutoRef.dll'
    $scriptDir = $null
    if ($env:SELF) { $scriptDir = Split-Path -Path $env:SELF -Parent }
    $srcDll = if ($scriptDir) { Join-Path $scriptDir 'AutoRef.dll' } else { '' }
    if ($srcDll -and (Test-Path -LiteralPath $srcDll)) {
        Copy-Item -LiteralPath $srcDll -Destination $dstDll -Force
        Write-Ok 'AutoRef.dll copied from the bundle.'
    } elseif (Test-Path -LiteralPath $dstDll) {
        Write-Ok 'AutoRef.dll is already in BepInEx\plugins.'
    } else {
        Write-Host '    WARNING: AutoRef.dll is not in BepInEx\plugins. Run Setup.bat from the bundle to install it.' -ForegroundColor Yellow
    }

    try { Unblock-File -LiteralPath $winhttpDst -ErrorAction SilentlyContinue } catch { }
    if (Test-Path -LiteralPath $dstDll) {
        try { Unblock-File -LiteralPath $dstDll -ErrorAction SilentlyContinue } catch { }
    }

    $cacheDir = Join-Path $gameDir 'BepInEx\cache'
    if (Test-Path -LiteralPath $cacheDir) {
        Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue
        Write-Ok 'Cleared old BepInEx plugin cache.'
    }

    # Make sure the local helper is still running.
    $helperInstall = Join-Path $env:LOCALAPPDATA 'MMM Auto Ref Helper'
    $helperProcs = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'agent\.js' })
    if ($helperProcs.Count -eq 0) {
        $vbs = Join-Path $helperInstall 'Start-Helper.vbs'
        if (Test-Path -LiteralPath $vbs) {
            try { Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $vbs + '"') -WindowStyle Hidden } catch { }
            Write-Ok 'Started the AutoRef helper.'
        }
    }

    Write-Host ''
    Write-Host 'AutoRef repair complete. BepInEx will now load AutoRef into Gorilla Tag.' -ForegroundColor Green
    Write-Host 'Close this window, then run /autoref code in Discord again.'
} catch {
    Write-Host ('ERROR: ' + $_.Exception.Message) -ForegroundColor Red
}
Read-Host 'Press Enter to close' | Out-Null

