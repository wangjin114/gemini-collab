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

$profileDir = Join-Path $env:USERPROFILE ".gemini\edge-gemini-profile"
if ($RemoveProfile) {
  if (Test-Path $profileDir) {
    Remove-Item -Recurse -Force $profileDir
    Write-Host "Removed isolated Edge profile: $profileDir" -ForegroundColor Green
  }
} else {
  Write-Host "Kept isolated Edge profile ($profileDir) so your login persists if you reinstall. Pass -RemoveProfile to delete it." -ForegroundColor Cyan
}

$sessionsFile = Join-Path $env:USERPROFILE ".gemini\edge-gemini-sessions.json"
if ($RemoveSessions -and (Test-Path $sessionsFile)) {
  Remove-Item -Force $sessionsFile
  Write-Host "Removed session bindings file: $sessionsFile" -ForegroundColor Green
}

Write-Host "Uninstall complete. Restart Antigravity to unload the MCP server." -ForegroundColor Green
