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
$PrimaryModes = @($Install, $Uninstall, $Start) | Where-Object { $_ }
if ($PrimaryModes.Count -gt 1 -or ($Stop -and ($Install -or $Start))) {
    throw 'Choose only one of -Install, -Uninstall, -Start, or -Stop (only -Uninstall -Stop can be combined).'
}

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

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

function Get-TaskConfigPath {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) { return '' }
    $action = $task.Actions | Select-Object -First 1
    $taskArgs = [string]$action.Arguments
    $workDir = [string]$action.WorkingDirectory
    if ($taskArgs -match '(?:-c|--config)\s+"([^"]+)"') {
        $candidate = $Matches[1]
    } elseif ($taskArgs -match '(?:-c|--config)=("?)([^"\s]+)\1') {
        $candidate = $Matches[2]
    } elseif ($taskArgs -match '(?:-c|--config)\s+([^\s]+)') {
        $candidate = $Matches[1]
    } else {
        return ''
    }
    if (-not [System.IO.Path]::IsPathRooted($candidate) -and $workDir) {
        $candidate = Join-Path $workDir $candidate
    }
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        return (Resolve-Path -LiteralPath $candidate).Path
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
    $fromTask = Get-TaskConfigPath
    if ($fromTask) { return $fromTask }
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

function Get-LaunchArguments {
    param([string]$CfgFile, [int]$TargetPort)
    $list = "-m paper_radar -c `"$CfgFile`" ui"
    if ($TargetPort -ne 8765) {
        $list += " --port $TargetPort"
    }
    return $list
}

function Stop-ConsoleProcesses {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and $task.State -eq 'Running') {
        Stop-ScheduledTask -InputObject $task -ErrorAction SilentlyContinue
    }
    $rootNorm = $Root.ToLowerInvariant()
    $procs = Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" -ErrorAction SilentlyContinue
    $stopped = 0
    foreach ($p in $procs) {
        $cmd = [string]$p.CommandLine
        if (-not $cmd) { continue }
        $cmdLower = $cmd.ToLowerInvariant()
        if ($cmdLower -match '-m\s+paper_radar\b' -and $cmdLower -match '\bui\b') {
            $exeLower = ([string]$p.ExecutablePath).ToLowerInvariant()
            if ($exeLower.StartsWith($rootNorm) -or $cmdLower.Contains($rootNorm)) {
                Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
                $stopped++
            }
        }
    }
    return $stopped
}

if ($Uninstall) {
    $Task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($Task) {
        if ($Stop) {
            Stop-ScheduledTask -InputObject $Task -ErrorAction SilentlyContinue
        }
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Removed scheduled task: $TaskName"
    } else {
        Write-Host "Scheduled task not found: $TaskName"
    }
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
    $User = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($Existing -and $Existing.State -eq 'Running') {
        Stop-ScheduledTask -InputObject $Existing -ErrorAction SilentlyContinue
    }
    $ArgString = Get-LaunchArguments -CfgFile $CfgFile -TargetPort $Port
    $Action = New-ScheduledTaskAction -Execute $PythonW -Argument $ArgString -WorkingDirectory $Root
    $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
    $Principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
    $Options = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
        -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger `
        -Principal $Principal -Settings $Options -Force | Out-Null
    Write-Host "Registered scheduled task '$TaskName' for config: $CfgFile"
    if (-not (Test-PaperRadarHealth -TargetPort $Port)) {
        Start-ScheduledTask -TaskName $TaskName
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
        $ArgString = Get-LaunchArguments -CfgFile $CfgFile -TargetPort $Port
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
