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
    task XML, so the schema is PowerShell's problem rather than ours.

    Two things here are load-bearing for registering WITHOUT administrator
    rights, and both produce an opaque "Access is denied" (0x80070005) if got
    wrong:

      - The logon trigger is scoped to the current user. A bare
        -AtLogOn means "when ANY user logs on", which is an administrative
        act and is refused for a standard user.
      - No -Principal is passed. Supplying one with an explicit UserId also
        requires elevation. Omitting it registers for the current user, which
        is what we want anyway.

    Run once, from any normal PowerShell window. No administrator rights
    needed.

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

$action = New-ScheduledTaskAction -Execute $target -WorkingDirectory $repoRoot

# Scope the trigger to THIS user. A bare -AtLogOn registers "at any user's
# logon", which a standard user may not do - it fails with "Access is denied".
$me = "$env:USERDOMAIN\$env:USERNAME"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me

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
    Write-Host "'Access is denied' when registering a task usually means something"
    Write-Host "in it requires administrator rights - most often a logon trigger that"
    Write-Host "is not scoped to a single user, or an explicit principal. If you have"
    Write-Host "edited this script, check those first; otherwise try an elevated"
    Write-Host "PowerShell window."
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
