# Watching server agent installer (Windows). Served by the collector.
#
#   Install (administrator PowerShell):
#     $k = '<key>'; & ([scriptblock]::Create((iwr <collector>/install.ps1 -Headers @{'x-watching-key'=$k} -UseBasicParsing).Content)) -Key $k
#   Uninstall: same command with -Uninstall
#
# Messages are kept in English so that they survive any console code page.
param(
  [string]$Key,
  [string]$Name = $env:COMPUTERNAME,
  [string]$Url = '__URL__',
  [string]$Dir = "$env:ProgramData\WatchingAgent",
  [switch]$AutoUpdate,   # replace the agent automatically when the collector has a newer one (default: off)
  [switch]$NoService,    # only download and write the config; do not register the startup task
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$Task = 'WatchingAgent'

function Test-Admin {
  ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $Task -Confirm:$false
  }
  if (Test-Path $Dir) { Remove-Item -Recurse -Force $Dir }
  Write-Host 'Watching agent removed.'
  return
}

if (-not $Key) { throw 'Missing -Key <project key>.' }
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Node.js 20 or later is required. Install it first, then run this again.' }
$major = [int](& $node -p 'parseInt(process.versions.node)')
if ($major -lt 20) { throw "Node.js 20 or later is required (found $major)." }
if (-not $NoService -and -not (Test-Admin)) { throw 'Run this in an administrator PowerShell (needed to register the startup task).' }

New-Item -ItemType Directory -Force $Dir | Out-Null
$tmp = Join-Path $Dir 'server-agent.new.js'
$agent = Join-Path $Dir 'server-agent.js'
Invoke-WebRequest "$Url/install/server-agent.js" -Headers @{ 'x-watching-key' = $Key } -UseBasicParsing -OutFile $tmp
& $node --check $tmp
if ($LASTEXITCODE -ne 0) { throw 'The downloaded agent file is not valid.' }
Move-Item -Force $tmp $agent

# Config file (contains the key). Written without a byte-order mark.
$conf = [ordered]@{ collector = $Url; key = $Key; name = $Name; autoUpdate = [bool]$AutoUpdate } | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $Dir 'watching.conf'), $conf, (New-Object Text.UTF8Encoding $false))

if ($NoService) {
  Write-Host "Downloaded to $Dir (startup task not registered). Start it with: node `"$agent`""
  return
}

# Runs at boot as SYSTEM and is restarted if it stops.
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$agent`"" -WorkingDirectory $Dir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $Task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName $Task
Write-Host "Installed: startup task '$Task' is running. Server name '$Name' reports to $Url and will appear in the dashboard shortly."
