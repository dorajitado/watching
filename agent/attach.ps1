# Watching: connect an application (Windows). Served by the collector. No administrator rights needed.
#
#   Prepare (PowerShell, in the application folder):
#     & ([scriptblock]::Create((iwr <collector>/attach.ps1 -Headers @{'x-watching-key'='<key>'} -UseBasicParsing).Content)) -Name <name>
#   Run:
#     .\watching\run <your usual command>        e.g. .\watching\run java -jar app.jar
#
# It creates a "watching" folder with the agent files and a launcher (run.cmd). Your application files are not touched.
# To remove: delete the "watching" folder and start the application with its usual command again.
#
# Messages are kept in English so that they survive any console code page.
param(
  [string]$Name,
  [string]$Key = '__KEY__',
  [string]$Url = '__URL__',
  [string]$Dir = 'watching',
  [string]$Ca
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($Key -like '__*') { $Key = '' }
$Url = $Url.TrimEnd('/')
$peers = '__PEERS__' # standby collector address (filled in only when there is one)
$allUrls = if ($peers -like 'http*') { "$Url,$peers" } else { $Url }
if (-not $Name) { throw 'A name is required: add -Name <name> (for example -Name order-api).' }
if ($Name -match '[\s"''`$%&|<>^!()=;,\\]') { throw "The name must not contain spaces, quotes or any of `$ % & | < > ^ ! ( ) = ; , \ : $Name" }
if ($Ca -and -not (Test-Path -LiteralPath $Ca)) { throw "Certificate file not found: $Ca" }

# cmd.exe reads .cmd files with the console (OEM) code page
$oem = [Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
if ($oem.GetString($oem.GetBytes($Name)) -ne $Name) { throw "This Windows cannot write the name in a .cmd file. Use letters of the system language or English: $Name" }

$full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Dir)
New-Item -ItemType Directory -Force -Path (Join-Path $full 'auto'), (Join-Path $full 'vendor') | Out-Null
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$files = @(
  @('auto.js', 'auto.js'), @('tracer.js', 'tracer.js'), @('methods.js', 'methods.js'), @('reqinfo.js', 'reqinfo.js'), @('mq.js', 'mq.js'), @('vendor/acorn.js', 'vendor\acorn.js'), @('watching-agent.jar', 'watching-agent.jar'),
  @('python/watching_agent.py', 'watching_agent.py'), @('python/watching_run.py', 'watching_run.py'), @('python/sitecustomize.py', 'auto\sitecustomize.py')
)
foreach ($f in $files) {
  $to = Join-Path $full $f[1]
  try { Invoke-WebRequest "$Url/install/$($f[0])" -Headers @{ 'x-watching-key' = $Key } -UseBasicParsing -OutFile "$to.new" }
  catch { throw "Could not download $Url/install/$($f[0]) - check the collector address and the key. $($_.Exception.Message)" }
  try { Move-Item -LiteralPath "$to.new" -Destination $to -Force }
  catch { throw "Could not replace $to - stop the application that is using it and try again." }
}
if ($Ca) { Copy-Item -LiteralPath $Ca -Destination (Join-Path $full 'ca.pem') -Force }
# Keep this folder (it holds the project key) out of git
[IO.File]::WriteAllText((Join-Path $full '.gitignore'), "*`n")

# env.cmd sets the variables; run.cmd uses it. Tomcat: put  call C:\path\watching\env.cmd  in bin\setenv.bat
# A value that is already set in the environment wins.
$envCmd = @"
@echo off
if not defined WATCHING_APP set "WATCHING_APP=$Name"
if not defined WATCHING_URL set "WATCHING_URL=$allUrls"
if not defined WATCHING_KEY set "WATCHING_KEY=$Key"
if exist "%~dp0ca.pem" if not defined WATCHING_CA set "WATCHING_CA=%~dp0ca.pem"
if defined WATCHING_CA if not defined NODE_EXTRA_CA_CERTS set "NODE_EXTRA_CA_CERTS=%WATCHING_CA%"
set "W_DIR=%~dp0"
set "PYTHONPATH=%W_DIR%auto;%PYTHONPATH%"
set "W_DIR=%W_DIR:\=/%"
set NODE_OPTIONS=--require "%W_DIR%auto.js" %NODE_OPTIONS%
set JAVA_TOOL_OPTIONS=-javaagent:"%W_DIR%watching-agent.jar" %JAVA_TOOL_OPTIONS%
set "W_DIR="
"@
$runCmd = @"
@echo off
rem Put this in front of your usual command:  .\watching\run java -jar app.jar
if "%~1"=="" (
  echo Put your usual command after it, for example:
  echo   .\watching\run java -jar app.jar
  echo   .\watching\run npm start
  exit /b 1
)
setlocal
call "%~dp0env.cmd"
%*
"@
foreach ($p in @(@('env.cmd', $envCmd), @('run.cmd', $runCmd))) {
  [IO.File]::WriteAllText((Join-Path $full $p[0]), (($p[1] -replace "`r`n", "`n") -replace "`n", "`r`n") + "`r`n", $oem)
}

$here = (Get-Location).ProviderPath
$show = if ($full -eq (Join-Path $here 'watching')) { '.\watching\run' } else { "& '" + (Join-Path $full 'run.cmd') + "'" }
Write-Host ''
Write-Host "Ready. Name: $Name  Folder: $full"
Write-Host ''
Write-Host "Now start your application again with $show in front of your usual command:"
Write-Host "  $show java -jar app.jar"
Write-Host "  $show npm start"
Write-Host "  $show python app.py"
Write-Host ''
Write-Host 'When it is connected, the application log shows a line starting with [watching].'
