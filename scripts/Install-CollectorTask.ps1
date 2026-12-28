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

    Run once. Needs no administrator rights.

.PARAMETER TaskName
    Name to register. Default "SkyLink Collector".

.PARAMETER AtStartup
    Also trigger at system startup, not just at logon. This requires the task
    to run whether or not you are signed in, which Windows will prompt you to
    supply a password for. Omit it for the simpler logon-only trigger.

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
    [switch] $AtStartup,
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

$triggers = @(New-ScheduledTaskTrigger -AtLogOn)
if ($AtStartup) { $triggers += New-ScheduledTaskTrigger -AtStartup }

# LogonType Interactive keeps this password-free (the XML spelling is
# "InteractiveToken", but the cmdlet enum is "Interactive"). StartWhenAvailable
# catches up if the machine was asleep; the battery settings stop Windows
# pausing a laptop collector; PT0S removes the default 3-day execution limit,
# since the collector is meant to run indefinitely.
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" `
    -LogonType Interactive -RunLevel Limited

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -DontStopOnIdleEnd `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -RestartCount 99 `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers `
    -Principal $principal -Settings $settings -Force | Out-Null

Write-Host "Registered. Starting it now..."
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 3

$t = Get-ScheduledTask -TaskName $TaskName
$i = $t | Get-ScheduledTaskInfo
Write-Host ""
Write-Host ("  state       : {0}" -f $t.State)
Write-Host ("  last run    : {0}" -f $i.LastRunTime)
Write-Host ("  last result : {0}" -f $i.LastTaskResult)
Write-Host ""
Write-Host "The collector now starts at logon and restarts itself on failure."
Write-Host "  stop     : Stop-ScheduledTask  -TaskName '$TaskName'"
Write-Host "  start    : Start-ScheduledTask -TaskName '$TaskName'"
Write-Host "  remove   : powershell -ExecutionPolicy Bypass -File scripts\Install-CollectorTask.ps1 -Remove"
Write-Host ("  log      : {0}" -f (Join-Path $repoRoot 'backend\collector.log'))
Write-Host "  progress : cd backend; node progress.js"
