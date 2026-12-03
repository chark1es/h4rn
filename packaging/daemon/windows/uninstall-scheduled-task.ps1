<#
.SYNOPSIS
  Remove the rein scheduled task. The data directory is left untouched.

.DESCRIPTION
  Removes this account's task and the tasks older releases may have
  registered (h4rn 1.x's `h4rn-<user>` and the machine-wide `h4rn` before it,
  passed comma-separated in -LegacyTaskName). All are removed even when only
  one of them exists.
#>
[CmdletBinding()]
param(
  [string]$TaskName = "rein",
  [string]$LegacyTaskName = "h4rn"
)

$ErrorActionPreference = "Stop"

$targets = @($TaskName) + @($LegacyTaskName -split ',' | ForEach-Object { $_.Trim() }) |
  Where-Object { $_ } |
  Select-Object -Unique
$removed = @()
foreach ($name in $targets) {
  if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
    $removed += $name
  }
}

if ($removed.Count -eq 0) {
  Write-Host "Scheduled task $TaskName is not installed"
  exit 0
}

Write-Host ("Removed scheduled task(s): " + ($removed -join ", "))
