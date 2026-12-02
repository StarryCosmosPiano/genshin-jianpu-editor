[CmdletBinding(DefaultParameterSetName='Installer')]
param(
  [Parameter(Mandatory, ParameterSetName='Installer')][string]$Installer,
  [Parameter(Mandatory, ParameterSetName='Portable')][string]$PortableZip,
  [switch]$OpenDefaultBrowser
)
$ErrorActionPreference = 'Stop'
$portable = $PSCmdlet.ParameterSetName -eq 'Portable'
if ($portable) { $archivePath = (Resolve-Path -LiteralPath $PortableZip).Path }
else { $installerPath = (Resolve-Path -LiteralPath $Installer).Path }
$registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\YuanqinEditorLite'
$linkName = '原琴助手编辑器 · 浏览器轻量版.lnk'
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) $linkName
$desktopLink = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) $linkName
$entries = @($registry, $shortcut, $desktopLink)
if ($portable) { $entries += (Join-Path $env:LOCALAPPDATA 'Programs\YuanqinEditorLite') }
$existing = @($entries | Where-Object { Test-Path -LiteralPath $_ })
if (-not $portable -and $existing.Count) {
  throw 'Run installer verification in an account without an existing Lite installation.'
}
$origin = 'http://127.0.0.1:17863'
if ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains 17863) {
  throw 'The local editor port is already in use. Use a clean test session.'
}
$installDir = Join-Path ([IO.Path]::GetTempPath()) ("原琴 轻量-" + [guid]::NewGuid())
$launcher = Join-Path $installDir 'Yuanqin.Editor.Lite.exe'
$uninstaller = Join-Path $installDir 'Uninstall.exe'
$score = Join-Path $installDir '用户乐谱.jpwabc'
$portableFiles = @('README.txt', 'ThirdPartyNotices.txt', 'Yuanqin.Editor.Lite.exe')
$service = $null
function Run-Setup([string]$File, [string]$Arguments) {
  $process = Start-Process -FilePath $File -ArgumentList $Arguments -WindowStyle Hidden -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw "Setup returned $($process.ExitCode)" }
}
function Check-Service {
  for ($i = 0; $i -lt 40; $i++) {
    if ($service.HasExited) { throw "Service exited early ($($service.ExitCode))." }
    try {
      $health = Invoke-WebRequest "$origin/.yuanqin-browser-lite-health" -UseBasicParsing -TimeoutSec 2
      if ($health.Content -match '^YUANQIN_BROWSER_LITE [\d.]+-[0-9a-f]{16}\s*$') { return }
    } catch [System.Net.Http.HttpRequestException] { } catch [System.Net.WebException] { }
    Start-Sleep -Milliseconds 150
  }
  throw 'Local service did not start.'
}
function Check-SecondLaunch([string[]]$Arguments, [int]$Expected) {
  $options = @{ FilePath = $launcher; WindowStyle = 'Hidden'; PassThru = $true }
  if ($Arguments.Count) { $options.ArgumentList = $Arguments }
  $process = Start-Process @options
  try {
    if (-not $process.WaitForExit(12000) -or $process.ExitCode -ne $Expected) {
      throw "Unexpected second launch (expected $Expected)."
    }
  } finally { if (-not $process.HasExited) { $process.Kill(); $process.WaitForExit() } }
}
try {
  if ($portable) {
    $archive = [IO.Compression.ZipFile]::OpenRead($archivePath)
    try {
      $names = @($archive.Entries.FullName | Sort-Object)
      if (($names -join '|') -cne ($portableFiles -join '|')) { throw "Unexpected ZIP contents: $names" }
    } finally { $archive.Dispose() }
    Expand-Archive -LiteralPath $archivePath -DestinationPath $installDir
    $version = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../../package.json') | ConvertFrom-Json).version
    if ((Get-Item -LiteralPath $launcher).VersionInfo.ProductVersion -cne $version) { throw 'Portable launcher version mismatch.' }
    $entryPoint = $launcher
    Write-Host "Extracted launcher SHA-256: $((Get-FileHash -LiteralPath $launcher).Hash)"
  } else {
    Run-Setup $installerPath "/S /D=$installDir"
    $registration = Get-ItemProperty -LiteralPath $registry
    if ($registration.InstallLocation -ne $installDir -or -not (Test-Path -LiteralPath $uninstaller)) { throw 'Missing installation.' }
    if (-not (Test-Path -LiteralPath $shortcut)) { throw "Missing Start menu shortcut: $shortcut" }
    [IO.File]::WriteAllText($score, 'preserve me')
    $entryPoint = $shortcut
  }
  $service = Start-Process -FilePath $entryPoint -ArgumentList '--headless','--no-open' -WorkingDirectory ([IO.Path]::GetTempPath()) -WindowStyle Hidden -PassThru
  Check-Service
  # Windows may expand an 8.3 segment in the shortcut target on launch.
  if ((Get-FileHash -LiteralPath $service.Path).Hash -ne (Get-FileHash -LiteralPath $launcher).Hash) {
    throw "Shortcut opened an unexpected executable: $($service.Path)"
  }
  $listeners = @(Get-NetTCPConnection -State Listen -OwningProcess $service.Id)
  if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or $listeners[0].LocalPort -ne 17863) {
    throw 'Unexpected listening interface.'
  }
  Check-SecondLaunch @('--headless','--no-open') 0
  if ($OpenDefaultBrowser -and -not $portable) { Check-SecondLaunch @('--headless') 0 }
  node (Join-Path $PSScriptRoot 'check.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Offline browser checks failed.' }
  $service.Kill()
  $service.WaitForExit()

  # Exercise the control window's normal close path, including a hidden CI desktop.
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LiteTestWindow {
  [DllImport("user32", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32")] public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
}
'@
  $guiOptions = @{ FilePath = $launcher; WindowStyle = 'Hidden'; PassThru = $true }
  if (-not ($portable -and $OpenDefaultBrowser)) { $guiOptions.ArgumentList = '--no-open' }
  $service = Start-Process @guiOptions
  Check-Service
  $hwnd = [IntPtr]::Zero
  for ($i = 0; $i -lt 40 -and $hwnd -eq [IntPtr]::Zero; $i++) {
    Start-Sleep -Milliseconds 100
    $hwnd = [LiteTestWindow]::FindWindow('YuanqinBrowserLiteControlR2', '原琴助手 · 浏览器轻量版')
  }
  [uint32]$owner = 0
  [void][LiteTestWindow]::GetWindowThreadProcessId($hwnd, [ref]$owner)
  if ($owner -ne $service.Id) { throw 'Control window not found.' }
  if (-not $portable) {
    $busySetup = Start-Process -FilePath $installerPath -ArgumentList "/S /D=$installDir" -WindowStyle Hidden -Wait -PassThru
    if ($busySetup.ExitCode -eq 0 -or $service.HasExited) { throw 'Installer did not preserve the running editor.' }
  }
  # WM_COMMAND for the actual Exit service button.
  if (-not [LiteTestWindow]::PostMessage($hwnd, 0x111, [IntPtr]102, [IntPtr]::Zero) -or
      -not $service.WaitForExit(6000) -or $service.ExitCode -ne 0) { throw 'Control window did not exit cleanly.' }

  if (-not $portable) {
    Run-Setup $installerPath "/S /D=$installDir"
    if ([IO.File]::ReadAllText($score) -ne 'preserve me') { throw 'Reinstallation changed a user file.' }
  }
  $occupied = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 17863)
  $occupied.Start()
  try { Check-SecondLaunch @('--headless','--no-open') 1 } finally { $occupied.Stop() }
  Write-Host 'Verified loopback, repeat launch, control window exit and port conflict.'
} finally {
  if ($service -and -not $service.HasExited) { $service.Kill(); $service.WaitForExit() }
  if ($portable) {
    foreach ($name in $portableFiles) {
      $file = Join-Path $installDir $name
      if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file }
    }
    if ((Test-Path -LiteralPath $installDir) -and @(Get-ChildItem -LiteralPath $installDir -Force).Count -eq 0) { Remove-Item -LiteralPath $installDir }
  } elseif (Test-Path -LiteralPath $uninstaller) { Run-Setup $uninstaller '/S' }
}
if ($portable) {
  $after = @($entries | Where-Object { Test-Path -LiteralPath $_ })
  if (($after -join '|') -cne ($existing -join '|')) { throw 'Portable launch changed Windows installation entries.' }
  Write-Host 'Verified direct launch from the extracted ZIP without installation.'
  return
}
if ((Test-Path -LiteralPath $registry) -or (Test-Path -LiteralPath $shortcut) -or (Test-Path -LiteralPath $launcher)) {
  throw 'Uninstall left installation entries.'
}
if ([IO.File]::ReadAllText($score) -ne 'preserve me') { throw 'Uninstall changed a user file.' }
Remove-Item -LiteralPath $score
if (@(Get-ChildItem -LiteralPath $installDir -Force).Count -eq 0) { Remove-Item -LiteralPath $installDir }
Write-Host 'Verified per-user installation, shortcut, uninstall and preservation of scores.'
