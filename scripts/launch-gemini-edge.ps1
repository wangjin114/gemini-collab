# Launch a dedicated, isolated Microsoft Edge window for Gemini Web collaboration.
# Uses loopback-only CDP (127.0.0.1) and a separate user-data-dir so it never touches daily Edge profiles.
param(
  [int]$Port = 9333,
  [string]$ProfileDir = (Join-Path $env:USERPROFILE ".gemini\edge-gemini-profile"),
  [string]$Url = "https://gemini.google.com/app"
)

$candidates = @(
  $env:GEMINI_EDGE_PATH,
  "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
  "C:\Program Files\Microsoft\Edge\Application\msedge.exe",
  "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { $_ -and (Test-Path $_) }

$edgeExe = $candidates | Select-Object -First 1
if (-not $edgeExe) {
  Write-Error "Microsoft Edge executable (msedge.exe) not found."
  exit 1
}

try {
  $existing = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
  Write-Host "Dedicated Gemini Edge is already running on 127.0.0.1:$Port ($($existing.Browser))." -ForegroundColor Green
  exit 0
} catch {
  # Not running yet; launch cleanly
}

New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null

$args = @(
  "--user-data-dir=$ProfileDir",
  "--remote-debugging-port=$Port",
  "--remote-debugging-address=127.0.0.1",
  "--no-first-run",
  "--no-default-browser-check",
  $Url
)

Start-Process -FilePath $edgeExe -ArgumentList $args
Write-Host "Launched dedicated Gemini Edge on 127.0.0.1:$Port (profile: $ProfileDir)." -ForegroundColor Cyan
Write-Host "If not signed in yet, sign in once at gemini.google.com in that Edge window." -ForegroundColor Yellow
