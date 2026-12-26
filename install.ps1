# One-click Windows installer & non-destructive upgrader for Gemini Collab (Chrome & Edge).
param(
  [string]$InstallDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\gemini-collab"),
  [ValidateSet("auto", "edge", "chrome")]
  [string]$Browser = "auto",
  [ValidateSet("keep", "balanced", "gemini-first", "review-only")]
  [string]$CollabMode = "keep",
  [int]$EdgePort = 9333,
  [string]$DefaultModel = "neon",
  [string]$DefaultThinking = "high"
)

$ErrorActionPreference = "Stop"
$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error "Node.js (>= 20) is required. Please install Node.js 20+ first."
  exit 1
}

$nodeVerRaw = (& $nodeCmd.Source -v).Trim()
if ($nodeVerRaw -match '^v(\d+)') {
  $nodeMajor = [int]$Matches[1]
  if ($nodeMajor -lt 20) {
    Write-Error "Node.js >= 20 is required (found $nodeVerRaw). Please upgrade Node.js first."
    exit 1
  }
}


function Assert-PlainPath([string]$Path) {
  for ($item = [IO.DirectoryInfo]::new($Path); $null -ne $item; $item = $item.Parent) {
    if ((Test-Path -LiteralPath $item.FullName) -and
        ((Get-Item -Force -LiteralPath $item.FullName).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Linked installation paths are not supported."
    }
  }
}

function Get-UpgradeSnapshot([string]$Directory) {
  if (![IO.Directory]::Exists($Directory)) { return "absent" }
  Assert-PlainPath $Directory
  $hashes = foreach ($name in @("plugin.json", "mcp_config.json", "rules\AGENTS.local.md", "rules\AGENTS.local.md.bak")) {
    $file = Join-Path $Directory $name
    Assert-PlainPath $file
    if ([IO.File]::Exists($file)) {
      $sha = [Security.Cryptography.SHA256]::Create()
      try {
        [Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes($file)))
      } finally {
        $sha.Dispose()
      }
    } else {
      "absent"
    }
  }
  return ($hashes -join ",")
}

$target = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir))
if ($target -eq [IO.Path]::GetPathRoot($target)) { throw "Cannot install to a drive root." }
$target = $target.TrimEnd('\')
foreach ($cwd in @([Environment]::CurrentDirectory, $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.ProviderPath)) {
  if (($cwd.TrimEnd('\') + "\").StartsWith($target + "\", [StringComparison]::OrdinalIgnoreCase)) {
    throw "INSTALL_TARGET_BUSY_OR_DENIED: Change to a directory outside the plugin and retry."
  }
}
$parent = [IO.Path]::GetDirectoryName($target)
$state = [IO.Path]::Combine($parent, "." + [IO.Path]::GetFileName($target) + ".upgrade")
foreach ($location in @($target, $state)) {
  Assert-PlainPath $location
  if (($location + "\").StartsWith($SourceDir + "\", [StringComparison]::OrdinalIgnoreCase) -or
      ($SourceDir + "\").StartsWith($location + "\", [StringComparison]::OrdinalIgnoreCase)) {
    throw "Source and installation directories must not overlap."
  }
}
[void][IO.Directory]::CreateDirectory($state)
$lockFile = Join-Path $state "install.lock"
Assert-PlainPath $lockFile
$lock = [IO.File]::Open($lockFile, 'OpenOrCreate', 'ReadWrite', 'None')
$previous = Join-Path $state "previous"
$pending = Join-Path $state "pending"
$stage = Join-Path $state ("stage-" + [guid]::NewGuid().ToString("N"))
try {
  # A pending tree is newer than previous. It exists only between moving
  # the live tree aside and renaming it to previous, before publishing.
  foreach ($backup in @($pending, $previous)) {
    Assert-PlainPath $backup
    if ([IO.File]::Exists($backup)) { throw "Unexpected file in backup path." }
    if (![IO.Directory]::Exists($backup)) { continue }
    $oldPlugin = Join-Path $backup "plugin.json"
    if ([IO.File]::Exists($oldPlugin)) {
      Assert-PlainPath $oldPlugin
      if (([IO.File]::ReadAllText($oldPlugin) | ConvertFrom-Json).name -ne "gemini-collab") {
        throw "Unexpected backup directory."
      }
    } elseif ([IO.Directory]::GetFileSystemEntries($backup).Length) {
      throw "Missing backup manifest."
    }
    if (!(Test-Path -LiteralPath $target)) {
      [IO.Directory]::Move($backup, $target)
      Write-Host "Recovered previous installation after an interrupted upgrade."
    } elseif ($backup -eq $pending) {
      throw "INSTALL_RECOVERY_CONFLICT: Both pending and live directories exist. Inspect both before retrying."
    }
  }
  Write-Host "Installing Gemini Collab (v3.11.0) to $target (Node $nodeVerRaw, Browser: $Browser, CollabMode: $CollabMode)..." -ForegroundColor Cyan
  [void][IO.Directory]::CreateDirectory($stage)
  $snapshot = Get-UpgradeSnapshot $target
  $InstallDir = $stage
  $mcpPath = Join-Path $InstallDir "mcp_config.json"
  $serverEntry = Join-Path $target "server\index.mjs"

  $mergedEnv = [ordered]@{
    GEMINI_BROWSER              = $Browser
    GEMINI_EDGE_PORT            = "$EdgePort"
    GEMINI_DEFAULT_UI_MODE      = "task"
    GEMINI_DEFAULT_ROUTING_MODE = "manual"
    GEMINI_DEFAULT_MODEL        = $DefaultModel
    GEMINI_DEFAULT_THINKING     = $DefaultThinking
    GEMINI_DEFAULT_CALL_MODE    = "task"
  }

  $explicitEnvKeys = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  if ($PSBoundParameters.ContainsKey("Browser")) { [void]$explicitEnvKeys.Add("GEMINI_BROWSER") }
  if ($PSBoundParameters.ContainsKey("EdgePort")) { [void]$explicitEnvKeys.Add("GEMINI_EDGE_PORT") }
  if ($PSBoundParameters.ContainsKey("DefaultModel")) { [void]$explicitEnvKeys.Add("GEMINI_DEFAULT_MODEL") }
  if ($PSBoundParameters.ContainsKey("DefaultThinking")) { [void]$explicitEnvKeys.Add("GEMINI_DEFAULT_THINKING") }

  $mcpConfig = [ordered]@{
    mcpServers = [ordered]@{
      edge = [ordered]@{
        command = $nodeCmd.Source
        args    = @($serverEntry)
        env     = $mergedEnv
      }
    }
  }

  $mcpJson = $mcpConfig | ConvertTo-Json -Depth 5
  [System.IO.File]::WriteAllText($mcpPath, ($mcpJson + "`n"), [System.Text.UTF8Encoding]::new($false))

  & $nodeCmd.Source (Join-Path $SourceDir "prepare-install.mjs") $target $stage @($explicitEnvKeys)
  if ($LASTEXITCODE -ne 0) { throw "Could not prepare upgrade. Existing installation unchanged." }

  # Handle customizable division-of-labor override (rules\AGENTS.local.md)
  $localRulesPath = Join-Path $InstallDir "rules\AGENTS.local.md"
  $localRulesBackup = Join-Path $InstallDir "rules\AGENTS.local.md.bak"

  if ($CollabMode -eq "keep") {
    if (Test-Path -LiteralPath $localRulesPath) {
      Write-Host "Preserved existing custom division-of-labor rules in rules\AGENTS.local.md." -ForegroundColor DarkCyan
    }
  } elseif ($CollabMode -eq "balanced") {
    if (Test-Path -LiteralPath $localRulesPath) {
      [IO.File]::Copy($localRulesPath, $localRulesBackup, $true)
      Remove-Item -LiteralPath $localRulesPath -Force
      Write-Host "Switched to balanced default (previous rules\AGENTS.local.md backed up to AGENTS.local.md.bak)." -ForegroundColor DarkCyan
    } else {
      Write-Host "Using balanced default division of labor (rules\AGENTS.md)." -ForegroundColor DarkCyan
    }
  } else {
    if (Test-Path -LiteralPath $localRulesPath) {
      [IO.File]::Copy($localRulesPath, $localRulesBackup, $true)
      Write-Host "Backed up previous rules\AGENTS.local.md to AGENTS.local.md.bak." -ForegroundColor DarkCyan
    }

    if ($CollabMode -eq "gemini-first") {
      $overrideText = @"
# Gemini Collab Local Division of Labor Override (Preset: gemini-first)

- Route every task, including small edits, refactoring plans, and all image generation and image editing (preset: generate_image, with attachments for edits), to Gemini Web via gemini-collab_edge in async task mode by default (gemini_web_task_start + gemini_web_task_status), overriding the default rule that skips Gemini Web for small changes.
- Fall back to Antigravity local execution or built-in image tools only if Gemini Web quota is insufficient or the service is unavailable, and state the reason honestly.
- Antigravity keeps local file writes, builds, tests, Git operations, and final verification.
- Never send .env files, credentials, private keys, or cookies to Gemini Web.
"@
    } elseif ($CollabMode -eq "review-only") {
      $overrideText = @"
# Gemini Collab Local Division of Labor Override (Preset: review-only)

- Antigravity writes and edits all code, unit tests, and documentation directly in the local workspace.
- Use Gemini Web via gemini-collab_edge in async task mode by default (gemini_web_task_start + gemini_web_task_status) for independent diff, architecture, and bug reviews (presets: review_diff, arch_critique, bug_diagnosis), multimodal UI audits (preset: multimodal_ui), and image generation or editing (preset: generate_image).
- Never send .env files, credentials, private keys, or cookies to Gemini Web.
"@
    }

    [System.IO.File]::WriteAllText($localRulesPath, ($overrideText.TrimEnd() + "`n"), [System.Text.UTF8Encoding]::new($false))
    Write-Host "Applied '$CollabMode' division-of-labor preset to rules\AGENTS.local.md." -ForegroundColor Green
  }


  Write-Host "Verifying the staged MCP server..."
  Push-Location -LiteralPath (Join-Path $stage "server")
  try {
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed. Existing installation unchanged." }
    & $nodeCmd.Source --test test/stdio.test.mjs
    if ($LASTEXITCODE -ne 0) { throw "Staged MCP check failed." }
  } finally {
    Pop-Location
  }

  # Keep the previous tree intact. If the process dies between moves, the
  # next run restores it before doing any more installation work.
  if ((Get-UpgradeSnapshot $target) -ne $snapshot) {
    throw "Plugin settings changed during installation. Retry the upgrade."
  }
  $rollback = $null
  $archive = $null
  try {
    if ($snapshot -ne "absent") {
      try {
        [IO.Directory]::Move($target, $pending)
      } catch [IO.IOException], [UnauthorizedAccessException] {
        throw "INSTALL_TARGET_BUSY_OR_DENIED: Cannot move the plugin. Close hosts, MCP processes and terminals using it, check write access and retry. Backups unchanged."
      }
      $rollback = $pending
      if ((Get-UpgradeSnapshot $pending) -ne $snapshot) {
        throw "Plugin settings changed during directory switch."
      }
      Assert-PlainPath $previous
      if ([IO.Directory]::Exists($previous)) {
        $older = Join-Path $state ("backup-" + [guid]::NewGuid().ToString("N"))
        try {
          [IO.Directory]::Move($previous, $older)
        } catch [IO.IOException], [UnauthorizedAccessException] {
          throw "INSTALL_BACKUP_BUSY_OR_DENIED: Close programs using the previous backup, check write access and retry."
        }
        $archive = $older
      }
      [IO.Directory]::Move($pending, $previous)
      $rollback = $previous
    }
    [IO.Directory]::Move($stage, $target)
  } catch {
    if ($rollback -and !(Test-Path -LiteralPath $target)) {
      [IO.Directory]::Move($rollback, $target)
      if ($archive) { [IO.Directory]::Move($archive, $previous) }
    }
    throw
  }
  if ([IO.Directory]::Exists($previous)) { Write-Host "Previous installation saved in $previous" }
} finally {
  try {
    if ([IO.Directory]::Exists($stage) -and [IO.Path]::GetDirectoryName($stage) -eq $state -and
        [IO.Path]::GetFileName($stage) -match '^stage-[0-9a-f]{32}$') {
      Assert-PlainPath $stage
      try {
        Remove-Item -LiteralPath $stage -Recurse -Force
      } catch {
        Write-Warning "Could not clean up the staging directory: $stage"
      }
    }
  } finally {
    $lock.Dispose()
  }
}
Write-Host ""
Write-Host "Installation complete!" -ForegroundColor Green
Write-Host "1. Restart Antigravity (or toggle gemini-collab off/on) to reload the MCP server." -ForegroundColor Yellow
Write-Host "2. Run scripts\launch-gemini-browser.ps1 (or pass -Browser chrome / -Browser edge) once to sign in at gemini.google.com." -ForegroundColor Yellow
Write-Host "3. Customize division of labor anytime via '-CollabMode gemini-first|review-only|balanced' or by editing rules\AGENTS.local.md." -ForegroundColor Yellow
Write-Host "4. Verify in Antigravity by asking: 'Run gemini_web_doctor to verify Gemini Collab health'." -ForegroundColor Yellow
