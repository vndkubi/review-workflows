<#
.SYNOPSIS
  One-step setup of agent-review-workflows on Windows.

.DESCRIPTION
  Checks what arw needs and offers to install what is missing:
    required  Node LTS (22, 24 or 26) (npm comes with it), git, codex CLI (+ codex login)
    for PRs   GitHub CLI (+ gh auth login): GitHub PR reviews and publishing
    optional  JDK 17 (-WithJava): precise Java impact analysis (javac)
  Then runs `arw setup` (project files, -Preset fast|thorough) and `arw doctor`.
  It asks before every install (unless -Yes) and is safe to run again.
  Without admin rights it installs per user (winget --scope user, or a portable
  Node in %LOCALAPPDATA%\Programs\nodejs). -Byok: codex uses your own provider
  key (AI-SETUP.md step 3b), so no codex login is offered.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -CheckOnly
#>
param(
  [switch]$CheckOnly,   # report only: install and change nothing
  [switch]$Yes,         # install without asking
  [switch]$WithJava,    # also offer Temurin JDK 17
  [switch]$SkipLogin,   # do not run gh auth login / codex login
  [switch]$SkipDoctor,  # do not run arw doctor (it makes one tiny codex call)
  [switch]$Byok,        # codex uses a BYOK provider: no codex login
  [ValidateSet('', 'fast', 'thorough')]
  [string]$Preset = ''  # apply a preset: fast | thorough (see arw setup)
)

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
$summary = New-Object System.Collections.ArrayList

function Say($text) { Write-Host $text }
function Ok($name, $detail) { Write-Host ('  ok    {0,-14} {1}' -f $name, $detail) -ForegroundColor Green; [void]$summary.Add(@($name, 'ok', $detail)) }
function Miss($name, $detail) { Write-Host ('  MISS  {0,-14} {1}' -f $name, $detail) -ForegroundColor Yellow; [void]$summary.Add(@($name, 'missing', $detail)) }
function Has($cmd) { return [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }

function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Ask($question) {
  if ($CheckOnly) { return $false }
  if ($Yes) { return $true }
  $answer = Read-Host "$question [y/N]"
  return ($answer -match '^(y|yes)$')
}

function Is-Admin {
  return ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
$IsAdmin = Is-Admin

function Install-Winget($id, $what) {
  if (-not (Has 'winget')) {
    Say "  winget is not available: install $what yourself, then run this script again."
    return $false
  }
  $wingetArgs = @('install', '--id', $id, '-e', '--accept-source-agreements', '--accept-package-agreements')
  # Without admin rights a machine-wide installer needs a UAC prompt that cannot succeed.
  if (-not $IsAdmin) { $wingetArgs += @('--scope', 'user') }
  & winget @wingetArgs | Out-Host
  $code = $LASTEXITCODE
  Refresh-Path
  if ($code -ne 0) { Say "  winget could not install $what (exit $code): install it yourself, then run this script again." }
  return ($code -eq 0)
}

# Node without admin rights or winget: the official zip, checked against the
# release's SHASUMS256.txt, unpacked under %LOCALAPPDATA% and put on the user Path.
function Install-PortableNode {
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $base = 'https://nodejs.org/dist/latest-v26.x'
    $sums = (Invoke-WebRequest -UseBasicParsing "$base/SHASUMS256.txt").Content
    $line = ($sums -split "`n") | Where-Object { $_ -match '^([0-9a-f]{64})\s+(node-v26\.[\d.]+-win-x64\.zip)\s*$' } | Select-Object -First 1
    if (-not $line -or $line -notmatch '^([0-9a-f]{64})\s+(\S+)') { Say '  could not find the Node zip in SHASUMS256.txt'; return $false }
    $hash = $Matches[1]; $file = $Matches[2]
    $zip = Join-Path $env:TEMP $file
    Say "  downloading $base/$file"
    Invoke-WebRequest -UseBasicParsing "$base/$file" -OutFile $zip
    $got = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
    if ($got -ne $hash) { Say "  checksum mismatch for $file (expected $hash, got $got): not installed"; Remove-Item $zip -Force; return $false }
    $unpack = Join-Path $env:TEMP 'arw-node-unpack'
    if (Test-Path $unpack) { Remove-Item $unpack -Recurse -Force }
    Expand-Archive -Path $zip -DestinationPath $unpack -Force
    $dest = Join-Path $env:LOCALAPPDATA 'Programs\nodejs'
    if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
    New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
    Move-Item (Get-ChildItem $unpack -Directory | Select-Object -First 1).FullName $dest
    Remove-Item $zip, $unpack -Recurse -Force
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    # npm -g puts the codex shim in %APPDATA%\npm; the Node MSI adds it to Path, the zip does not.
    $npmBin = Join-Path $env:APPDATA 'npm'
    $parts = @($userPath -split ';' | Where-Object { $_ })
    $add = @($dest, $npmBin) | Where-Object { $parts -notcontains $_ }
    if ($add) { [Environment]::SetEnvironmentVariable('Path', (@($add) + $parts) -join ';', 'User') }
    Refresh-Path
    Say "  Node installed for this user in $dest"
    return $true
  } catch {
    Say "  portable Node install failed: $($_.Exception.Message)"
    return $false
  }
}

function Test-NodeSupport {
  if (-not (Has 'node')) { return $false }
  & node (Join-Path $Root 'src\lib\node-support.js')
  return $LASTEXITCODE -eq 0
}

function Codex-Js {
  return (Join-Path $env:APPDATA 'npm\node_modules\@openai\codex\bin\codex.js')
}

# Found only when it can run: the npm package needs node.
function Codex-Found {
  if ($env:CODEX_BIN -and (Test-Path $env:CODEX_BIN)) { return $true }
  if ((Test-Path (Codex-Js)) -and (Has 'node')) { return $true }
  return (Has 'codex')
}

function Run-Codex {
  # The npm shim is a .cmd; run the package's JS entry with node when it is there.
  if ((Test-Path (Codex-Js)) -and (Has 'node')) { & node (Codex-Js) @args } else { & codex @args }
}

Say ''
Say "agent-review-workflows setup ($Root)"
if ($CheckOnly) { Say '(check only: nothing is installed or changed)' }
if ($IsAdmin) { Say 'admin: yes' } else { Say 'admin: no (per-user installs)' }
Say ''
Say 'Tools'

# Node LTS (22, 24 or 26) (the runtime; npm comes with it)
if (-not (Test-NodeSupport) -and (Has 'winget')) {
  if (Ask 'Node LTS (22, 24 or 26) is required. Install Node LTS with winget?') { [void](Install-Winget 'OpenJS.NodeJS.LTS' 'Node LTS (22, 24 or 26)') }
}
if (-not (Test-NodeSupport)) {
  if (Ask 'Install Node 26 for this user only (zip from nodejs.org, checksum-checked, no admin rights)?') { [void](Install-PortableNode) }
}
if ((Test-NodeSupport)) { Ok 'node' (& node --version) } else { Miss 'node' 'Node LTS (22, 24 or 26) is required: https://nodejs.org' }

# git
if (-not (Has 'git')) {
  if (Ask 'git is required. Install Git with winget?') { [void](Install-Winget 'Git.Git' 'Git') }
}
if (Has 'git') { Ok 'git' (& git --version) } else { Miss 'git' 'required: winget install Git.Git, or Portable Git from https://git-scm.com/download/win (no admin rights)' }

# codex CLI (every model call)
if (-not (Codex-Found)) {
  if ((Has 'npm') -and (Ask 'The codex CLI is required. Install it with npm i -g @openai/codex?')) {
    & npm i -g '@openai/codex'
    Refresh-Path
  }
}
if (Codex-Found) { Ok 'codex' ((Run-Codex --version) | Select-Object -First 1) } else { Miss 'codex' 'required: npm i -g @openai/codex' }

# GitHub CLI (PR reviews and publishing)
if (-not (Has 'gh')) {
  if (Ask 'GitHub CLI is needed to review GitHub PRs. Install it with winget?') { [void](Install-Winget 'GitHub.cli' 'GitHub CLI') }
}
if (Has 'gh') { Ok 'gh' ((& gh --version) | Select-Object -First 1) } else { Miss 'gh' 'needed for GitHub PRs: winget install GitHub.cli, or the zip from https://github.com/cli/cli/releases (no admin rights)' }

# Optional: JDK 17
$hasJdk = Has 'javac'
if (-not $hasJdk -and $WithJava) {
  if (Ask 'Install Temurin JDK 17 with winget?') { $hasJdk = Install-Winget 'EclipseAdoptium.Temurin.17.JDK' 'a JDK 17'; $hasJdk = Has 'javac' }
}
if ($hasJdk) { Ok 'jdk' ((& javac -version 2>$null) | Select-Object -First 1) } else { Say '  --    jdk            optional (-WithJava): without it Java impact uses the structural index; set ARW_JAVA_AST=off to silence doctor' }

if (-not $SkipLogin) {
  Say ''
  Say 'Sign-in'
  if (Has 'gh') {
    & gh auth status *> $null
    if ($LASTEXITCODE -eq 0) { Ok 'gh auth' 'signed in' }
    elseif (Ask 'Sign in to GitHub now (gh auth login)?') { & gh auth login }
    else { Miss 'gh auth' 'run: gh auth login' }
  }
  if (Codex-Found) {
    Run-Codex login status *> $null
    if ($LASTEXITCODE -eq 0) { Ok 'codex login' 'signed in' }
    elseif ($Byok) {
      Say '  BYOK: no codex login. What it needs (AI-SETUP.md step 3b):'
      Say '    1. your provider in %USERPROFILE%\.codex\config.toml (model_provider, [model_providers.<id>] with env_key)'
      Say '    2. the env_key variable set by you (setx NAME value), then a new terminal'
      Say '    3. CODEX_USE_USER_CONFIG=1 and CODEX_MODEL=<provider model> in .env'
      Say '    4. node src/cli/arw.js doctor --provider (a few tiny calls)'
    }
    elseif (Ask 'Sign in with a ChatGPT/codex subscription now (codex login)? n = BYOK, see AI-SETUP.md step 3b') { Run-Codex login }
    else { Miss 'codex login' 'run: codex login (subscription), or set up BYOK (AI-SETUP.md step 3b, then -Byok)' }
  }
}

# Project files and the preset: the same core as the dashboard's setup wizard.
if ((Test-NodeSupport)) {
  Say ''
  Say 'arw setup'
  $setupArgs = @('setup')
  if ($CheckOnly) { $setupArgs += '--check' }
  elseif ($Preset) { $setupArgs += @('--preset', $Preset) }
  & node (Join-Path $Root 'src\cli\arw.js') @setupArgs
}

if (-not $SkipDoctor -and -not $CheckOnly -and (Test-NodeSupport)) {
  Say ''
  Say 'arw doctor (one tiny codex call)'
  & node (Join-Path $Root 'src\cli\arw.js') doctor
}

$missing = @($summary | Where-Object { $_[1] -eq 'missing' })
Say ''
if ($missing.Count) {
  Say ('Still missing: ' + (($missing | ForEach-Object { $_[0] }) -join ', ') + '. Install them and run this script again.')
} else {
  Say 'Ready. Next:'
}
Say '  add a repository   node src\cli\arw.js project onboard <folder>   (or edit config\repos.json)'
Say '  open the dashboard npm start'
Say '  review a PR        node src\cli\arw.js review --repo owner/name --pr <n>'
if ($missing.Count) { exit 1 } else { exit 0 }
