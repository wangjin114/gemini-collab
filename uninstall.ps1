# Clean uninstaller for Gemini Collab (Edge Pro) Antigravity Plugin.
param(
  [string]$InstallDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\gemini-collab"),
  [switch]$RemoveProfile,
  [switch]$RemoveSessions
)

$ErrorActionPreference = "Stop"

if (Test-Path $InstallDir) {
  Remove-Item -Recurse -Force $InstallDir
  Write-Host "Removed plugin directory: $InstallDir" -ForegroundColor Green
} else {
  Write-Host "Plugin directory not found (already removed): $InstallDir" -ForegroundColor Yellow
}

$profileDirs = @(
  (Join-Path $env:USERPROFILE ".gemini\edge-gemini-profile"),
  (Join-Path $env:USERPROFILE ".gemini\chrome-gemini-profile")
)
if ($RemoveProfile) {
  foreach ($pd in $profileDirs) {
    if (Test-Path $pd) {
      Remove-Item -Recurse -Force $pd
      Write-Host "Removed isolated browser profile: $pd" -ForegroundColor Green
    }
  }
} else {
  Write-Host "Kept isolated Chrome/Edge profiles so your login persists if you reinstall. Pass -RemoveProfile to delete them." -ForegroundColor Cyan
}

$sessionsFile = Join-Path $env:USERPROFILE ".gemini\edge-gemini-sessions.json"
if ($RemoveSessions -and (Test-Path $sessionsFile)) {
  Remove-Item -Force $sessionsFile
  Write-Host "Removed session bindings file: $sessionsFile" -ForegroundColor Green
}

Write-Host "Uninstall complete. Restart Antigravity to unload the MCP server." -ForegroundColor Green
