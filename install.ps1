# One-click Windows installer & non-destructive upgrader for Gemini Collab (Chrome & Edge).
param(
  [string]$InstallDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\gemini-collab"),
  [ValidateSet("auto", "edge", "chrome")]
  [string]$Browser = "auto",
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

Write-Host "Installing Gemini Collab (v3.2.0) to $InstallDir (Node $nodeVerRaw, Browser: $Browser)..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

foreach ($rel in @("plugin.json", "README.md", "README.zh-CN.md", "CHANGELOG.md", "LICENSE")) {
  $srcFile = Join-Path $SourceDir $rel
  if (Test-Path $srcFile) {
    Copy-Item -Force $srcFile (Join-Path $InstallDir $rel)
  }
}

foreach ($sub in @("assets", "rules", "skills", "scripts", "server")) {
  $srcSub = Join-Path $SourceDir $sub
  if (Test-Path $srcSub) {
    $dstSub = Join-Path $InstallDir $sub
    New-Item -ItemType Directory -Force -Path $dstSub | Out-Null
    Copy-Item -Recurse -Force (Join-Path $srcSub "*") $dstSub
  }
}

# Preserve existing custom env overrides when upgrading an existing installation
$mcpPath = Join-Path $InstallDir "mcp_config.json"
$serverEntry = Join-Path $InstallDir "server\index.mjs"

$mergedEnv = [ordered]@{
  GEMINI_BROWSER          = $Browser
  GEMINI_EDGE_PORT        = "$EdgePort"
  GEMINI_DEFAULT_MODEL    = $DefaultModel
  GEMINI_DEFAULT_THINKING = $DefaultThinking
}

if (Test-Path $mcpPath) {
  try {
    $existingRaw = [System.IO.File]::ReadAllText($mcpPath, [System.Text.Encoding]::UTF8)
    $existingCfg = $existingRaw | ConvertFrom-Json
    $existingEnv = $existingCfg.mcpServers.edge.env
    if ($existingEnv) {
      foreach ($prop in $existingEnv.PSObject.Properties) {
        if ($null -ne $prop.Value -and "$($prop.Value)".Trim() -ne "") {
          $mergedEnv[$prop.Name] = "$($prop.Value)"
        }
      }
      Write-Host "Preserved existing custom env settings from previous mcp_config.json." -ForegroundColor DarkCyan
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
} finally {
  Pop-Location
}

Write-Host ""
Write-Host "Installation complete!" -ForegroundColor Green
Write-Host "1. Restart Antigravity (or toggle gemini-collab off/on) to reload the MCP server." -ForegroundColor Yellow
Write-Host "2. Run scripts\launch-gemini-browser.ps1 (or pass -Browser chrome / -Browser edge) once to sign in at gemini.google.com." -ForegroundColor Yellow
Write-Host "3. Verify in Antigravity by asking: 'Run gemini_web_doctor to verify Gemini Collab health'." -ForegroundColor Yellow
