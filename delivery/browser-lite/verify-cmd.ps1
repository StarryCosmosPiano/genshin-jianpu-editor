param(
  [Parameter(Mandatory)][string]$PortableZip,
  [switch]$OpenDefaultBrowser
)
$ErrorActionPreference = 'Stop'
$zip = Get-Item -LiteralPath $PortableZip
$port = 17863
$origin = "http://127.0.0.1:$port"
$root = Join-Path $zip.DirectoryName ('cmd-checks\中文 解压-' + [guid]::NewGuid())
$entryName = '启动原琴助手.cmd'
$font = 'site/soundfonts/Windsong-Lyre.sf2'
$fontHash = 'cb43d3224177d4a68b60a2b2af4a440d8a4dae02628027c80097c25e97dd96a2'
if ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $port) {
  throw "Use a test session with port $port free."
}
$archive = [IO.Compression.ZipFile]::OpenRead($zip.FullName)
try {
  $names = @($archive.Entries.FullName)
  foreach ($required in @($entryName, $font, 'site-files.json', '使用说明.txt', 'site/index.html', 'site/ThirdPartyNotices.txt')) {
    if (@($names | Where-Object { $_ -ceq $required }).Count -ne 1) { throw "Missing or duplicate package entry: $required" }
  }
  foreach ($name in $names) {
    if ($name -cin @($entryName, 'site-files.json', '使用说明.txt', $font)) { continue }
    if ($name -cnotmatch '^site/(?:[^/:\\]+/)*[^/:\\]+\.(?:html|js|css|json|webmanifest|txt|mid|svg|png|ico|woff2|otf)$' -or
        $name -match '(?:^|/)\.{1,2}(?:/|$)|(?:^|/)(?:ocr|pdfjs|ort)/|SDK_SC_Web|pdf\.worker|tesseract') { throw "Unexpected CMD package entry: $name" }
  }
} finally { $archive.Dispose() }
Expand-Archive -LiteralPath $zip.FullName -DestinationPath $root
if ((Get-FileHash -LiteralPath (Join-Path $root $font)).Hash -ne $fontHash) { throw 'Windsong Lyre digest mismatch.' }
$manifest = Get-Content -LiteralPath (Join-Path $root 'site-files.json') -Encoding UTF8 -Raw | ConvertFrom-Json
$expectedHealth = 'YUANQIN_CMD ' + $manifest.build
$launcher = Join-Path $root $entryName
$options = @{ FilePath = $launcher; WorkingDirectory = [IO.Path]::GetTempPath(); WindowStyle = 'Hidden'; PassThru = $true }
function Run-Control([string]$Action, [int]$Expected) {
  $process = Start-Process @options -ArgumentList $Action
  if (-not $process.WaitForExit(12000) -or $process.ExitCode -ne $Expected) { throw "Unexpected result for $Action (expected $Expected)." }
}
$entry = @{
  RedirectStandardOutput = Join-Path $root 'launcher.stdout.log'
  RedirectStandardError = Join-Path $root 'launcher.stderr.log'
}
if (-not $OpenDefaultBrowser) { $entry.ArgumentList = '--no-open' }
$service = Start-Process @options @entry
$childId = $null
try {
  $ready = $false
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  $lastProbeError = ''
  while ([DateTime]::UtcNow -lt $deadline -and -not $service.HasExited) {
    try {
      $health = Invoke-WebRequest "$origin/.yuanqin-cmd-health" -UseBasicParsing -TimeoutSec 2
      if ($health.Content -ceq $expectedHealth) { $ready = $true; break }
    } catch { $lastProbeError = $_.Exception.Message }
    Start-Sleep -Milliseconds 150
  }
  if (-not $ready) {
    throw "CMD did not start ($lastProbeError). $(Get-Content -LiteralPath $entry.RedirectStandardOutput -Raw) $(Get-Content -LiteralPath $entry.RedirectStandardError -Raw)"
  }
  $listener = @(Get-NetTCPConnection -State Listen -LocalPort $port)
  if ($listener.Count -ne 1 -or $listener[0].LocalAddress -ne '127.0.0.1') { throw 'Unexpected listening interface.' }
  $child = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener[0].OwningProcess)"
  if ($child.Name -ne 'powershell.exe' -or $child.ParentProcessId -ne $service.Id) { throw 'The packaged CMD does not own the listening process.' }
  $childId = $child.ProcessId
  Run-Control '--no-open' 0
  node (Join-Path $PSScriptRoot 'check.mjs') --windsong
  if ($LASTEXITCODE -ne 0) { throw 'Offline CMD editor or Windsong playback checks failed.' }
  Run-Control '--stop' 0
  if (-not $service.WaitForExit(8000) -or $service.ExitCode -ne 0) { throw 'CMD did not exit cleanly.' }
} finally {
  if (-not $service.HasExited) {
    if ($childId) { try { Run-Control '--stop' 0 } catch { Write-Warning $_.Exception.Message } }
    if (-not $service.WaitForExit(4000)) {
      Get-CimInstance Win32_Process -Filter "ParentProcessId=$($service.Id) AND Name='powershell.exe'" |
        ForEach-Object { Stop-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
      if (-not $service.HasExited) { $service.Kill() }
    }
  }
}
$occupied = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
$occupied.Start()
try { Run-Control '--no-open' 1 } finally { $occupied.Stop() }
Write-Host 'Verified CMD entry point, packaged Windsong SF2, loopback, repeat launch, shutdown and port conflict.'
