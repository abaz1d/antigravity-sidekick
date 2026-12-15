$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Sidekick zero-prerequisite one-command installer for Windows PowerShell.
# Works from an existing local checkout or via irm ... | iex (even without git, Node.js, or npm).

$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$InstallDir = if ($env:SIDEKICK_DIR) { $env:SIDEKICK_DIR } else { Join-Path $env:LOCALAPPDATA "sidekick" }
$DefaultRepoUrl = "https://github.com/abaz1d/antigravity-sidekick.git"
$RepoUrl = if ($env:SIDEKICK_REPO) { $env:SIDEKICK_REPO } else { $DefaultRepoUrl }

function Get-WinArch {
  try {
    $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    if ($arch -eq "arm64") { return "arm64" }
    if ($arch -eq "x64") { return "x64" }
  } catch {}
  if ($env:PROCESSOR_ARCHITECTURE -match "ARM64") { return "arm64" }
  return "x64"
}

function Test-Node22 {
  param([string]$Bin, [bool]$NeedNpm)
  if (-not $Bin -or -not (Test-Path $Bin)) { return $false }
  try {
    $major = [int](& $Bin -p "parseInt(process.versions.node, 10)" 2>$null)
    if ($major -lt 22) { return $false }
  } catch { return $false }
  if (-not $NeedNpm) { return $true }
  $npmSibling = Join-Path (Split-Path -Parent $Bin) "npm.cmd"
  if (Test-Path $npmSibling) { return $true }
  return [bool](Get-Command npm.cmd -ErrorAction SilentlyContinue)
}

function Find-Node22 {
  param([string]$TargetDir, [bool]$NeedNpm)
  $candidates = @(
    (Join-Path $TargetDir ".runtime\node\node.exe"),
    (Join-Path $TargetDir ".runtime\node.exe")
  )
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $candidates += $cmd.Source }
  $candidates += (Join-Path $env:ProgramFiles "nodejs\node.exe")
  if ($env:LOCALAPPDATA) {
    $miseDir = Join-Path $env:LOCALAPPDATA "mise\installs\node"
    if (Test-Path $miseDir) {
      Get-ChildItem $miseDir -Directory | ForEach-Object { $candidates += (Join-Path $_.FullName "node.exe") }
    }
    $candidates += (Join-Path $env:LOCALAPPDATA "Volta\bin\node.exe")
  }
  if ($env:NVM_HOME -and (Test-Path $env:NVM_HOME)) {
    Get-ChildItem $env:NVM_HOME -Directory | ForEach-Object { $candidates += (Join-Path $_.FullName "node.exe") }
  }
  $candidates += (Join-Path $HOME "scoop\apps\nodejs\current\node.exe")

  foreach ($bin in ($candidates | Select-Object -Unique)) {
    if (Test-Node22 -Bin $bin -NeedNpm $NeedNpm) { return $bin }
  }

  if (-not $NeedNpm) {
    $appBins = @(
      (Join-Path $env:LOCALAPPDATA "Programs\Antigravity\Antigravity.exe"),
      (Join-Path $env:ProgramFiles "Antigravity\Antigravity.exe")
    )
    foreach ($appBin in $appBins) {
      if ($appBin -and (Test-Path $appBin)) {
        try {
          $prevElectron = $env:ELECTRON_RUN_AS_NODE
          $env:ELECTRON_RUN_AS_NODE = "1"
          $major = [int](& $appBin -p "parseInt(process.versions.node, 10)" 2>$null)
          if ($major -ge 22) { return $appBin }
          $env:ELECTRON_RUN_AS_NODE = $prevElectron
        } catch {}
      }
    }
  }
  return $null
}

function Install-PortableNode {
  param([string]$TargetDir)
  $arch = Get-WinArch
  $sums = (Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt").Content
  $line = ($sums -split "`r?`n" | Where-Object { $_ -match "  (node-v22\.[0-9.]+-win-$arch\.zip)$" } | Select-Object -First 1)
  if (-not $line) { throw "Could not resolve portable Node.js v22 package for win-$arch." }
  $parts = $line.Trim() -split "\s+"
  $expectedSha = $parts[0].ToLowerInvariant()
  $zipName = $parts[1]
  $zipUrl = "https://nodejs.org/dist/latest-v22.x/$zipName"

  $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("sk-node-" + [System.Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  try {
    $zipPath = Join-Path $tmpDir $zipName
    Write-Host "Downloading portable Node.js ($zipName)..."
    Invoke-WebRequest -UseBasicParsing -Uri $zipUrl -OutFile $zipPath
    $actualSha = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualSha -ne $expectedSha) {
      throw "SHA256 checksum mismatch for $zipName."
    }
    $extractDir = Join-Path $tmpDir "unpack"
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
    $innerDir = Get-ChildItem $extractDir -Directory | Select-Object -First 1
    if (-not $innerDir) { throw "Unexpected portable Node.js archive layout." }

    $runtimeNodeDir = Join-Path $TargetDir ".runtime\node"
    if (Test-Path $runtimeNodeDir) { Remove-Item -Recurse -Force $runtimeNodeDir }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $runtimeNodeDir) | Out-Null
    Move-Item -Path $innerDir.FullName -Destination $runtimeNodeDir
    return (Join-Path $runtimeNodeDir "node.exe")
  } finally {
    if (Test-Path $tmpDir) { Remove-Item -Recurse -Force $tmpDir }
  }
}

if ((Test-Path (Join-Path $ScriptDir "plugin.json")) -and (Test-Path (Join-Path $ScriptDir "scripts\install.mjs"))) {
  $TargetDir = $ScriptDir
} else {
  if (-not $RepoUrl) {
    throw "Run this script inside a Sidekick checkout, or set `$env:SIDEKICK_REPO='<git-url>'."
  }
  $RepoBase = $RepoUrl -replace "\.git$", ""
  $Arch = Get-WinArch
  $InstalledFromRelease = $false

  $tmpSrc = Join-Path ([System.IO.Path]::GetTempPath()) ("sk-src-" + [System.Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $tmpSrc | Out-Null
  try {
    $releaseZip = Join-Path $tmpSrc "release.zip"
    $releaseUrl = "$RepoBase/releases/latest/download/sidekick-win32-$Arch.zip"
    $sumsPath = Join-Path $tmpSrc "SHA256SUMS"
    $downloaded = $false
    try {
      Invoke-WebRequest -UseBasicParsing -Uri $releaseUrl -OutFile $releaseZip
      Invoke-WebRequest -UseBasicParsing -Uri "$RepoBase/releases/latest/download/SHA256SUMS" -OutFile $sumsPath
      $downloaded = $true
    } catch {
      Write-Host "No verifiable release found; installing from source instead."
    }
    if ($downloaded) {
      # Outside try/catch on purpose: a bad checksum must stop the install
      $assetName = "sidekick-win32-$Arch.zip"
      $expected = Get-Content $sumsPath | ForEach-Object { $p = $_.Trim() -split "\s+"; if ($p.Count -eq 2 -and $p[1].TrimStart("*") -eq $assetName) { $p[0].ToLowerInvariant() } } | Select-Object -First 1
      $actual = (Get-FileHash -Path $releaseZip -Algorithm SHA256).Hash.ToLowerInvariant()
      if (-not $expected -or $actual -ne $expected) { throw "SHA256 verification failed for $assetName; nothing was installed." }
      Write-Host "Installing prebuilt Sidekick bundle (win32-$Arch)..."
      New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
      Expand-Archive -Path $releaseZip -DestinationPath $InstallDir -Force
      $builtHtml = Join-Path $InstallDir "dist\app.html"
      if (Test-Path $builtHtml) { (Get-Item $builtHtml).LastWriteTimeUtc = [DateTime]::UtcNow.AddSeconds(2) }
      $InstalledFromRelease = $true
    }

    if (-not $InstalledFromRelease) {
      $canClone = (Test-Path (Join-Path $InstallDir ".git")) -or -not (Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue)
      if ((Get-Command git -ErrorAction SilentlyContinue) -and $canClone) {
        if (Test-Path (Join-Path $InstallDir ".git")) {
          git -C $InstallDir pull --ff-only
        } else {
          New-Item -ItemType Directory -Force -Path (Split-Path -Parent $InstallDir) | Out-Null
          git clone $RepoUrl $InstallDir
        }
      } else {
        $mainZip = Join-Path $tmpSrc "main.zip"
        Invoke-WebRequest -UseBasicParsing -Uri "$RepoBase/archive/refs/heads/main.zip" -OutFile $mainZip
        $unpack = Join-Path $tmpSrc "unpack"
        Expand-Archive -Path $mainZip -DestinationPath $unpack -Force
        $inner = Get-ChildItem $unpack -Directory | Select-Object -First 1
        if (-not $inner) { throw "Unexpected source archive layout." }
        New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
        Get-ChildItem -LiteralPath $inner.FullName -Force | Copy-Item -Destination $InstallDir -Recurse -Force
      }
    }
  } finally {
    if (Test-Path $tmpSrc) { Remove-Item -Recurse -Force $tmpSrc }
  }
  $TargetDir = $InstallDir
}

$NeedNpm = -not (Test-Path (Join-Path $TargetDir "node_modules\@modelcontextprotocol\sdk"))
$NodeBin = Find-Node22 -TargetDir $TargetDir -NeedNpm $NeedNpm
if (-not $NodeBin) {
  $NodeBin = Install-PortableNode -TargetDir $TargetDir
}

& $NodeBin (Join-Path $TargetDir "scripts\install.mjs") @args
exit $LASTEXITCODE
