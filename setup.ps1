#Requires -Version 5.1
<#
  MMM Auto Ref - one-shot host PC setup.
  Installs Node.js LTS, BepInEx 5.4.23.4, AutoRef.dll, FFmpeg and the local helper,
  then starts the helper hidden and registers it to start with Windows.
#>
[CmdletBinding()]
param(
    [string]$GamePath = '',
    [string]$InstallDir = '',
    [string]$RailwayUrl = '',
    [string]$AgentToken = '',
    [switch]$NoStartup,
    [switch]$NoPause,
    [switch]$SkipElevation
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-Step([string]$Message) {
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
    Write-Host "    $Message" -ForegroundColor Green
}

function Stop-Setup([string]$Message) {
    Write-Host "ERROR: $Message" -ForegroundColor Red
    if (-not $NoPause) {
        Read-Host 'Press Enter to close' | Out-Null
    }
    exit 1
}

if (-not $SkipElevation) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        $reArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'))
        if ($GamePath) { $reArgs += @('-GamePath', ('"' + $GamePath + '"')) }
        if ($InstallDir) { $reArgs += @('-InstallDir', ('"' + $InstallDir + '"')) }
        if ($RailwayUrl) { $reArgs += @('-RailwayUrl', ('"' + $RailwayUrl + '"')) }
        if ($AgentToken) { $reArgs += @('-AgentToken', ('"' + $AgentToken + '"')) }
        if ($NoStartup) { $reArgs += '-NoStartup' }
        if ($NoPause) { $reArgs += '-NoPause' }
        try {
            Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList ($reArgs -join ' ') | Out-Null
        } catch {
            Write-Host 'ERROR: Administrator permission is required to install BepInEx and Node.js.' -ForegroundColor Red
            if (-not $NoPause) { Read-Host 'Press Enter to close' | Out-Null }
            exit 1
        }
        exit 0
    }
}

try {
    if ([Environment]::Is64BitOperatingSystem -eq $false) {
        Stop-Setup 'A 64-bit Windows PC is required.'
    }

    $bundleRoot = $PSScriptRoot
    $sourceDll = Join-Path $bundleRoot 'AutoRef.dll'
    $sourceHelper = Join-Path $bundleRoot 'MMM Auto Ref Helper'
    if (-not (Test-Path $sourceDll)) { Stop-Setup 'AutoRef.dll is missing from the bundle.' }
    if (-not (Test-Path (Join-Path $sourceHelper 'agent.js'))) { Stop-Setup 'MMM Auto Ref Helper is missing from the bundle.' }

    if (Get-Process -Name 'Gorilla Tag' -ErrorAction SilentlyContinue) {
        Stop-Setup 'Gorilla Tag is running. Close the game and run Setup.bat again.'
    }

    function Find-GorillaTag {
        $candidates = New-Object System.Collections.Generic.List[string]
        if ($GamePath) { $candidates.Add($GamePath) }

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
            if (Test-Path $vdf) {
                $text = Get-Content -Path $vdf -Raw -ErrorAction SilentlyContinue
                if ($text) {
                    foreach ($m in [regex]::Matches($text, '"path"\s*"([^"]+)"')) {
                        $lib = $m.Groups[1].Value.Replace('\\', '\').Replace('/', '\')
                        $candidates.Add((Join-Path $lib 'steamapps\common\Gorilla Tag'))
                    }
                }
            }
        }

        foreach ($candidate in $candidates) {
            if ($candidate -and (Test-Path (Join-Path $candidate 'Gorilla Tag.exe'))) {
                return (Resolve-Path $candidate).Path
            }
        }
        return $null
    }

    Write-Step 'Locating Gorilla Tag...'
    $gameDir = Find-GorillaTag
    if (-not $gameDir) {
        Stop-Setup 'Gorilla Tag was not found. Install it through Steam and launch it once, then run Setup.bat again.'
    }
    Write-Ok $gameDir

    Write-Step 'Checking BepInEx 5.4.23.4...'
    $bepCore = Join-Path $gameDir 'BepInEx\core\BepInEx.dll'
    $bepWinhttp = Join-Path $gameDir 'winhttp.dll'
    $bepDoorstop = Join-Path $gameDir 'doorstop_config.ini'
    $bepVersion = ''
    if (Test-Path -LiteralPath $bepCore) {
        try { $bepVersion = [string](Get-Item -LiteralPath $bepCore).VersionInfo.FileVersion } catch { }
    }
    $bepReady = (Test-Path -LiteralPath $bepCore) -and (Test-Path -LiteralPath $bepWinhttp) -and (Test-Path -LiteralPath $bepDoorstop) -and ($bepVersion -eq '5.4.23.4')
    if ($bepReady) {
        Write-Ok 'BepInEx 5.4.23.4 is already installed.'
    } else {
        if (Test-Path -LiteralPath $bepCore) {
            Write-Ok ('Repairing incomplete BepInEx (found version ' + $bepVersion + ', winhttp=' + (Test-Path -LiteralPath $bepWinhttp) + ').')
        }
        $bepZip = Join-Path $env:TEMP 'BepInEx_win_x64_5.4.23.4.zip'
        $bepExtract = Join-Path $env:TEMP ('bepinex-' + [guid]::NewGuid().ToString('N'))
        $bepUrl = 'https://github.com/BepInEx/BepInEx/releases/download/v5.4.23.4/BepInEx_win_x64_5.4.23.4.zip'
        try {
            Invoke-WebRequest -Uri $bepUrl -OutFile $bepZip -UseBasicParsing
            Expand-Archive -Path $bepZip -DestinationPath $bepExtract -Force
            Copy-Item -Path (Join-Path $bepExtract '*') -Destination $gameDir -Recurse -Force
        } catch {
            Stop-Setup ('Could not install BepInEx: ' + $_.Exception.Message)
        } finally {
            Remove-Item -Path $bepZip -Force -ErrorAction SilentlyContinue
            Remove-Item -Path $bepExtract -Recurse -Force -ErrorAction SilentlyContinue
        }
        if (-not (Test-Path -LiteralPath $bepCore)) { Stop-Setup 'BepInEx extraction did not produce BepInEx\core\BepInEx.dll.' }
        if (-not (Test-Path -LiteralPath $bepWinhttp)) { Stop-Setup 'BepInEx extraction did not produce winhttp.dll.' }
        if (-not (Test-Path -LiteralPath $bepDoorstop)) { Stop-Setup 'BepInEx extraction did not produce doorstop_config.ini.' }
        $cacheDir = Join-Path $gameDir 'BepInEx\cache'
        if (Test-Path -LiteralPath $cacheDir) { Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue }
        Write-Ok 'BepInEx 5.4.23.4 installed.'
    }

    Write-Step 'Installing AutoRef.dll...'
    $pluginsDir = Join-Path $gameDir 'BepInEx\plugins'
    New-Item -ItemType Directory -Path $pluginsDir -Force | Out-Null
    Copy-Item -Path $sourceDll -Destination (Join-Path $pluginsDir 'AutoRef.dll') -Force
    Write-Ok (Join-Path $pluginsDir 'AutoRef.dll')

    function Get-NodeExe {
        $command = Get-Command node.exe -ErrorAction SilentlyContinue
        if ($command -and $command.Source) { return $command.Source }
        $default = Join-Path $env:ProgramFiles 'nodejs\node.exe'
        if (Test-Path $default) { return $default }
        return $null
    }

    function Get-NodeMajor([string]$Exe) {
        try {
            $versionText = & $Exe --version 2>$null
            if ($versionText -match '^v(\d+)\.') { return [int]$Matches[1] }
        } catch { }
        return 0
    }

    Write-Step 'Checking Node.js...'
    $nodeExe = Get-NodeExe
    $nodeMajor = 0
    if ($nodeExe) { $nodeMajor = Get-NodeMajor $nodeExe }
    if (-not $nodeExe -or $nodeMajor -lt 18) {
        Write-Step 'Installing Node.js LTS...'
        try {
            $index = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 30
            $entry = $index | Where-Object { $_.lts -and ($_.files -contains 'win-x64-msi') } | Select-Object -First 1
            if (-not $entry) { throw 'no Node.js LTS Windows installer found' }
            $version = [string]$entry.version
            $msiUrl = "https://nodejs.org/dist/$version/node-$version-x64.msi"
            $msiPath = Join-Path $env:TEMP "node-$version-x64.msi"
            Invoke-WebRequest -Uri $msiUrl -OutFile $msiPath -UseBasicParsing
            $install = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', ('"' + $msiPath + '"'), '/qn', '/norestart') -Wait -PassThru
            Remove-Item -Path $msiPath -Force -ErrorAction SilentlyContinue
            if ($install.ExitCode -ne 0 -and $install.ExitCode -ne 3010) {
                throw "Node.js installer exited with code $($install.ExitCode)"
            }
        } catch {
            Stop-Setup ('Could not install Node.js: ' + $_.Exception.Message)
        }
        $nodeExe = Get-NodeExe
        if (-not $nodeExe) { Stop-Setup 'Node.js installed but node.exe was not found.' }
        $nodeMajor = Get-NodeMajor $nodeExe
        Write-Ok ("Node.js " + (& $nodeExe --version))
    } else {
        Write-Ok ("Node.js " + (& $nodeExe --version) + " already installed.")
    }

    $nodeDir = Split-Path -Path $nodeExe -Parent
    $npmCmd = Join-Path $nodeDir 'npm.cmd'
    if (-not (Test-Path $npmCmd)) { Stop-Setup 'npm.cmd was not found next to node.exe.' }

    Write-Step 'Installing local helper...'
    if (-not $InstallDir) {
        $InstallDir = Join-Path $env:LOCALAPPDATA 'MMM Auto Ref Helper'
    }
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    foreach ($file in @('agent.js', 'clip-encode.js', 'obs-replay.js', 'game-control.js', 'command-state.js', 'package.json', 'package-lock.json')) {
        $src = Join-Path $sourceHelper $file
        if (-not (Test-Path $src)) { Stop-Setup ("Missing helper file: " + $file) }
        Copy-Item -Path $src -Destination (Join-Path $InstallDir $file) -Force
    }

    $envDst = Join-Path $InstallDir '.env'
    $envSrc = Join-Path $sourceHelper '.env'
    if (-not (Test-Path $envDst) -and (Test-Path $envSrc)) {
        Copy-Item -Path $envSrc -Destination $envDst -Force
    }

    $config = @{
        RAILWAY_URL = ''
        AGENT_TOKEN = ''
        LOCAL_PORT = '38471'
        OBS_WEBSOCKET_URL = 'ws://127.0.0.1:4455'
        OBS_WEBSOCKET_PASSWORD = ''
    }
    if (Test-Path $envDst) {
        foreach ($line in (Get-Content -Path $envDst -ErrorAction SilentlyContinue)) {
            if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$') {
                $config[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'")
            }
        }
    }
    if ($RailwayUrl) { $config['RAILWAY_URL'] = $RailwayUrl.Trim() }
    if ($AgentToken) { $config['AGENT_TOKEN'] = $AgentToken.Trim() }
    if (-not $config['LOCAL_PORT']) { $config['LOCAL_PORT'] = '38471' }

    function Test-Placeholder([string]$Value) {
        if ([string]::IsNullOrWhiteSpace($Value)) { return $true }
        if ($Value -match 'your-service\.up\.railway\.app') { return $true }
        if ($Value -match 'the-same-secret-as-railway') { return $true }
        return $false
    }

    $railwayValue = [string]$config['RAILWAY_URL']
    $tokenValue = [string]$config['AGENT_TOKEN']
    if (Test-Placeholder $railwayValue) {
        if ($NoPause) { Stop-Setup 'RAILWAY_URL is not set. Pass -RailwayUrl.' }
        do {
            $entered = Read-Host 'Railway bot URL (https://...up.railway.app)'
            $railwayValue = ([string]$entered).Trim()
        } while ((Test-Placeholder $railwayValue) -or -not ($railwayValue -match '^https?://'))
        $config['RAILWAY_URL'] = $railwayValue
    }

    function Get-AgentTokenHttpStatus([string]$Url, [string]$Token) {
        $base = ([string]$Url).Trim().TrimEnd('/')
        try {
            $response = Invoke-WebRequest -Uri ($base + '/agent/command?game=0&mod=0') -Headers @{ Authorization = ('Bearer ' + $Token) } -UseBasicParsing -TimeoutSec 15
            return [int]$response.StatusCode
        } catch {
            $resp = $_.Exception.Response
            if ($resp) {
                try { return [int]$resp.StatusCode } catch { }
            }
            return 0
        }
    }

    function Read-ValidAgentToken([string]$Url) {
        do {
            $entered = Read-Host 'AGENT_TOKEN (same value as on Railway)'
            $candidate = ([string]$entered).Trim()
            if ((Test-Placeholder $candidate) -or ($candidate.Length -lt 8)) { continue }
            $status = Get-AgentTokenHttpStatus $Url $candidate
            if ($status -eq 401 -or $status -eq 403) {
                Write-Host '    The cloud bot rejected that AGENT_TOKEN. Check Railway and try again.' -ForegroundColor Yellow
                continue
            }
            return $candidate
        } while ($true)
    }

    if (Test-Placeholder $tokenValue) {
        if ($NoPause) { Stop-Setup 'AGENT_TOKEN is not set. Pass -AgentToken.' }
        $tokenValue = Read-ValidAgentToken $railwayValue
        $config['AGENT_TOKEN'] = $tokenValue
    } else {
        $savedStatus = Get-AgentTokenHttpStatus $railwayValue $tokenValue
        if ($savedStatus -eq 401 -or $savedStatus -eq 403) {
            if ($NoPause) { Stop-Setup 'AGENT_TOKEN was rejected by the cloud bot. Pass a valid -AgentToken.' }
            Write-Host '    Saved AGENT_TOKEN was rejected by the cloud bot (it was probably rotated).' -ForegroundColor Yellow
            $tokenValue = Read-ValidAgentToken $railwayValue
            $config['AGENT_TOKEN'] = $tokenValue
        }
    }

    function Test-Ffmpeg([string]$Exe) {
        if ([string]::IsNullOrWhiteSpace($Exe) -or -not (Test-Path -LiteralPath $Exe)) { return $false }
        try {
            $versionOutput = & $Exe -version 2>$null
            if ($LASTEXITCODE -eq 0 -and (($versionOutput -join "`n") -match 'ffmpeg version')) { return $true }
        } catch { }
        return $false
    }

    function Get-FfmpegExe {
        $configured = [string]$config['FFMPEG_PATH']
        if ($configured -and (Test-Ffmpeg $configured)) { return $configured }
        $localFfmpeg = Join-Path $InstallDir 'ffmpeg\bin\ffmpeg.exe'
        if (Test-Ffmpeg $localFfmpeg) { return $localFfmpeg }
        $command = Get-Command 'ffmpeg.exe' -ErrorAction SilentlyContinue
        if ($command -and $command.Source -and (Test-Ffmpeg $command.Source)) { return $command.Source }
        return $null
    }

    Write-Step 'Checking FFmpeg (required for MP4 cheating clips)...'
    $ffmpegExe = Get-FfmpegExe
    if (-not $ffmpegExe) {
        Write-Step 'Installing FFmpeg...'
        $ffmpegBin = Join-Path $InstallDir 'ffmpeg\bin'
        New-Item -ItemType Directory -Path $ffmpegBin -Force | Out-Null
        $ffmpegZip = Join-Path $env:TEMP 'ffmpeg-release-essentials.zip'
        $ffmpegExtract = Join-Path $env:TEMP ('ffmpeg-' + [guid]::NewGuid().ToString('N'))
        $ffmpegUrl = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'
        try {
            Invoke-WebRequest -Uri $ffmpegUrl -OutFile $ffmpegZip -UseBasicParsing -TimeoutSec 600
            Expand-Archive -Path $ffmpegZip -DestinationPath $ffmpegExtract -Force
            $foundFfmpeg = Get-ChildItem -Path $ffmpegExtract -Recurse -Filter 'ffmpeg.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1
            if (-not $foundFfmpeg) { throw 'ffmpeg.exe was not found in the downloaded archive' }
            Copy-Item -Path $foundFfmpeg.FullName -Destination (Join-Path $ffmpegBin 'ffmpeg.exe') -Force
        } catch {
            Stop-Setup ('Could not install FFmpeg: ' + $_.Exception.Message)
        } finally {
            Remove-Item -Path $ffmpegZip -Force -ErrorAction SilentlyContinue
            Remove-Item -Path $ffmpegExtract -Recurse -Force -ErrorAction SilentlyContinue
        }
        $ffmpegExe = Join-Path $ffmpegBin 'ffmpeg.exe'
        if (-not (Test-Ffmpeg $ffmpegExe)) { Stop-Setup 'FFmpeg installed but could not run.' }
        Write-Ok 'FFmpeg installed.'
    } else {
        Write-Ok ('FFmpeg found: ' + $ffmpegExe)
    }
    $config['FFMPEG_PATH'] = $ffmpegExe

    if (-not $config['OBS_WEBSOCKET_URL']) { $config['OBS_WEBSOCKET_URL'] = 'ws://127.0.0.1:4455' }
    $envLines = @(
        ('RAILWAY_URL=' + $railwayValue),
        ('AGENT_TOKEN=' + $tokenValue),
        ('LOCAL_PORT=' + $config['LOCAL_PORT']),
        ('FFMPEG_PATH="' + ([string]$config['FFMPEG_PATH']).Replace('"', '') + '"'),
        ('OBS_WEBSOCKET_URL=' + $config['OBS_WEBSOCKET_URL']),
        ('OBS_WEBSOCKET_PASSWORD="' + ([string]$config['OBS_WEBSOCKET_PASSWORD']).Replace('"', '') + '"')
    )
    Set-Content -Path $envDst -Value $envLines -Encoding ASCII
    Write-Ok $envDst

    Write-Step 'Installing helper dependencies...'
    Push-Location $InstallDir
    try {
        & $npmCmd ci --omit=dev --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { Stop-Setup "npm ci failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
    Write-Ok 'node_modules ready.'

    $vbsPath = Join-Path $InstallDir 'Start-Helper.vbs'
    $vbs = @"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$($InstallDir.Replace('"', '""'))"
sh.Run """$($nodeExe.Replace('"', '""'))"" ""agent.js""", 0, False
"@
    Set-Content -Path $vbsPath -Value $vbs -Encoding ASCII

    if (-not $NoStartup) {
        Write-Step 'Registering helper to start with Windows...'
        $startupDir = [Environment]::GetFolderPath('Startup')
        $shortcutPath = Join-Path $startupDir 'MMM Auto Ref Helper.lnk'
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($shortcutPath)
        $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
        $shortcut.Arguments = '"' + $vbsPath + '"'
        $shortcut.WorkingDirectory = $InstallDir
        $shortcut.WindowStyle = 7
        $shortcut.Description = 'MMM Auto Ref Helper'
        $shortcut.Save()
        Write-Ok $shortcutPath

        $runningHelpers = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
            $_.CommandLine -and $_.CommandLine -match 'agent\.js'
        })
        if ($runningHelpers.Count -gt 0) {
            foreach ($proc in $runningHelpers) {
                Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
            }
            Start-Sleep -Milliseconds 800
            Write-Ok 'Stopped old helper so it reloads the new files and FFmpeg path.'
        }
        Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $vbsPath + '"') -WindowStyle Hidden
        Write-Ok 'Helper started.'
    }

    Write-Host ''
    Write-Host 'AutoRef host setup complete.' -ForegroundColor Green
    Write-Host '  AutoRef.dll : ' (Join-Path $pluginsDir 'AutoRef.dll')
    Write-Host '  Helper      : ' $InstallDir
    Write-Host 'Use /autoref code in Discord; the helper will launch Gorilla Tag and auto-join.'
    if (-not $NoPause) { Read-Host 'Press Enter to close' | Out-Null }
    exit 0
} catch {
    Write-Host ('ERROR: ' + $_.Exception.Message) -ForegroundColor Red
    if (-not $NoPause) { Read-Host 'Press Enter to close' | Out-Null }
    exit 1
}
