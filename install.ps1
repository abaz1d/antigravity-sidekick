$ErrorActionPreference = "Stop"

# Sidekick one-command installer for Windows PowerShell.
# Works either from an existing local checkout (anywhere on disk) or via irm ... | iex.

$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$InstallDir = if ($env:SIDEKICK_DIR) { $env:SIDEKICK_DIR } else { Join-Path $env:LOCALAPPDATA "sidekick" }
$DefaultRepoUrl = "https://github.com/abaz1d/antigravity-sidekick.git"
$RepoUrl = if ($env:SIDEKICK_REPO) { $env:SIDEKICK_REPO } else { $DefaultRepoUrl }

function Find-Node26 {
  $candidates = @()
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $candidates += $cmd.Source }
  $candidates += (Join-Path $env:ProgramFiles "nodejs\node.exe")
  if ($env:LOCALAPPDATA) {
    $miseDir = Join-Path $env:LOCALAPPDATA "mise\installs\node"
    if (Test-Path $miseDir) {
      Get-ChildItem $miseDir -Directory | ForEach-Object { $candidates += (Join-Path $_.FullName "node.exe") }
    }
  }
  if ($env:NVM_HOME -and (Test-Path $env:NVM_HOME)) {
    Get-ChildItem $env:NVM_HOME -Directory | ForEach-Object { $candidates += (Join-Path $_.FullName "node.exe") }
  }
  $candidates += (Join-Path $HOME "scoop\apps\nodejs\current\node.exe")

  foreach ($bin in ($candidates | Select-Object -Unique)) {
    if ($bin -and (Test-Path $bin)) {
      try {
        $major = [int](& $bin -p "parseInt(process.versions.node, 10)" 2>$null)
        if ($major -ge 26) { return $bin }
      } catch {}
    }
  }
  return $null
}

if ((Test-Path (Join-Path $ScriptDir "plugin.json")) -and (Test-Path (Join-Path $ScriptDir "scripts\install.mjs"))) {
  $TargetDir = $ScriptDir
} else {
  if (-not $RepoUrl) {
    throw "Run this script inside a Sidekick checkout, or set `$env:SIDEKICK_REPO='<git-url>'."
  }
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    throw "git is required."
  }
  if (Test-Path (Join-Path $InstallDir ".git")) {
    git -C $InstallDir pull --ff-only
  } else {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $InstallDir) | Out-Null
    git clone $RepoUrl $InstallDir
  }
  $TargetDir = $InstallDir
}

$NodeBin = Find-Node26
if (-not $NodeBin) {
  throw "Node.js 26+ is required. Install Node.js 26+ from https://nodejs.org or via mise."
}

& $NodeBin (Join-Path $TargetDir "scripts\install.mjs") @args
exit $LASTEXITCODE
