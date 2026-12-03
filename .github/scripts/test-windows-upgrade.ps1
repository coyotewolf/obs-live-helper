$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Run only on the isolated CI runner' }

function Assert-Equal($actual, $expected, [string]$message) {
  if ($actual -ne $expected) { throw "$message (expected: $expected; actual: $actual)" }
}

function Invoke-Installer([string]$path) {
  $process = Start-Process -FilePath $path -ArgumentList @('/S', '/currentuser') -Wait -PassThru
  Assert-Equal $process.ExitCode 0 "Installer failed: $path"
}

function Get-AppRegistration {
  $roots = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKCU:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
  )
  $entries = @(foreach ($root in $roots) {
    if (Test-Path $root) {
      Get-ChildItem -LiteralPath $root | Get-ItemProperty |
        Where-Object { $_.DisplayName -match '^OBS Live Helper(?:$|\s)' -or $_.UninstallString -like '*OBS Live Helper*' }
    }
  })
  foreach ($entry in $entries) {
    Write-Host "Found registration: $($entry.DisplayName), $($entry.DisplayVersion), $($entry.UninstallString)"
  }
  Assert-Equal $entries.Count 1 'Expected exactly one OBS Live Helper installation'
  return $entries[0]
}

function Get-AppShortcuts([string]$exe) {
  $wsh = New-Object -ComObject WScript.Shell
  return @(foreach ($folder in @('DesktopDirectory', 'Programs')) {
    $root = [Environment]::GetFolderPath($folder)
    $links = @(Get-ChildItem -LiteralPath $root -Recurse -File -Filter 'OBS Live Helper.lnk')
    Assert-Equal $links.Count 1 "Expected one original shortcut in $folder"
    $link = $links[0].FullName
    Assert-Equal ($wsh.CreateShortcut($link).TargetPath) $exe "Shortcut target changed: $link"
    $link
  })
}

$install = Join-Path $env:LOCALAPPDATA 'Programs\OBS Live Helper'
$exe = Join-Path $install 'OBS Live Helper.exe'
$appRoot = Join-Path $install 'resources\app'
$profile = Join-Path $env:APPDATA 'OBS Live Helper'
if ((Test-Path $install) -or (Test-Path $profile)) {
  throw 'This integration test needs a clean, disposable Windows runner'
}

$old = Join-Path $env:RUNNER_TEMP 'OBS-Live-Helper-0.1.1.exe'
Invoke-WebRequest -Uri 'https://github.com/coyotewolf/obs-live-helper/releases/download/v0.1.1/OBS.Live.Helper.Setup.0.1.1.exe' -OutFile $old -TimeoutSec 120
Assert-Equal (Get-FileHash -LiteralPath $old -Algorithm SHA256).Hash '2b55ae26768c32090c9f0f22d65b7495fee4a312a53cb71b6ac14d0b312a1a6c' 'Previous released installer hash mismatch'
Invoke-Installer $old
Write-Host "Baseline executable exists at expected path: $(Test-Path -LiteralPath $exe)"
$baseline = Get-AppRegistration
$baselinePackage = Get-Content -LiteralPath (Join-Path $appRoot 'package.json') -Raw | ConvertFrom-Json
Assert-Equal $baselinePackage.version '0.1.1' 'Wrong installed baseline'
$shortcuts = Get-AppShortcuts $exe

$envFile = Join-Path $profile '.env'
$fixture = Join-Path $profile 'storage\upgrade-fixture.txt'
New-Item -ItemType Directory -Path (Split-Path $fixture) -Force | Out-Null
Set-Content -LiteralPath $envFile -Value @('ENABLE_PUBLIC_TUNNEL=false', '# OBS upgrade fixture')
Set-Content -LiteralPath $fixture -Value 'Existing user data'
$settingsHash = (Get-FileHash -LiteralPath $envFile).Hash
$dataHash = (Get-FileHash -LiteralPath $fixture).Hash

$installer = @(Get-ChildItem -LiteralPath 'dist' -Filter '*.exe' -File)
Assert-Equal $installer.Count 1 'Expected exactly one Windows installer'
Invoke-Installer $installer[0].FullName
$updated = Get-AppRegistration
Assert-Equal $updated.PSPath $baseline.PSPath 'Uninstall registration changed'
Assert-Equal $updated.UninstallString $baseline.UninstallString 'Uninstall path or install scope changed'
$package = Get-Content -LiteralPath (Join-Path $appRoot 'package.json') -Raw | ConvertFrom-Json
$source = Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json
Assert-Equal $package.version $source.version 'New version is not installed'
Assert-Equal $updated.DisplayVersion $source.version 'New version was not registered'
Assert-Equal ((Get-AppShortcuts $exe) -join ';') ($shortcuts -join ';') 'Shortcut locations changed'
Assert-Equal (Get-FileHash -LiteralPath $envFile).Hash $settingsHash 'Existing settings changed during setup'
Assert-Equal (Get-FileHash -LiteralPath $fixture).Hash $dataHash 'Existing user data changed during setup'

$crossSpawn = Join-Path $appRoot 'node_modules\cross-spawn'
$version = (Get-Content -LiteralPath (Join-Path $crossSpawn 'package.json') -Raw | ConvertFrom-Json).version
Assert-Equal $version $source.overrides.'cross-spawn' 'Wrong packaged cross-spawn'
if (Test-Path (Join-Path $appRoot 'node_modules\tar')) { throw 'Build-only tar is bundled in the app' }
node -e "const assert=require('node:assert/strict');const spawn=require(process.argv[1]);const r=spawn.sync(process.execPath,['--version'],{encoding:'utf8'});assert.equal(r.status,0);assert.match(r.stdout,/^v[0-9]/);" "$crossSpawn"
if ($LASTEXITCODE -ne 0) { throw 'Installed cross-spawn normal operation failed' }

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
try { $env:PORT = [string]$listener.LocalEndpoint.Port } finally { $listener.Stop() }
$env:ENABLE_PUBLIC_TUNNEL = 'false'
$app = Start-Process -FilePath $exe -WindowStyle Hidden -PassThru
try {
  $ready = $false
  for ($i = 0; $i -lt 30; $i++) {
    $app.Refresh()
    if ($app.HasExited) { throw "Installed app exited before dashboard startup ($($app.ExitCode))" }
    try {
      $response = Invoke-WebRequest -Uri "http://127.0.0.1:$env:PORT/html/dashboard.html" -TimeoutSec 2
      if ($response.StatusCode -eq 200 -and $response.Content -match '<html') {
        $ready = $true
        break
      }
    } catch {}
    Start-Sleep -Seconds 1
  }
  if (-not $ready) { throw 'Installed app did not serve its dashboard' }
  Assert-Equal (Get-FileHash -LiteralPath $envFile).Hash $settingsHash 'Existing settings changed on launch'
  Assert-Equal (Get-FileHash -LiteralPath $fixture).Hash $dataHash 'Existing user data changed on launch'
} finally {
  $app.Refresh()
  if (-not $app.HasExited) { taskkill.exe /PID $app.Id /T /F | Out-Null }
}

$sha256 = (Get-FileHash -LiteralPath $installer[0].FullName -Algorithm SHA256).Hash
Write-Host "Installer SHA-256: $sha256"
Set-Content -LiteralPath (Join-Path 'dist' 'SHA256.txt') -Value "$sha256  $($installer[0].Name)"
Write-Host "Upgrade 0.1.1 -> $($source.version) verified: one installation, original shortcuts and data, dashboard reachable."
