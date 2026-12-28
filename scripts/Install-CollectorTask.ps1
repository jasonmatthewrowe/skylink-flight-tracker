<#
.SYNOPSIS
    Registers the SkyLink collector as a Windows Scheduled Task.

.DESCRIPTION
    The collector has twice died silently because it ran in a cmd window that
    had to stay open. Closing that window - or anything killing the process
    tree - ended collection with no restart, and before the logging fix, with
    no evidence of what happened.

    A scheduled task fixes that properly: it survives the window being closed,
    restarts itself on failure, and starts again at logon after a reboot.

    The task is built with the ScheduledTasks cmdlets rather than hand-written
    task XML, so the schema is PowerShell's problem rather than ours. No
    -Principal is passed: supplying one with an explicit UserId makes
    Register-ScheduledTask return "Access is denied" (0x80070005) unless the
    session is elevated. Omitting it registers the task for the current user,
    which is what we want anyway.

    Run once, from a normal PowerShell window. Needs no administrator rights,
    but DOES need to run outside a sandboxed/automated shell - creating a
    scheduled task is a system write that such shells block.

.PARAMETER TaskName
    Name to register. Default "SkyLink Collector".

.PARAMETER Remove
    Unregister the task instead of creating it.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\Install-CollectorTask.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\Install-CollectorTask.ps1 -Remove
#>
[CmdletBinding()]
param(
    [string] $TaskName = 'SkyLink Collector',
    [switch] $Remove
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$target   = Join-Path $repoRoot 'collect.bat'

if ($Remove) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Removed scheduled task '$TaskName'."
    } else {
        Write-Host "No scheduled task named '$TaskName' to remove."
    }
    return
}

if (-not (Test-Path $target)) {
    throw "collect.bat not found at '$target'. Run this from the repo's scripts\ folder."
}

Write-Host "Registering '$TaskName'"
Write-Host "  runs : $target"
Write-Host "  in   : $repoRoot"
Write-Host ""

$action  = New-ScheduledTaskAction -Execute $target -WorkingDirectory $repoRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn

# StartWhenAvailable catches up a trigger missed while the machine was asleep.
# The battery switches stop Windows pausing the collector on a laptop.
# ExecutionTimeLimit Zero removes the default 3-day cap; this runs indefinitely.
# RestartInterval/RestartCount are the point of the exercise: if the collector
# process dies, Task Scheduler brings it back a minute later.
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -DontStopOnIdleEnd `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -RestartCount 99 `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

try {
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
        -Settings $settings -Description 'SkyLink SWIM sector observatory collector.' `
        -Force | Out-Null
} catch {
    Write-Host ""
    Write-Host "Could not register the task: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host ""
    Write-Host "'Access is denied' here usually means this shell cannot make system"
    Write-Host "changes - sandboxed or automated shells block creating scheduled tasks."
    Write-Host "Run this script from a normal PowerShell window instead."
    exit 1
}

Write-Host "Registered. Starting it now..."
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 4

$t = Get-ScheduledTask -TaskName $TaskName
$i = $t | Get-ScheduledTaskInfo
Write-Host ""
Write-Host ("  state       : {0}" -f $t.State)
Write-Host ("  last run    : {0}" -f $i.LastRunTime)
Write-Host ("  last result : {0}  (0 = OK)" -f $i.LastTaskResult)
Write-Host ""
if ($t.State -eq 'Running') {
    Write-Host "Collector is running. It now starts at logon and restarts on failure."
} else {
    Write-Host "Task registered but not in the Running state - check the log below."
}
Write-Host "  stop     : Stop-ScheduledTask  -TaskName '$TaskName'"
Write-Host "  start    : Start-ScheduledTask -TaskName '$TaskName'"
Write-Host "  remove   : powershell -ExecutionPolicy Bypass -File scripts\Install-CollectorTask.ps1 -Remove"
Write-Host ("  log      : {0}" -f (Join-Path $repoRoot 'backend\collector.log'))
Write-Host "  progress : cd backend; node progress.js"
