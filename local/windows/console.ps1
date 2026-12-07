param(
    [switch]$Install,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$TaskName = 'Paper Radar'
if ($Install -and $Uninstall) {
    throw 'Choose either -Install or -Uninstall.'
}
if ($Uninstall) {
    $Task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($Task) {
        Stop-ScheduledTask -InputObject $Task
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }
    return
}

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Python = Join-Path $Root '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $Python)) {
    throw 'Create .venv and install requirements-local.txt first.'
}

if ($Install) {
    $User = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($Existing -and $Existing.State -eq 'Running') {
        Stop-ScheduledTask -InputObject $Existing
    }
    $Action = New-ScheduledTaskAction -Execute (Join-Path $Root '.venv\Scripts\pythonw.exe') `
        -Argument '-m paper_radar ui' -WorkingDirectory $Root
    $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
    $Principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
    $Options = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
        -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger `
        -Principal $Principal -Settings $Options -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
} else {
    Push-Location $Root
    try {
        & $Python -m paper_radar ui
        exit $LASTEXITCODE
    } finally {
        Pop-Location
    }
}
