@echo off
setlocal
set "SELF=%~f0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$raw = Get-Content -LiteralPath $env:SELF -Raw; $marker = '#__PS' + '_START__'; $idx = $raw.LastIndexOf($marker); & ([ScriptBlock]::Create($raw.Substring($idx + $marker.Length)))"
exit /b
#__PS_START__
# Read-only diagnostics for the AutoRef host install. Never prints the AGENT_TOKEN.
$ErrorActionPreference = 'SilentlyContinue'
$lines = New-Object System.Collections.Generic.List[string]
function Add-Line([string]$Text = '') { $lines.Add($Text) }
function Add-Lines($Items) { foreach ($item in @($Items)) { if ($null -ne $item) { $lines.Add([string]$item) } } return }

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
        if (Test-Path $vdf) {
            $text = Get-Content -Path $vdf -Raw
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

function Get-Sha256([string]$Path) {
    try { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash } catch { return '' }
}

Add-Line "AutoRef diagnostic report"
Add-Line ("Time: " + (Get-Date -Format 'o'))
Add-Line ("Computer: " + $env:COMPUTERNAME)
Add-Line ("User: " + $env:USERNAME)
Add-Line ("OS: " + [Environment]::OSVersion.VersionString)
Add-Line ''

$running = @(Get-CimInstance Win32_Process -Filter "Name LIKE 'Gorilla%Tag%.exe'" -ErrorAction SilentlyContinue)
Add-Line ("Running Gorilla Tag processes: " + $running.Count)
foreach ($proc in $running) {
    Add-Line ("  PID " + $proc.ProcessId + " name=" + $proc.Name + " path=" + $proc.ExecutablePath + " cmd=" + $proc.CommandLine)
}
Add-Line ''

$gameDirs = New-Object System.Collections.Generic.List[string]
foreach ($proc in $running) {
    if ($proc.ExecutablePath) {
        $dir = Split-Path -Path $proc.ExecutablePath -Parent
        if ($dir -and -not $gameDirs.Contains($dir)) { $gameDirs.Add($dir) }
    }
}
$found = Find-GorillaTag
Add-Line ("Setup-style located Gorilla Tag: " + $(if ($found) { $found } else { '<not found>' }))
if ($found -and -not $gameDirs.Contains($found)) { $gameDirs.Add($found) }
Add-Line ''

if ($gameDirs.Count -eq 0) {
    Add-Line 'No Gorilla Tag folder could be located.'
} else {
    foreach ($gameDir in $gameDirs) {
        Add-Line ("=== GAME DIR: " + $gameDir + " ===")
        Add-Line ("Gorilla Tag.exe exists: " + (Test-Path -LiteralPath (Join-Path $gameDir 'Gorilla Tag.exe')))
        $winhttp = Join-Path $gameDir 'winhttp.dll'
        Add-Line ("winhttp.dll exists: " + (Test-Path -LiteralPath $winhttp))
        $doorstop = Join-Path $gameDir 'doorstop_config.ini'
        Add-Line ("doorstop_config.ini exists: " + (Test-Path -LiteralPath $doorstop))
        if (Test-Path -LiteralPath $doorstop) {
            Add-Lines (Get-Content -LiteralPath $doorstop | Where-Object { $_ -match '^\s*(enabled|target_assembly)\s*=' })
        }

        $bepCore = Join-Path $gameDir 'BepInEx\core\BepInEx.dll'
        Add-Line ("BepInEx core exists: " + (Test-Path -LiteralPath $bepCore))
        foreach ($coreFile in @('BepInEx.dll', 'BepInEx.Preloader.dll', '0Harmony.dll')) {
            $p = Join-Path $gameDir ('BepInEx\core\' + $coreFile)
            if (Test-Path -LiteralPath $p) {
                $vi = (Get-Item -LiteralPath $p).VersionInfo
                Add-Line ("  core/" + $coreFile + " size=" + (Get-Item -LiteralPath $p).Length + " fileVersion=" + $vi.FileVersion + " productVersion=" + $vi.ProductVersion)
            } else {
                Add-Line ("  core/" + $coreFile + " MISSING")
            }
        }

        $pluginsDir = Join-Path $gameDir 'BepInEx\plugins'
        Add-Line ("Plugins dir exists: " + (Test-Path -LiteralPath $pluginsDir))
        if (Test-Path -LiteralPath $pluginsDir) {
            $autoRefs = @(Get-ChildItem -LiteralPath $pluginsDir -Force -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'AutoRef' })
            Add-Line ("AutoRef-related files/folders under plugins: " + $autoRefs.Count)
            foreach ($item in $autoRefs) {
                $rel = $item.FullName.Substring($pluginsDir.Length).TrimStart('\')
                if ($item.PSIsContainer) {
                    Add-Line ("  [dir] " + $rel + " modified=" + $item.LastWriteTime)
                } else {
                    Add-Line ("  " + $rel + " size=" + $item.Length + " modified=" + $item.LastWriteTime + " sha256=" + (Get-Sha256 $item.FullName))
                }
            }
            Add-Line ("Top-level plugin DLLs:")
            Add-Lines (Get-ChildItem -LiteralPath $pluginsDir -Filter '*.dll' -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
                "  " + $_.Name + " size=" + $_.Length + " modified=" + $_.LastWriteTime
            })
        }

        $cacheDir = Join-Path $gameDir 'BepInEx\cache'
        Add-Line ("BepInEx cache exists: " + (Test-Path -LiteralPath $cacheDir) + " files=" + @(Get-ChildItem -LiteralPath $cacheDir -File -Force -ErrorAction SilentlyContinue).Count)
        $cfg = Join-Path $gameDir 'BepInEx\config\com.autoref.gorillatag.cfg'
        if (Test-Path -LiteralPath $cfg) {
            $first = (Get-Content -LiteralPath $cfg -TotalCount 1 -ErrorAction SilentlyContinue)
            Add-Line ("AutoRef config exists: yes size=" + (Get-Item -LiteralPath $cfg).Length + " firstLine=" + $first)
        } else {
            Add-Line ("AutoRef config exists: no")
        }

        $logs = @(
            (Join-Path $gameDir 'BepInEx\LogOutput.log'),
            (Join-Path $gameDir 'BepInEx\LogOutput.previous.log'),
            (Join-Path $gameDir 'output_log.txt'),
            (Join-Path $gameDir 'Player.log')
        )
        foreach ($logPath in $logs) {
            if (Test-Path -LiteralPath $logPath) {
                $li = Get-Item -LiteralPath $logPath
                Add-Line ("--- log " + $logPath + " size=" + $li.Length + " modified=" + $li.LastWriteTime + " ---")
                $logMatches = @(Select-String -LiteralPath $logPath -Pattern 'AutoRef|BepInEx 5|Loading \[|Chainloader|Exception|Error|Failed|Unable|Mono|Harmony' -CaseSensitive:$false -ErrorAction SilentlyContinue | Select-Object -First 120)
                Add-Line ("  matched lines: " + $logMatches.Count)
                foreach ($m in $logMatches) { Add-Line ("  " + $m.LineNumber + ": " + $m.Line) }
                Add-Line ("  --- tail (last 80 lines) ---")
                Add-Lines (Get-Content -LiteralPath $logPath -Tail 80 -ErrorAction SilentlyContinue)
            } else {
                Add-Line ("--- log " + $logPath + " MISSING ---")
            }
        }
        Add-Line ''
    }
}

Add-Line "=== LOCAL HELPER ==="
$installDir = Join-Path $env:LOCALAPPDATA 'MMM Auto Ref Helper'
Add-Line ("Install dir exists: " + (Test-Path -LiteralPath $installDir) + " (" + $installDir + ")")
$envPath = Join-Path $installDir '.env'
$envMap = @{}
if (Test-Path -LiteralPath $envPath) {
    foreach ($line in (Get-Content -LiteralPath $envPath -ErrorAction SilentlyContinue)) {
        if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$') {
            $envMap[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'")
        }
    }
}
$railwayUrl = [string]$envMap['RAILWAY_URL']
$agentToken = [string]$envMap['AGENT_TOKEN']
Add-Line ("Helper .env exists: " + (Test-Path -LiteralPath $envPath))
Add-Line ("  RAILWAY_URL: " + $railwayUrl)
Add-Line ("  AGENT_TOKEN present: " + (-not [string]::IsNullOrWhiteSpace($agentToken)) + " length=" + $agentToken.Length)
Add-Line ("  LOCAL_PORT: " + [string]$envMap['LOCAL_PORT'])
$ffmpeg = [string]$envMap['FFMPEG_PATH']
Add-Line ("  FFMPEG_PATH: " + $ffmpeg + " exists=" + $(if ($ffmpeg) { Test-Path -LiteralPath $ffmpeg } else { $false }))
$obsUrl = [string]$envMap['OBS_WEBSOCKET_URL']
$obsPassword = [string]$envMap['OBS_WEBSOCKET_PASSWORD']
Add-Line ("  OBS_WEBSOCKET_URL: " + $obsUrl + " OBS_WEBSOCKET_PASSWORD present=" + (-not [string]::IsNullOrWhiteSpace($obsPassword)))
try {
    $localStatus = Invoke-WebRequest -Uri 'http://127.0.0.1:38471/' -UseBasicParsing -TimeoutSec 3
    if ($localStatus.Content) {
        foreach ($line in (($localStatus.Content -split "`r?`n") | Where-Object { $_ -match 'OBS ' })) {
            Add-Line ('  Local agent: ' + $line.Trim())
        }
    }
} catch {
    Add-Line '  Local agent status: not reachable on 127.0.0.1:38471'
}
$nodeProcs = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'agent\.js' })
Add-Line ("Helper node processes: " + $nodeProcs.Count)
foreach ($proc in $nodeProcs) { Add-Line ("  PID " + $proc.ProcessId + " " + $proc.CommandLine) }
$listener = @(Get-NetTCPConnection -LocalPort 38471 -State Listen -ErrorAction SilentlyContinue)
Add-Line ("127.0.0.1:38471 listener count: " + $listener.Count)
Add-Lines (Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue | ForEach-Object { "  " + $_.Name + " size=" + $_.Length + " modified=" + $_.LastWriteTime })

$report = ($lines -join "`r`n")
$uploaded = $false
$uploadNote = ''
if ($railwayUrl -and $agentToken) {
    try {
        $uri = $railwayUrl.Trim().TrimEnd('/') + '/agent/diagnostic'
        $bytes = [Text.Encoding]::UTF8.GetBytes($report)
        $resp = Invoke-WebRequest -Uri $uri -Method Post -Headers @{ Authorization = ('Bearer ' + $agentToken) } -ContentType 'text/plain; charset=utf-8' -Body $bytes -UseBasicParsing -TimeoutSec 30
        $uploaded = ($resp.StatusCode -eq 200)
        $uploadNote = "Uploaded to cloud: " + $uploaded + " (HTTP " + $resp.StatusCode + ")"
    } catch {
        $uploadNote = "Upload failed: " + $_.Exception.Message
    }
} else {
    $uploadNote = 'Upload skipped: helper .env is missing RAILWAY_URL or AGENT_TOKEN.'
}
Write-Host $uploadNote
$report = $report + "`r`n" + $uploadNote + "`r`n"

$outPath = $null
try {
    $docs = [Environment]::GetFolderPath('MyDocuments')
    if ($docs -and (Test-Path -LiteralPath $docs)) {
        $outPath = Join-Path $docs 'AutoRef-Diagnostic.txt'
    }
} catch { }
if (-not $outPath) {
    try {
        $desktop = [Environment]::GetFolderPath('Desktop')
        if ($desktop -and (Test-Path -LiteralPath $desktop)) { $outPath = Join-Path $desktop 'AutoRef-Diagnostic.txt' }
    } catch { }
}
if (-not $outPath) { $outPath = Join-Path $env:TEMP 'AutoRef-Diagnostic.txt' }
try {
    Set-Content -LiteralPath $outPath -Value $report -Encoding UTF8
    Write-Host ("Saved report: " + $outPath)
} catch {
    Write-Host ("Could not save report: " + $_.Exception.Message)
}
Write-Host ("Gorilla Tag running: " + $running.Count + "; game dirs checked: " + $gameDirs.Count + "; helper processes: " + $nodeProcs.Count)
if ($uploaded) {
    Write-Host 'Done. The report was sent to the AutoRef cloud.'
} else {
    Write-Host 'Done. The report was NOT uploaded; send the saved AutoRef-Diagnostic.txt file.'
}
if ($Host.Name -eq 'ConsoleHost') {
    try { Read-Host 'Press Enter to close' | Out-Null } catch { }
}
