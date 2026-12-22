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

Write-Host "Installing Gemini Collab (v3.4.0) to $InstallDir (Node $nodeVerRaw, Browser: $Browser, CollabMode: $CollabMode)..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

foreach ($rel in @("plugin.json", "README.md", "README.zh-CN.md", "CHANGELOG.md", "LICENSE")) {
  $srcFile = Join-Path $SourceDir $rel
  if (Test-Path $srcFile) {
    Copy-Item -Force $srcFile (Join-Path $InstallDir $rel)
  }
}

foreach ($sub in @("assets", "rules", "skills", "scripts", "server", "templates")) {
  $srcSub = Join-Path $SourceDir $sub
  if (Test-Path $srcSub) {
    $dstSub = Join-Path $InstallDir $sub
    New-Item -ItemType Directory -Force -Path $dstSub | Out-Null
    Get-ChildItem -Path $srcSub | Where-Object {
      -not ($sub -eq "rules" -and ($_.Name -eq "AGENTS.local.md" -or $_.Name -eq "AGENTS.local.md.bak")) -and
      -not ($sub -eq "server" -and $_.Name -eq "node_modules")
    } | ForEach-Object {
      Copy-Item -Recurse -Force $_.FullName $dstSub
    }
  }
}

# Handle customizable division-of-labor override (rules\AGENTS.local.md)
$localRulesPath = Join-Path $InstallDir "rules\AGENTS.local.md"
$localRulesBackup = Join-Path $InstallDir "rules\AGENTS.local.md.bak"

if ($CollabMode -eq "keep") {
  if (Test-Path $localRulesPath) {
    Write-Host "Preserved existing custom division-of-labor rules in rules\AGENTS.local.md." -ForegroundColor DarkCyan
  }
} elseif ($CollabMode -eq "balanced") {
  if (Test-Path $localRulesPath) {
    Copy-Item -Force $localRulesPath $localRulesBackup
    Remove-Item -Force $localRulesPath
    Write-Host "Switched to balanced default (previous rules\AGENTS.local.md backed up to AGENTS.local.md.bak)." -ForegroundColor DarkCyan
  } else {
    Write-Host "Using balanced default division of labor (rules\AGENTS.md)." -ForegroundColor DarkCyan
  }
} else {
  if (Test-Path $localRulesPath) {
    Copy-Item -Force $localRulesPath $localRulesBackup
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

# Preserve existing custom env overrides when upgrading an existing installation
$mcpPath = Join-Path $InstallDir "mcp_config.json"
$serverEntry = Join-Path $InstallDir "server\index.mjs"

$mergedEnv = [ordered]@{
  GEMINI_BROWSER           = $Browser
  GEMINI_EDGE_PORT         = "$EdgePort"
  GEMINI_DEFAULT_UI_MODE   = "task"
  GEMINI_DEFAULT_MODEL     = $DefaultModel
  GEMINI_DEFAULT_THINKING  = $DefaultThinking
  GEMINI_DEFAULT_CALL_MODE = "task"
}

$explicitEnvKeys = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
if ($PSBoundParameters.ContainsKey("Browser")) { [void]$explicitEnvKeys.Add("GEMINI_BROWSER") }
if ($PSBoundParameters.ContainsKey("EdgePort")) { [void]$explicitEnvKeys.Add("GEMINI_EDGE_PORT") }
if ($PSBoundParameters.ContainsKey("DefaultModel")) { [void]$explicitEnvKeys.Add("GEMINI_DEFAULT_MODEL") }
if ($PSBoundParameters.ContainsKey("DefaultThinking")) { [void]$explicitEnvKeys.Add("GEMINI_DEFAULT_THINKING") }

if (Test-Path $mcpPath) {
  try {
    $existingRaw = [System.IO.File]::ReadAllText($mcpPath, [System.Text.Encoding]::UTF8)
    $existingCfg = $existingRaw | ConvertFrom-Json
    $existingEnv = $existingCfg.mcpServers.edge.env
    if ($existingEnv) {
      foreach ($prop in $existingEnv.PSObject.Properties) {
        if (-not $explicitEnvKeys.Contains($prop.Name) -and $null -ne $prop.Value -and "$($prop.Value)".Trim() -ne "") {
          $mergedEnv[$prop.Name] = "$($prop.Value)"
        }
      }
      Write-Host "Preserved existing custom env settings from previous mcp_config.json (explicit CLI arguments take precedence)." -ForegroundColor DarkCyan
    }
  } catch {
    Write-Warning "Could not parse existing mcp_config.json; regenerating cleanly."
  }
}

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

Write-Host "Installing MCP server dependencies..." -ForegroundColor Cyan
Push-Location (Join-Path $InstallDir "server")
try {
  if (Test-Path "package-lock.json") {
    npm ci --omit=dev --no-audit --no-fund
  } else {
    npm install --omit=dev --no-audit --no-fund
  }
  if ($LASTEXITCODE -ne 0) {
    throw "npm dependency installation failed with exit code $LASTEXITCODE."
  }
} finally {
  Pop-Location
}

Write-Host ""
Write-Host "Installation complete!" -ForegroundColor Green
Write-Host "1. Restart Antigravity (or toggle gemini-collab off/on) to reload the MCP server." -ForegroundColor Yellow
Write-Host "2. Run scripts\launch-gemini-browser.ps1 (or pass -Browser chrome / -Browser edge) once to sign in at gemini.google.com." -ForegroundColor Yellow
Write-Host "3. Customize division of labor anytime via '-CollabMode gemini-first|review-only|balanced' or by editing rules\AGENTS.local.md." -ForegroundColor Yellow
Write-Host "4. Verify in Antigravity by asking: 'Run gemini_web_doctor to verify Gemini Collab health'." -ForegroundColor Yellow
