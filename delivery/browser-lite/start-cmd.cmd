@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Yuanqin Editor - Windsong Lyre
set "YUANQIN_DIR=%~dp0"
set "YUANQIN_ACTION=open"
if /i "%~1"=="--no-open" set "YUANQIN_ACTION=serve"
if /i "%~1"=="--stop" set "YUANQIN_ACTION=stop"
if not exist "%~dp0site\index.html" (
  echo Extract the entire ZIP to a folder before starting the editor.
  if "%YUANQIN_ACTION%"=="open" pause
  exit /b 1
)
rem Keep serving requests while Windows START opens the default browser.
rem The URL below is fixed; no request or file path becomes a shell command.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$origin = 'http://127.0.0.1:17863/'; $healthPath = '/.yuanqin-cmd-health';" ^
  "$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $env:YUANQIN_DIR 'site-files.json') | ConvertFrom-Json;" ^
  "$health = 'YUANQIN_CMD ' + $manifest.build; $eventName = 'Local\YuanqinEditorCmd-' + $manifest.build;" ^
  "if ($env:YUANQIN_ACTION -eq 'stop') {" ^
  "  try { $signal = [Threading.EventWaitHandle]::OpenExisting($eventName); [void]$signal.Set(); $signal.Dispose(); exit 0 } catch { exit 1 }" ^
  "}" ^
  "$root = [IO.Path]::GetFullPath((Join-Path $env:YUANQIN_DIR 'site')) + [IO.Path]::DirectorySeparatorChar;" ^
  "$routes = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal);" ^
  "foreach ($entry in $manifest.files) {" ^
  "  $path = [IO.Path]::GetFullPath((Join-Path $root $entry.name));" ^
  "  if (!$path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid site manifest' };" ^
  "  $routes.Add('/' + $entry.name, @{ path=$path; mime=$entry.mime });" ^
  "};" ^
  "function Open-Editor { if ($env:YUANQIN_ACTION -eq 'open') { Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /c start '+$origin) -WindowStyle Hidden } };" ^
  "function Is-CurrentService {" ^
  "  try {" ^
  "    $probe=[Net.HttpWebRequest]::Create($origin.TrimEnd('/')+$healthPath);" ^
  "    $probe.Proxy=$null; $probe.Timeout=1500; $probe.ReadWriteTimeout=1500; $probe.AllowAutoRedirect=$false;" ^
  "    $reply=$probe.GetResponse();" ^
  "    try {" ^
  "      if ($reply.Headers['X-Yuanqin-Cmd'] -ne 'local' -or $reply.ContentLength -ne $health.Length) { return $false };" ^
  "      $reader=[IO.StreamReader]::new($reply.GetResponseStream());" ^
  "      try { return ($reader.ReadToEnd() -ceq $health) } finally { $reader.Dispose() }" ^
  "    } finally { $reply.Dispose() }" ^
  "  } catch { return $false }" ^
  "};" ^
  "function Send-Response($stream, $header) {" ^
  "  $lines=$header -split '\r\n'; $req=$lines[0] -split ' '; $hosts=@($lines | Where-Object { $_ -match '^Host:' });" ^
  "  $status='400 Bad Request'; $mime='text/plain'; $body=[byte[]]@(); $file=$null; $extra=''; $nl=[Environment]::NewLine;" ^
  "  try { if ($req.Count -eq 3 -and $req[2] -in 'HTTP/1.0','HTTP/1.1') {" ^
  "    if ($hosts.Count -ne 1 -or $hosts[0].Substring(5).Trim() -cne '127.0.0.1:17863') { $status='403 Forbidden' }" ^
  "    elseif ($req[0] -cnotin 'GET','HEAD') { $status='405 Method Not Allowed'; $extra='Allow: GET, HEAD'+$nl }" ^
  "    else { $name=[Uri]::UnescapeDataString($req[1].Split('?')[0]); if ($name -ceq '/') { $name='/index.html' };" ^
  "      if ($name -ceq $healthPath) { $status='200 OK'; $body=[Text.Encoding]::ASCII.GetBytes($health); $extra='X-Yuanqin-Cmd: local'+$nl }" ^
  "      elseif ($routes.ContainsKey($name) -and [IO.File]::Exists($routes[$name].path)) { $file=[IO.File]::OpenRead($routes[$name].path); $mime=$routes[$name].mime; $status='200 OK' }" ^
  "      else { $status='404 Not Found' } } };" ^
  "    $size=if ($file) { $file.Length } else { $body.Length };" ^
  "    $head='HTTP/1.1 '+$status+$nl+'Content-Type: '+$mime+$nl+'Content-Length: '+$size+$nl+'Connection: close'+$nl+'Cache-Control: no-cache'+$nl;" ^
  "    $head+='Cross-Origin-Opener-Policy: same-origin'+$nl+'Cross-Origin-Embedder-Policy: require-corp'+$nl+'Cross-Origin-Resource-Policy: same-origin'+$nl+'X-Content-Type-Options: nosniff'+$nl+$extra+$nl;" ^
  "    $bytes=[Text.Encoding]::ASCII.GetBytes($head); $stream.Write($bytes,0,$bytes.Length);" ^
  "    if ($req[0] -cne 'HEAD') { if ($file) { $file.CopyTo($stream) } elseif ($body.Length) { $stream.Write($body,0,$body.Length) } }" ^
  "  } finally { if ($file) { $file.Dispose() } } };" ^
  "$server=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,17863); $server.ExclusiveAddressUse=$true;" ^
  "try { $server.Start() } catch { if (Is-CurrentService) { Open-Editor; exit 0 }; Write-Host $manifest.messages.busy; exit 1 };" ^
  "$signal=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,$eventName);" ^
  "$pending=[Collections.ArrayList]::new(); $buffer=[byte[]]::new(4096);" ^
  "try { Write-Host ($manifest.messages.title+'  '+$origin); Write-Host $manifest.messages.running; Open-Editor;" ^
  "  while (!$signal.WaitOne(0)) {" ^
  "    while ($server.Pending()) {" ^
  "      $client=$server.AcceptTcpClient(); if ($pending.Count -ge 32) { $client.Dispose(); break };" ^
  "      $client.SendTimeout=10000;" ^
  "      [void]$pending.Add(@{client=$client; header=[Text.StringBuilder]::new(); until=[DateTime]::UtcNow.AddSeconds(5)});" ^
  "    };" ^
  "    foreach ($peer in $pending.ToArray()) {" ^
  "      $client=$peer.client; try {" ^
  "        if ([DateTime]::UtcNow -lt $peer.until) {" ^
  "          if (!$client.Available) { continue };" ^
  "          $stream=$client.GetStream(); $count=$stream.Read($buffer,0,[Math]::Min($buffer.Length,$client.Available));" ^
  "          [void]$peer.header.Append([Text.Encoding]::ASCII.GetString($buffer,0,$count));" ^
  "          $raw=$peer.header.ToString(); $end=$raw.IndexOf([Environment]::NewLine+[Environment]::NewLine);" ^
  "          if ($end -ge 0 -and $end -le 16384) { Send-Response $stream ($raw.Substring(0,$end)) }" ^
  "          elseif ($end -lt 0 -and $raw.Length -lt 16384) { continue }" ^
  "        }" ^
  "      } catch { Write-Verbose $_ };" ^
  "      $client.Dispose(); $pending.Remove($peer);" ^
  "    };" ^
  "    if (!$server.Pending()) { $delay=if ($pending.Count) { 10 } else { 50 }; [void]$signal.WaitOne($delay) }" ^
  "  }" ^
  "} finally { foreach ($peer in $pending) { $peer.client.Dispose() }; $server.Stop(); $signal.Dispose() }"
set "YUANQIN_RESULT=%ERRORLEVEL%"
if not "%YUANQIN_RESULT%"=="0" if "%YUANQIN_ACTION%"=="open" pause
exit /b %YUANQIN_RESULT%
