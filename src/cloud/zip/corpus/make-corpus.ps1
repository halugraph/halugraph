$ErrorActionPreference = 'Stop'
$base = Join-Path $env:TEMP 'hlg-zip-corpus-wp1'
$p = Join-Path $base 'p'
New-Item -ItemType Directory -Force -Path (Join-Path $p 'dir\sub'), (Join-Path $p 'tools\cmd') | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText((Join-Path $p '.hlg'), "halugraph: 0.1.0`nname: fixture`ndescription: a test fixture`nmain: main`n", $utf8)
[IO.File]::WriteAllText((Join-Path $p 'dir\file.txt'), "hello from Windows`r`n", $utf8)
[IO.File]::WriteAllText((Join-Path $p ('dir\' + [char]0x00e9 + '.txt')), "unicode`r`n", $utf8)
[IO.File]::WriteAllText((Join-Path $p 'tools\cmd\run'), "#!/bin/sh`necho run`n", $utf8)
$out = Join-Path $base 'out'
New-Item -ItemType Directory -Force -Path $out | Out-Null
# 1. PowerShell 5.1 Compress-Archive (the folder itself: a top folder p\)
Compress-Archive -Path $p -DestinationPath (Join-Path $out 'ps51-compress-archive.zip') -CompressionLevel Optimal -Force
# 2. Explorer's compressed folder (Shell.Application, the handler behind Send to → Compressed (zipped) folder)
$zip = Join-Path $out 'explorer-send-to.zip'
[IO.File]::WriteAllBytes($zip, [byte[]](@(80,75,5,6) + (@(0) * 18)))
$sh = New-Object -ComObject Shell.Application
$dst = $sh.NameSpace($zip)
$dst.CopyHere($p, 4 + 16 + 1024)
$deadline = (Get-Date).AddSeconds(60)
while ($dst.Items().Count -lt 1 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
# wait until the file stops growing and can be opened exclusively
$last = -1
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 700
  $len = (Get-Item $zip).Length
  if ($len -eq $last) { try { $f = [IO.File]::Open($zip, 'Open', 'Read', 'None'); $f.Close(); break } catch {} }
  $last = $len
}
# 3. 7-Zip
& 'C:\Program Files\7-Zip\7z.exe' a -tzip -bd -bso0 (Join-Path $out '7zip.zip') $p | Out-Null
$PSVersionTable.PSVersion.ToString()
[System.Environment]::OSVersion.VersionString
Get-ChildItem $out | Select-Object Name, Length | Format-Table -AutoSize
