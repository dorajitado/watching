# Watching server agent installer (Windows). Served by the collector.
#
#   Install (administrator PowerShell):
#     $k = '<key>'; & ([scriptblock]::Create((iwr <collector>/install.ps1 -Headers @{'x-watching-key'=$k} -UseBasicParsing).Content)) -Key $k
#   Uninstall: same command with -Uninstall
#   No Node.js on the server: add -InstallNode (downloads Node.js from nodejs.org into the install folder; nothing is installed system-wide)
#
# Messages are kept in English so that they survive any console code page.
param(
  [string]$Key,
  [string]$Name = $env:COMPUTERNAME,
  [string]$Url = '__URL__',
  [string]$Dir = "$env:ProgramData\WatchingAgent",
  [switch]$AutoUpdate,   # replace the agent automatically when the collector has a newer one (default: off)
  [switch]$InstallNode,  # download Node.js into the install folder when it is missing or older than 20
  [string]$TaskName = 'WatchingAgent',
  [switch]$NoService,    # only download and write the config; do not register the startup task
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$Task = $TaskName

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
if (-not $NoService -and -not (Test-Admin)) { throw 'Run this in an administrator PowerShell (needed to register the startup task).' }
New-Item -ItemType Directory -Force $Dir | Out-Null

# Node.js: use the one on PATH, or one downloaded earlier into the install folder, or download it now (-InstallNode).
$own = Join-Path $Dir 'node\node.exe'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
$major = 0
if ($node) { $major = [int](& $node -p 'parseInt(process.versions.node)') }
if ($major -lt 20 -and (Test-Path $own)) { $node = $own; $major = [int](& $node -p 'parseInt(process.versions.node)') }
if ($major -lt 20) {
  if (-not $InstallNode) { throw 'Node.js 20 or later is required. Install it, or add -InstallNode to download it into the install folder.' }
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $base = 'https://nodejs.org/dist/latest-v22.x'
  $ProgressPreference = 'SilentlyContinue'
  try { $sums = (Invoke-WebRequest "$base/SHASUMS256.txt" -UseBasicParsing).Content } catch { throw 'Cannot reach nodejs.org. Install Node.js 20 or later yourself, then run this again.' }
  if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
  $line = ($sums -split "`n") | Where-Object { $_ -match "node-v[\d.]+-win-$arch\.zip\s*$" } | Select-Object -First 1
  if (-not $line) { throw "No Node.js build for Windows $arch was found on nodejs.org." }
  $sum, $file = ($line.Trim() -split '\s+')
  $zip = Join-Path $Dir 'node.zip'
  Write-Host "Downloading $file from nodejs.org ..."
  Invoke-WebRequest "$base/$file" -UseBasicParsing -OutFile $zip
  # The file must match the checksum nodejs.org publishes.
  if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $sum.ToUpper()) { Remove-Item -Force $zip; throw 'The downloaded Node.js file does not match its published checksum.' }
  $unz = Join-Path $Dir 'node.tmp'
  if (Test-Path $unz) { Remove-Item -Recurse -Force $unz }
  Expand-Archive $zip -DestinationPath $unz
  if (Test-Path (Join-Path $Dir 'node')) { Remove-Item -Recurse -Force (Join-Path $Dir 'node') }
  Move-Item (Get-ChildItem $unz -Directory | Select-Object -First 1).FullName (Join-Path $Dir 'node')
  Remove-Item -Recurse -Force $unz; Remove-Item -Force $zip
  $node = $own
  Write-Host "Node.js $(& $node -v) placed in $Dir\node"
}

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
  Write-Host "Downloaded to $Dir (startup task not registered). Start it with: & `"$node`" `"$agent`""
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
