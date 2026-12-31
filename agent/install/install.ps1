# Watching server agent installer (Windows). Served by the collector.
#
#   Install (administrator PowerShell):
#     $k = '<key>'; & ([scriptblock]::Create((iwr <collector>/install.ps1 -Headers @{'x-watching-key'=$k} -UseBasicParsing).Content)) -Key $k
#   Uninstall: same command with -Uninstall
#   No Node.js on the server: add -InstallNode (downloads Node.js from nodejs.org into the install folder; nothing is installed system-wide)
#   Running it again (update, new key): settings added to watching.conf by hand (logs, disks, dbs, ca ...) are kept.
#     The server name and auto-update setting are kept too unless -Name / -AutoUpdate (or -AutoUpdate:$false) is given.
#
# The database and network-device monitors are installed the same way (each one is its own startup task):
#     -Db 'name=postgres://user:password@host:5432/dbname'   add a database (repeat, or run again later, to add more)
#     -Snmp 'name=address@community'                          add a network device
#     -Role db -Remove name                                   remove one of them;  -Role db -Uninstall removes the whole monitor
#
# The agent runs as SYSTEM, so the install folder is locked: only SYSTEM and Administrators can write to it.
#
# Messages are kept in English so that they survive any console code page.
param(
  [string]$Key,
  [string]$Name = $env:COMPUTERNAME,
  [string]$Url = '__URL__',
  [string]$Dir,          # default: %ProgramData%\WatchingAgent (WatchingDb, WatchingSnmp for the monitors)
  [string[]]$Db,
  [string[]]$Snmp,
  [ValidateSet('server', 'db', 'snmp')][string]$Role = 'server',
  [string]$Remove,       # with -Role db or snmp: the name to take off the list
  [switch]$AutoUpdate,   # replace the agent automatically when the collector has a newer one (default: off)
  [switch]$InstallNode,  # download Node.js into the install folder when it is missing or older than 20
  [string]$TaskName,
  [switch]$NoService,    # only download and write the config; do not register the startup task
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
if ($Db) { $Role = 'db' } elseif ($Snmp) { $Role = 'snmp' }
$Kind = @{
  server = @{ Task = 'WatchingAgent'; File = 'server-agent.js'; Label = 'Watching agent' }
  db     = @{ Task = 'WatchingDb'; File = 'db-agent.js'; Label = 'Watching database monitor' }
  snmp   = @{ Task = 'WatchingSnmp'; File = 'snmp-agent.js'; Label = 'Watching network device monitor' }
}[$Role]
if (-not $TaskName) { $TaskName = $Kind.Task }
if (-not $Dir) { $Dir = Join-Path $env:ProgramData $Kind.Task }
$Task = $TaskName
$List = @($Db) + @($Snmp) | Where-Object { $_ }
$Packages = @()
if ($List -match '=postgres') { $Packages += 'pg@8' }
if ($List -match '=(mysql|mariadb):') { $Packages += 'mysql2@3' }
if ($List -match '=oracle:') { $Packages += 'oracledb@6' }
if ($List -match '=(mssql|sqlserver):') { $Packages += 'tedious@19' }

function Test-Admin {
  ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# ---------- Install folder permissions ----------
# The agent runs as SYSTEM. By default every user can create files under ProgramData, and a file planted next to the agent
# (a fake program, a changed agent file or config) would then run or be used with SYSTEM rights.
# Accounts are named by SID because their display names differ by Windows language: SYSTEM, Administrators, Users.
$SidSystem = 'S-1-5-18'
$SidAdmins = 'S-1-5-32-544'
$SidUsers = 'S-1-5-32-545'
$Icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'

# Items in the folder (and the folder itself) that were created by someone other than SYSTEM, Administrators,
# Windows itself, or the administrator running this installer.
function Find-ForeignItems([string]$Path) {
  $trusted = @($SidSystem, $SidAdmins, 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
  $items = @(Get-Item -LiteralPath $Path -Force) + @(Get-ChildItem -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue)
  foreach ($i in $items) {
    $owner = (Get-Acl -LiteralPath $i.FullName).GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($trusted -notcontains $owner) { $i.FullName }
  }
}

# Accounts other than SYSTEM and Administrators that are allowed to change the given file or folder.
function Find-OtherWriters([string]$Path) {
  $write = [int][Security.AccessControl.FileSystemRights]'WriteData, AppendData, WriteExtendedAttributes, WriteAttributes, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
  $generic = 0x40000000 -bor 0x10000000  # GENERIC_WRITE, GENERIC_ALL
  foreach ($r in (Get-Acl -LiteralPath $Path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($r.AccessControlType -ne 'Allow') { continue }
    if (@($SidSystem, $SidAdmins) -contains $r.IdentityReference.Value) { continue }
    $bits = [int]$r.FileSystemRights
    if (($bits -band $write) -or ($bits -band $generic)) { $r.IdentityReference.Value }
  }
}

function Invoke-Icacls([string[]]$IcaclsArgs) {
  $ErrorActionPreference = 'Continue'  # icacls writes its errors to stderr; the exit code decides
  $out = & $Icacls @IcaclsArgs 2>&1
  if ($LASTEXITCODE -ne 0) { throw "Could not lock the install folder (icacls $($IcaclsArgs -join ' ')): $(($out | Out-String).Trim())" }
}

# Only SYSTEM and Administrators may write; other users may read and run. Throws when that cannot be guaranteed.
function Protect-InstallDir([string]$Path) {
  Invoke-Icacls @($Path, '/setowner', "*$SidAdmins", '/T', '/Q')
  # The folder stops inheriting from ProgramData (that is where "users may create files" comes from) and gets its own list.
  Invoke-Icacls @($Path, '/inheritance:r', '/grant:r', "*${SidSystem}:(OI)(CI)F", "*${SidAdmins}:(OI)(CI)F", "*${SidUsers}:(OI)(CI)RX", '/Q')
  # Everything inside follows the folder: permissions given to single files earlier are dropped.
  if (@(Get-ChildItem -LiteralPath $Path -Force).Count) { Invoke-Icacls @((Join-Path $Path '*'), '/reset', '/T', '/Q') }
  $bad = @()
  foreach ($i in @(Get-Item -LiteralPath $Path -Force) + @(Get-ChildItem -LiteralPath $Path -Recurse -Force)) {
    $who = @(Find-OtherWriters $i.FullName)
    if ($who.Count) { $bad += "$($i.FullName) [$(($who | Select-Object -Unique) -join ', ')]" }
  }
  if ($bad.Count) { throw "The install folder is still writable by accounts other than SYSTEM and Administrators. Fix its permissions or remove the folder, then run this again:`n  $(($bad | Select-Object -First 10) -join "`n  ")" }
}

# The config file holds the project key: other users must not read it.
function Protect-ConfigFile([string]$Path) {
  Invoke-Icacls @($Path, '/inheritance:r', '/grant:r', "*${SidSystem}:F", "*${SidAdmins}:F", '/Q')
}

# ---------- Config file ----------
# Run by Node.js (it is there anyway) so that everything an administrator added by hand survives exactly as written.
# Values come in through environment variables; the result is one line of JSON (non-ASCII escaped, so that
# a Korean server name survives the console code page). Keep this script ASCII-only.
$MergeConfJs = @'
const fs = require("fs"), e = process.env, f = e.W_FILE;
let old = null, bad = false;
try { old = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "")); } catch (x) { bad = fs.existsSync(f); }
if (old !== null && (typeof old !== "object" || Array.isArray(old))) { bad = true; old = null; }
if (bad) fs.copyFileSync(f, f + ".bad");
const conf = Object.assign({}, old || {});
conf.collector = e.W_URL;
conf.key = e.W_KEY;
if (e.W_NAME_SET === "1" || typeof conf.name !== "string" || !conf.name) conf.name = e.W_NAME;
if (e.W_AUTO_SET === "1" || typeof conf.autoUpdate !== "boolean") conf.autoUpdate = e.W_AUTO === "true";
if (/^[A-Za-z0-9+\/=]{40,}$/.test(e.W_UPDATE_KEY || "")) conf.updateKey = e.W_UPDATE_KEY;
const listKey = { db: "dbs", snmp: "snmp" }[e.W_ROLE], nameOf = (v) => String(v).split("=")[0].trim();
if (listKey) {
  delete conf.autoUpdate; delete conf.name; delete conf.updateKey;
  const list = Array.isArray(conf[listKey]) ? conf[listKey] : [];
  for (const one of (e.W_LIST || "").split("\n").map((v) => v.trim()).filter(Boolean)) {
    if (one.indexOf("=") < 1) { console.log(JSON.stringify({ error: "Expected name=address: " + one.replace(/:[^:@/]*@/, ":***@") })); process.exit(0); }
    const at = list.findIndex((v) => nameOf(v) === nameOf(one));
    if (at >= 0) list[at] = one; else list.push(one);
  }
  if (e.W_REMOVE) { const at = list.findIndex((v) => nameOf(v) === e.W_REMOVE); if (at < 0) { console.log(JSON.stringify({ error: "Not on the list: " + e.W_REMOVE })); process.exit(0); } list.splice(at, 1); }
  conf[listKey] = list;
}
fs.writeFileSync(f, JSON.stringify(conf, null, 2) + "\n");
const kept = Object.keys(conf).filter((k) => ["collector", "key", "name", "autoUpdate", "updateKey", "updateAt", "dbs", "snmp"].indexOf(k) < 0);
const ascii = (t) => t.replace(/[\u0080-\uffff]/g, (c) => "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4));
console.log(ascii(JSON.stringify({ bad: bad, existed: !!old, kept: kept, name: listKey ? conf[listKey].map(nameOf).join(", ") : conf.name, autoUpdate: conf.autoUpdate })));
'@

function Merge-Conf([string]$Node, [string]$File, [string]$Url, [string]$Key, [string]$Name, [bool]$NameSet, [bool]$Auto, [bool]$AutoSet) {
  $env:W_FILE = $File; $env:W_URL = $Url; $env:W_KEY = $Key; $env:W_NAME = $Name
  $env:W_NAME_SET = if ($NameSet) { '1' } else { '0' }
  $env:W_AUTO = if ($Auto) { 'true' } else { 'false' }
  $env:W_AUTO_SET = if ($AutoSet) { '1' } else { '0' }
  $env:W_UPDATE_KEY = '__UPDATE_KEY__' # public key that proves an auto-update really came from this collector
  $env:W_ROLE = $Role; $env:W_LIST = $List -join "`n"; $env:W_REMOVE = $Remove
  try {
    $out = $MergeConfJs | & $Node -
    if ($LASTEXITCODE -ne 0) { throw 'Could not write watching.conf.' }
    $r = (($out | Out-String).Trim() | ConvertFrom-Json)
    if ($r.error) { throw $r.error }
    return $r
  } finally {
    foreach ($n in 'W_FILE', 'W_URL', 'W_KEY', 'W_NAME', 'W_NAME_SET', 'W_AUTO', 'W_AUTO_SET', 'W_UPDATE_KEY', 'W_ROLE', 'W_LIST', 'W_REMOVE') { Remove-Item "Env:$n" -ErrorAction SilentlyContinue }
  }
}

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $Task -Confirm:$false
  }
  # Only what this script put there is removed: with -Dir the folder may hold other files.
  if (Test-Path -LiteralPath $Dir) {
    foreach ($f in 'node', 'node.tmp', 'node_modules', 'node.zip', 'package.json', 'package-lock.json', 'agent.new.js', 'agent.log', 'watching.conf', 'watching.conf.bad', $Kind.File, "$($Kind.File).bak", "$($Kind.File).new") {
      $p = Join-Path $Dir $f
      if (Test-Path -LiteralPath $p) { Remove-Item -Recurse -Force -LiteralPath $p }
    }
    if (@(Get-ChildItem -Force -LiteralPath $Dir).Count) { Write-Host "$Dir holds files this script did not create, so the folder was kept." }
    else { Remove-Item -Force -LiteralPath $Dir }
  }
  Write-Host "$($Kind.Label) removed."
  return
}

if (-not $Key) { throw 'Missing -Key <project key>.' }
if ($Role -ne 'server' -and -not $List -and -not $Remove -and -not (Test-Path -LiteralPath (Join-Path $Dir 'watching.conf'))) { throw "Say what to monitor: -Db 'name=postgres://user:password@host:5432/dbname' or -Snmp 'name=address@community'." }
if (-not $NoService -and -not (Test-Admin)) { throw 'Run this in an administrator PowerShell (needed to register the startup task).' }
$admin = Test-Admin
if ($admin -and (Test-Path -LiteralPath $Dir)) {
  # A folder that is already there may hold files a normal user planted (ProgramData lets every user create folders).
  $foreign = @(Find-ForeignItems $Dir)
  if ($foreign.Count) { throw "The install folder $Dir already exists and holds items that were not created by an administrator. They would be used with SYSTEM rights. Check and remove them (or the whole folder), then run this again:`n  $(($foreign | Select-Object -First 10) -join "`n  ")" }
}
New-Item -ItemType Directory -Force $Dir | Out-Null
if ($admin) {
  Protect-InstallDir $Dir
  Write-Host "Install folder locked: only SYSTEM and Administrators can change files in $Dir"
} else {
  Write-Host "Not an administrator: the permissions of $Dir were left as they are. Do not run the agent from it as SYSTEM or as a service."
}

# Node.js: use the one on PATH, or one downloaded earlier into the install folder, or download it now (-InstallNode).
$own = Join-Path $Dir 'node\node.exe'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
$major = 0
if ($node) { $major = [int](& $node -p 'parseInt(process.versions.node)') }
# The database drivers come from npm, which must sit next to Node.js.
if ($Packages -and $node -and -not (Test-Path (Join-Path (Split-Path $node) 'npm.cmd'))) { $major = 0 }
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

$tmp = Join-Path $Dir 'agent.new.js'
$agent = Join-Path $Dir $Kind.File
Invoke-WebRequest "$Url/install/$($Kind.File)" -Headers @{ 'x-watching-key' = $Key } -UseBasicParsing -OutFile $tmp
& $node --check $tmp
if ($LASTEXITCODE -ne 0) { throw 'The downloaded agent file is not valid.' }
Move-Item -Force $tmp $agent
if ($Packages) {
  Write-Host "Downloading database driver: $($Packages -join ', ')"
  $old = $env:Path
  $env:Path = "$(Split-Path $node);$old"
  try {
    $ErrorActionPreference = 'Continue'  # npm writes notices to stderr; the exit code decides
    $out = & (Join-Path (Split-Path $node) 'npm.cmd') install --prefix $Dir --no-audit --no-fund --omit=dev --loglevel=error --no-update-notifier @Packages 2>&1
    $code = $LASTEXITCODE
  } finally { $env:Path = $old; $ErrorActionPreference = 'Stop' }
  if ($code -ne 0) { throw "Could not download the database driver. Check that this computer can reach registry.npmjs.org.`n$(($out | Out-String).Trim())" }
}

# Config file (contains the key). Written without a byte-order mark. An existing file is updated, not replaced.
$confFile = Join-Path $Dir 'watching.conf'
$peers = '__PEERS__' # standby collector address (filled in only when there is one)
$allUrls = if ($peers -like 'http*') { "$Url,$peers" } else { $Url }
$c = Merge-Conf $node $confFile $allUrls $Key $Name $PSBoundParameters.ContainsKey('Name') ([bool]$AutoUpdate) $PSBoundParameters.ContainsKey('AutoUpdate')
if ($admin) { Protect-ConfigFile $confFile }
$Name = $c.name
if ($c.bad) { Write-Host "The existing watching.conf could not be read as JSON. It was saved as watching.conf.bad and a new one was written." }
elseif ($c.existed -and $Role -eq 'server') {
  Write-Host "Existing watching.conf updated (collector address and key). Server name: '$($c.name)', auto-update: $($c.autoUpdate)."
  if (@($c.kept).Count) { Write-Host "Kept your other settings: $(@($c.kept) -join ', ')" }
}

if ($Role -ne 'server' -and -not $Name) {
  if ($admin -and (Get-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue)) { Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $Task -Confirm:$false }
  Write-Host "Nothing is left to monitor, so the task was stopped. To remove everything, run this with -Role $Role -Uninstall."
  return
}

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
if ($Role -eq 'server') { Write-Host "Installed: startup task '$Task' is running. Server name '$Name' reports to $Url and will appear in the dashboard shortly." }
else { Write-Host "Installed: startup task '$Task' is running and starts again after a reboot. Monitoring: $Name  ->  $Url (it will appear in the dashboard shortly)." }
