# Sonbal installer for Windows (PowerShell 5.1 or later). No administrator rights needed.
#   irm <address>/install.ps1 | iex
# It uses Node 22+ if one is on PATH, else downloads the newest Node LTS from nodejs.org (checked against its SHASUMS256.txt)
# into <home>\node; installs Sonbal into <home>\app; writes the launcher <home>\bin\sonbal.cmd and puts <home>\bin on your
# user PATH; then runs `sonbal setup` (registers Claude Desktop, Claude Code and Codex when found, starts Sonbal, checks it).
# Running it again updates Sonbal. Keys are never asked for here.
# Settings (environment variables, because `irm | iex` takes no parameters):
#   SONBAL_FROM        the release bundle: a file path or an https address (default: the latest release)
#   SONBAL_HOME        the Sonbal home folder (default: %USERPROFILE%\.sonbal)
#   SONBAL_NO_PATH=1   do not change your user PATH
#   SONBAL_SETUP_ARGS  arguments for `sonbal setup`, e.g. "--client claude-desktop"
# Every step prints one line: "ok   <step>: <detail>" or "fail <step>: <cause> -> <fix>", and the first failure stops it.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
  $script:failed = $false
  function Ok([string]$step, [string]$detail) { Write-Host "ok   ${step}: $detail" }
  function Fail([string]$step, [string]$cause, [string]$fix) { Write-Host "fail ${step}: $cause -> $fix"; $script:failed = $true; throw 'SONBAL_INSTALL_STOP' }
  function NodeMajor([string]$exe) {
    try { $v = (& $exe -v 2>$null | Select-Object -First 1); if ($v -match '^v(\d+)\.') { return @([int]$Matches[1], $v) } } catch { }
    return @(0, '')
  }
  function Sha256([string]$file) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLower() }

  $savedHome = $env:SONBAL_HOME   # restored at the end: `irm | iex` runs in the caller's session
  $sbHome = if ($env:SONBAL_HOME) { $env:SONBAL_HOME } else { Join-Path $env:USERPROFILE '.sonbal' }
  $from = if ($env:SONBAL_FROM) { $env:SONBAL_FROM } else { 'https://github.com/sonbal-dev/sonbal/releases/latest/download/sonbal.tar.gz' }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('sonbal-install-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  try {
    # Windows' own tar first: a GNU tar earlier on PATH (Git for Windows) reads "C:" in a path as a remote host.
    $sysTar = Join-Path $env:SystemRoot 'System32\tar.exe'
    $tar = if (Test-Path -LiteralPath $sysTar) { Get-Command $sysTar } else { Get-Command tar.exe -ErrorAction SilentlyContinue }
    if (-not $tar) { Fail 'tar' 'tar.exe was not found (Windows 10 version 1803 and later have it)' 'update Windows, or install with the MCPB file (llms-install.md)' }

    # 1. Node
    # The Node an earlier run downloaded first (so an update does not switch Node), then one on PATH.
    $node = $null
    $ownNode = Join-Path $sbHome 'node\node.exe'
    if (Test-Path -LiteralPath $ownNode) { $m = NodeMajor $ownNode; if ($m[0] -ge 22) { $node = $ownNode; Ok 'node' "using $node ($($m[1]))" } }
    $onPath = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node -and $onPath) { $m = NodeMajor $onPath.Source; if ($m[0] -ge 22) { $node = $onPath.Source; Ok 'node' "using $node ($($m[1]))" } }
    if (-not $node) {
      $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
      try { $index = Invoke-RestMethod -UseBasicParsing 'https://nodejs.org/dist/index.json' } catch { Fail 'node' "could not read nodejs.org/dist/index.json ($($_.Exception.Message))" 'check the internet connection, or install Node 22 or later yourself and run this again' }
      $rel = $index | Where-Object { $_.lts -and ($_.files -contains "win-$arch-zip") } | Select-Object -First 1
      if (-not $rel) { Fail 'node' "no Node LTS build for win-$arch was listed" 'install Node 22 or later yourself and run this again' }
      $zipName = "node-$($rel.version)-win-$arch.zip"
      $zip = Join-Path $tmp $zipName
      try {
        Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$($rel.version)/$zipName" -OutFile $zip
        Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$($rel.version)/SHASUMS256.txt" -OutFile (Join-Path $tmp 'SHASUMS256.txt')
        $sums = Get-Content -Raw -LiteralPath (Join-Path $tmp 'SHASUMS256.txt')
      } catch { Fail 'node' "the Node download failed ($($_.Exception.Message))" 'check the internet connection and run this again' }
      $line = ($sums -split "`n" | Where-Object { $_ -match ('\s' + [regex]::Escape($zipName) + '\s*$') } | Select-Object -First 1)
      $want = if ($line) { ($line.Trim() -split '\s+')[0].ToLower() } else { '' }
      if (-not $want -or (Sha256 $zip) -ne $want) { Fail 'node' "$zipName does not match nodejs.org's SHASUMS256.txt" 'run this again; if it fails the same way, install Node 22 or later yourself' }
      Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $tmp 'node') -Force
      $nodeDir = Join-Path $sbHome 'node'
      if (Test-Path -LiteralPath $nodeDir) { Remove-Item -LiteralPath $nodeDir -Recurse -Force }
      New-Item -ItemType Directory -Force -Path $sbHome | Out-Null
      Move-Item -LiteralPath (Join-Path $tmp "node\node-$($rel.version)-win-$arch") -Destination $nodeDir
      $node = $ownNode
      Ok 'node' "downloaded Node $($rel.version) (checksum ok) to $nodeDir"
    }

    # 2. The release bundle
    $bundle = Join-Path $tmp 'sonbal.tar.gz'
    $sumText = $null
    if ($from -match '^https?://') {
      try { Invoke-WebRequest -UseBasicParsing $from -OutFile $bundle } catch { Fail 'download' "could not download $from ($($_.Exception.Message))" 'check the address and the internet connection' }
      try { Invoke-WebRequest -UseBasicParsing "$from.sha256" -OutFile (Join-Path $tmp 'bundle.sha256'); $sumText = Get-Content -Raw -LiteralPath (Join-Path $tmp 'bundle.sha256') } catch { Fail 'download' "could not download $from.sha256" 'the release must carry its .sha256 file; check the address' }
    } else {
      if (-not (Test-Path -LiteralPath $from)) { Fail 'download' "$from was not found" 'set SONBAL_FROM to the bundle file or address' }
      Copy-Item -LiteralPath $from -Destination $bundle
      if (Test-Path -LiteralPath "$from.sha256") { $sumText = Get-Content -Raw -LiteralPath "$from.sha256" }
    }
    if ($sumText) {
      if ((Sha256 $bundle) -ne ($sumText.Trim() -split '\s+')[0].ToLower()) { Fail 'download' 'the bundle does not match its .sha256' 'download it again' }
      Ok 'download' "$from (checksum ok)"
    } else { Ok 'download' "$from (local file without a .sha256: not checked)" }

    # 3. Stop a running Sonbal of this home before replacing its files
    $app = Join-Path $sbHome 'app'
    $cli = Join-Path $app 'dist\cli.mjs'
    if (Test-Path -LiteralPath $cli) {
      $env:SONBAL_HOME = $sbHome
      & $node $cli stop *> $null
      Ok 'stop' 'stopped the running Sonbal (if any)'
    }

    # 4. Unpack
    $x = Join-Path $tmp 'x'
    New-Item -ItemType Directory -Force -Path $x | Out-Null
    Push-Location -LiteralPath $tmp
    try { & $tar.Source -xzf 'sonbal.tar.gz' -C 'x' } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $x 'sonbal\dist\cli.mjs'))) { Fail 'unpack' 'the bundle could not be unpacked or has no dist\cli.mjs' 'download it again' }
    if (Test-Path -LiteralPath $app) {
      try { Remove-Item -LiteralPath $app -Recurse -Force } catch { Fail 'unpack' "could not replace $app ($($_.Exception.Message))" 'close programs using Sonbal (quit Claude Desktop), then run this again' }
    }
    New-Item -ItemType Directory -Force -Path $sbHome | Out-Null
    Move-Item -LiteralPath (Join-Path $x 'sonbal') -Destination $app
    $version = (Get-Content -Raw -LiteralPath (Join-Path $app 'package.json') | ConvertFrom-Json).version
    Ok 'install' "Sonbal $version in $app"

    # 5. Launcher (relative paths: a folder name with non-ASCII letters stays out of the .cmd file)
    $bin = Join-Path $sbHome 'bin'
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    $nodeRef = if ($node -eq $ownNode) { '"%~dp0..\node\node.exe"' } else { 'node' }
    $homeLine = if ($env:SONBAL_HOME) { "@set `"SONBAL_HOME=%~dp0..`"`r`n" } else { '' }
    [IO.File]::WriteAllText((Join-Path $bin 'sonbal.cmd'), "@echo off`r`n$homeLine$nodeRef `"%~dp0..\app\dist\cli.mjs`" %*`r`n", [Text.Encoding]::ASCII)
    Ok 'launcher' (Join-Path $bin 'sonbal.cmd')

    # 6. PATH
    if ($env:SONBAL_NO_PATH) { Ok 'path' 'left unchanged (SONBAL_NO_PATH)' }
    else {
      $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
      $parts = @(); if ($userPath) { $parts = $userPath -split ';' | Where-Object { $_ } }
      if ($parts -notcontains $bin) { [Environment]::SetEnvironmentVariable('Path', (@($parts) + $bin) -join ';', 'User'); Ok 'path' "added $bin to your user PATH (new terminals see it)" }
      else { Ok 'path' "$bin is already on your user PATH" }
      if (($env:Path -split ';') -notcontains $bin) { $env:Path = "$env:Path;$bin" }
    }

    # 7. Setup
    $env:SONBAL_HOME = $sbHome
    $setupArgs = @(); if ($env:SONBAL_SETUP_ARGS) { $setupArgs = $env:SONBAL_SETUP_ARGS -split '\s+' | Where-Object { $_ } }
    & $node $cli setup @setupArgs
    if ($LASTEXITCODE -ne 0) { Write-Host 'fail setup: a step above failed -> fix it, then run: sonbal setup'; $script:failed = $true }
    else { Write-Host "done: Sonbal $version is installed. Run 'sonbal status' in a new terminal to check it." }
  } catch {
    if ($_.Exception.Message -ne 'SONBAL_INSTALL_STOP') { Write-Host "fail install: $($_.Exception.Message) -> run the command again; if it fails the same way, see llms-install.md" }
  } finally {
    $env:SONBAL_HOME = $savedHome
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}
