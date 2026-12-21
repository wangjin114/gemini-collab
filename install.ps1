# One-click Windows installer for Gemini Collab (Edge Pro) Antigravity Plugin.
param(
  [string]$InstallDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\gemini-collab"),
  [int]$EdgePort = 9333,
  [string]$DefaultModel = "neon",
  [string]$DefaultThinking = "high"
)

$ErrorActionPreference = "Stop"
$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error "Node.js (>= 20) is required. Please install Node.js first."
  exit 1
}

Write-Host "Installing Gemini Collab plugin to $InstallDir ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

foreach ($rel in @("plugin.json", "README.md", "LICENSE")) {
  Copy-Item -Force (Join-Path $SourceDir $rel) (Join-Path $InstallDir $rel)
}

foreach ($sub in @("assets", "rules", "skills", "scripts", "server")) {
  $srcSub = Join-Path $SourceDir $sub
  $dstSub = Join-Path $InstallDir $sub
  New-Item -ItemType Directory -Force -Path $dstSub | Out-Null
  Copy-Item -Recurse -Force (Join-Path $srcSub "*") $dstSub
}

# Generate machine-specific mcp_config.json using current user's node.exe and profile path
$profileDir = Join-Path $env:USERPROFILE ".gemini\edge-gemini-profile"
$serverEntry = Join-Path $InstallDir "server\index.mjs"
$mcpConfig = @{
  mcpServers = @{
    edge = @{
      command = $nodeCmd.Source
      args = @($serverEntry)
      env = @{
        GEMINI_EDGE_PORT = "$EdgePort"
        GEMINI_EDGE_PROFILE = $profileDir
        GEMINI_DEFAULT_MODEL = $DefaultModel
        GEMINI_DEFAULT_THINKING = $DefaultThinking
      }
    }
  }
}
$mcpJson = $mcpConfig | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText((Join-Path $InstallDir "mcp_config.json"), ($mcpJson + "`n"), [System.Text.UTF8Encoding]::new($false))

Write-Host "Installing MCP server dependencies..." -ForegroundColor Cyan
Push-Location (Join-Path $InstallDir "server")
try {
  npm install --no-audit --no-fund
} finally {
  Pop-Location
}

Write-Host ""
Write-Host "Installation complete!" -ForegroundColor Green
Write-Host "1. Restart Antigravity (or refresh plugins) to load gemini-collab." -ForegroundColor Yellow
Write-Host "2. Run scripts\launch-gemini-edge.ps1 once to sign in to gemini.google.com in your isolated Edge profile." -ForegroundColor Yellow
