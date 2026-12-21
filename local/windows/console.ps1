param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Start,
    [switch]$Stop,
    [switch]$Foreground,
    [switch]$Hidden,
    [switch]$NoBrowser,
    [string]$ConfigPath = '',
    [string]$PythonPath = '',
    [int]$Port = 8765
)

$ErrorActionPreference = 'Stop'
$TaskName = 'Paper Radar'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$PrimaryModes = @($Install, $Uninstall, $Start) | Where-Object { $_ }
if ($PrimaryModes.Count -gt 1 -or ($Stop -and ($Install -or $Start))) {
    throw 'Choose only one of -Install, -Uninstall, -Start, or -Stop (only -Uninstall -Stop can be combined).'
}

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$EntryScript = Join-Path $Root 'local\windows\run_console.py'

function Show-ErrorDialog {
    param([string]$Message)
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        [System.Windows.Forms.MessageBox]::Show(
            $Message,
            'Paper Radar',
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Error
        ) | Out-Null
    } catch {
        Write-Host $Message -ForegroundColor Red
    }
}

function Test-PaperRadarHealth {
    param([int]$TargetPort)
    try {
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$TargetPort/api/health" -TimeoutSec 2 -ErrorAction Stop
        return ($null -ne $resp -and -not [string]::IsNullOrWhiteSpace([string]$resp.instance))
    } catch {
        return $false
    }
}

function Extract-ConfigFromCommand {
    param([string]$Command, [string]$FallbackDir = '')
    if (-not $Command) { return '' }
    if ($Command -match '(?:-c|--config)\s+"([^"]+)"') {
        $candidate = $Matches[1]
    } elseif ($Command -match '(?:-c|--config)=("?)([^"\s]+)\1') {
        $candidate = $Matches[2]
    } elseif ($Command -match '(?:-c|--config)\s+([^\s]+)') {
        $candidate = $Matches[1]
    } else {
        return ''
    }
    if (-not [System.IO.Path]::IsPathRooted($candidate) -and $FallbackDir) {
        $candidate = Join-Path $FallbackDir $candidate
    }
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        return (Resolve-Path -LiteralPath $candidate).Path
    }
    return ''
}

function Get-SavedConfigPath {
    try {
        $item = Get-ItemProperty -Path $RunKey -Name $TaskName -ErrorAction SilentlyContinue
        if ($item -and $item.$TaskName) {
            $fromRun = Extract-ConfigFromCommand -Command ([string]$item.$TaskName) -FallbackDir $Root
            if ($fromRun) { return $fromRun }
        }
    } catch {
        # ignore registry read errors and fall back
    }
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) {
        $action = $task.Actions | Select-Object -First 1
        $fromTask = Extract-ConfigFromCommand -Command ([string]$action.Arguments) -FallbackDir ([string]$action.WorkingDirectory)
        if ($fromTask) { return $fromTask }
    }
    return ''
}

function Resolve-ConfigFile {
    if ($ConfigPath) {
        if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
            throw "Config file not found: $ConfigPath"
        }
        return (Resolve-Path -LiteralPath $ConfigPath).Path
    }
    $saved = Get-SavedConfigPath
    if ($saved) { return $saved }
    return (Join-Path $Root 'config.yaml')
}

function Resolve-PythonExe {
    param([switch]$AllowInstall)
    if ($PythonPath) {
        if (-not (Test-Path -LiteralPath $PythonPath -PathType Leaf)) {
            throw "Python executable not found: $PythonPath"
        }
        return (Resolve-Path -LiteralPath $PythonPath).Path
    }
    $venvPython = Join-Path $Root '.venv\Scripts\python.exe'
    if (Test-Path -LiteralPath $venvPython -PathType Leaf) {
        return $venvPython
    }
    if (-not $AllowInstall) {
        throw 'Create .venv and install requirements-local.txt first (e.g. py -3.12 -m local.installer).'
    }
    Write-Host 'First run detected: creating .venv and installing dependencies...'
    $bootArgs = @()
    $bootCmd = $null
    if (Get-Command 'py' -ErrorAction SilentlyContinue) {
        $bootCmd = 'py'
        & py -3.12 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)" *> $null
        if ($LASTEXITCODE -eq 0) {
            $bootArgs = @('-3.12', '-m', 'local.installer')
        } else {
            $bootArgs = @('-3', '-m', 'local.installer')
        }
    } elseif (Get-Command 'python' -ErrorAction SilentlyContinue) {
        $bootCmd = 'python'
        $bootArgs = @('-m', 'local.installer')
    } else {
        throw 'Python 3.12+ not found. Please install Python 3.12 first.'
    }
    Push-Location $Root
    try {
        & $bootCmd @bootArgs
        if ($LASTEXITCODE -ne 0) {
            throw "Dependency installation failed (exit code $LASTEXITCODE)."
        }
    } finally {
        Pop-Location
    }
    if (-not (Test-Path -LiteralPath $venvPython -PathType Leaf)) {
        throw 'Virtual environment setup completed, but .venv\Scripts\python.exe was not found.'
    }
    return $venvPython
}

function Get-PythonW {
    param([string]$Exe)
    $dir = Split-Path -Parent $Exe
    $candidate = Join-Path $dir 'pythonw.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        return $candidate
    }
    return $Exe
}

function Get-EntryArguments {
    param([string]$CfgFile, [int]$TargetPort)
    $list = "`"$EntryScript`" -c `"$CfgFile`""
    if ($TargetPort -ne 8765) {
        $list += " --port $TargetPort"
    }
    $list += ' ui'
    return $list
}

function Stop-ConsoleProcesses {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and $task.State -eq 'Running') {
        Stop-ScheduledTask -InputObject $task -ErrorAction SilentlyContinue
    }
    $rootNorm = $Root.ToLowerInvariant()
    $procs = @(Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" -ErrorAction SilentlyContinue)
    $targets = New-Object System.Collections.Generic.HashSet[int]
    foreach ($p in $procs) {
        $cmd = [string]$p.CommandLine
        if (-not $cmd) { continue }
        $cmdLower = $cmd.ToLowerInvariant()
        $exeLower = ([string]$p.ExecutablePath).ToLowerInvariant()
        $isConsole = (($cmdLower -match '-m\s+paper_radar\b' -and $cmdLower -match '\bui\b') -or $cmdLower.Contains('run_console.py'))
        if ($isConsole -and ($exeLower.StartsWith($rootNorm) -or $cmdLower.Contains($rootNorm))) {
            [void]$targets.Add([int]$p.ProcessId)
        }
    }
    # Include venv redirector child processes whose ExecutablePath points to the base Python install.
    $added = $true
    while ($added) {
        $added = $false
        foreach ($p in $procs) {
            if (-not $targets.Contains([int]$p.ProcessId) -and $targets.Contains([int]$p.ParentProcessId)) {
                [void]$targets.Add([int]$p.ProcessId)
                $added = $true
            }
        }
    }
    foreach ($procId in $targets) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
    return $targets.Count
}

if ($Uninstall) {
    if ($Stop) {
        [void](Stop-ConsoleProcesses)
    }
    if (Test-Path -Path $RunKey) {
        Remove-ItemProperty -Path $RunKey -Name $TaskName -ErrorAction SilentlyContinue
    }
    $Task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($Task) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    }
    Write-Host "Removed autostart entry: $TaskName"
    return
}

if ($Stop) {
    $count = Stop-ConsoleProcesses
    Write-Host "Stopped $count Paper Radar console process(es)."
    return
}

if ($Install) {
    $Python = Resolve-PythonExe
    $PythonW = Get-PythonW -Exe $Python
    $CfgFile = Resolve-ConfigFile
    $ArgString = Get-EntryArguments -CfgFile $CfgFile -TargetPort $Port
    $RunCmd = "`"$PythonW`" $ArgString"
    if (-not (Test-Path -Path $RunKey)) {
        New-Item -Path $RunKey -Force | Out-Null
    }
    Set-ItemProperty -Path $RunKey -Name $TaskName -Value $RunCmd -Type String
    Write-Host "Registered current-user autostart '$TaskName' for config: $CfgFile"
    if (-not (Test-PaperRadarHealth -TargetPort $Port)) {
        Start-Process -FilePath $PythonW -ArgumentList $ArgString -WorkingDirectory $Root -WindowStyle Hidden | Out-Null
    }
    return
}

if ($Start) {
    $url = "http://127.0.0.1:$Port"
    try {
        if (Test-PaperRadarHealth -TargetPort $Port) {
            if (-not $Hidden) {
                Write-Host "Paper Radar console is already running at $url"
            }
            if (-not $NoBrowser) {
                Start-Process $url
            }
            return
        }
        $Python = Resolve-PythonExe -AllowInstall
        $CfgFile = Resolve-ConfigFile
        $ArgString = Get-EntryArguments -CfgFile $CfgFile -TargetPort $Port
        if ($Foreground) {
            Write-Host "Starting Paper Radar console at $url (config: $CfgFile)"
            Push-Location $Root
            try {
                & $Python -m paper_radar -c $CfgFile ui --port $Port
                exit $LASTEXITCODE
            } finally {
                Pop-Location
            }
        }
        $PythonW = Get-PythonW -Exe $Python
        $logFile = Join-Path (Split-Path -Parent $CfgFile) '.cache\windows\console.log'
        if (-not $Hidden) {
            Write-Host "Starting Paper Radar console in background ($url)..."
        }
        $proc = Start-Process -FilePath $PythonW -ArgumentList $ArgString -WorkingDirectory $Root -WindowStyle Hidden -PassThru
        $deadline = (Get-Date).AddSeconds(20)
        while ((Get-Date) -lt $deadline) {
            if (Test-PaperRadarHealth -TargetPort $Port) {
                if (-not $Hidden) {
                    Write-Host "Paper Radar console is ready: $url"
                }
                if (-not $NoBrowser) {
                    Start-Process $url
                }
                return
            }
            if ($proc.HasExited) {
                break
            }
            Start-Sleep -Milliseconds 400
        }
        $tail = ''
        if (Test-Path -LiteralPath $logFile -PathType Leaf) {
            $tail = (Get-Content -LiteralPath $logFile -Tail 20 -Encoding UTF8) -join "`r`n"
        }
        $msg = "Failed to detect Paper Radar console at $url."
        if ($tail) {
            $msg += "`r`n`r`nRecent log ($logFile):`r`n$tail"
        }
        if ($Hidden) {
            Show-ErrorDialog -Message $msg
        } else {
            Write-Host $msg -ForegroundColor Red
        }
        exit 1
    } catch {
        $errMsg = $_.Exception.Message
        if ($Hidden) {
            Show-ErrorDialog -Message "Paper Radar failed to start:`r`n`r`n$errMsg"
        } else {
            Write-Host "Paper Radar failed to start: $errMsg" -ForegroundColor Red
        }
        exit 1
    }
}

# Default: foreground mode (backwards compatible)
$Python = Resolve-PythonExe
$CfgFile = Resolve-ConfigFile
Push-Location $Root
try {
    & $Python -m paper_radar -c $CfgFile ui --port $Port
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
