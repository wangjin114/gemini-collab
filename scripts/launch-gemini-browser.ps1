# Launch a dedicated, isolated Google Chrome or Microsoft Edge window for Gemini Web collaboration.
# Uses loopback-only CDP (127.0.0.1) and a separate user-data-dir per browser brand so daily profiles are untouched.
param(
  [ValidateSet("auto", "edge", "chrome")]
  [string]$Browser = "auto",
  [ValidateRange(1, 65535)]
  [int]$Port = 9333,
  [string]$ProfileDir = "",
  [string]$Url = "https://gemini.google.com/app"
)

$ErrorActionPreference = "Stop"

function Assert-PlainPath([string]$Path) {
  for ($item = [IO.DirectoryInfo]::new($Path); $null -ne $item; $item = $item.Parent) {
    if ((Test-Path -LiteralPath $item.FullName) -and
        ((Get-Item -Force -LiteralPath $item.FullName).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Linked browser profile paths are not supported."
    }
  }
}

$target = [Uri]$Url
if (-not $target.IsAbsoluteUri -or $target.Scheme -ne "https" -or
    $target.Host -ne "gemini.google.com" -or -not $target.IsDefaultPort -or
    $target.UserInfo -or $target.AbsolutePath -cnotmatch '^/(u/\d+/)?app(/(?!(?i:download)/?$)[\w-]+)?/?$' -or
    $Url -match '[\s"]') {
  throw "Expected an HTTPS Gemini app or conversation URL."
}

$edgeCandidates = @(
  "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
  "C:\Program Files\Microsoft\Edge\Application\msedge.exe",
  "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { $_ -and (Test-Path $_) }

$chromeCandidates = @(
  "C:\Program Files\Google\Chrome\Application\chrome.exe",
  "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
) | Where-Object { $_ -and (Test-Path $_) }

$edgeExe = $edgeCandidates | Select-Object -First 1
$chromeExe = $chromeCandidates | Select-Object -First 1

$selectedBrand = ""
$browserExe = $null

if ($env:GEMINI_BROWSER_PATH -and (Test-Path $env:GEMINI_BROWSER_PATH)) {
  $browserExe = $env:GEMINI_BROWSER_PATH
  $selectedBrand = if ($browserExe -match 'chrome' -and $browserExe -notmatch 'edge') { "chrome" } else { "edge" }
} elseif ($Browser -eq "chrome") {
  if ($chromeExe) { $browserExe = $chromeExe; $selectedBrand = "chrome" }
  elseif ($edgeExe) { Write-Warning "Google Chrome not found; falling back to Microsoft Edge."; $browserExe = $edgeExe; $selectedBrand = "edge" }
} elseif ($Browser -eq "edge") {
  if ($edgeExe) { $browserExe = $edgeExe; $selectedBrand = "edge" }
  elseif ($chromeExe) { Write-Warning "Microsoft Edge not found; falling back to Google Chrome."; $browserExe = $chromeExe; $selectedBrand = "chrome" }
} else {
  $edgeProf = Join-Path $env:USERPROFILE ".gemini\edge-gemini-profile"
  $chromeProf = Join-Path $env:USERPROFILE ".gemini\chrome-gemini-profile"
  if ((Test-Path $chromeProf) -and -not (Test-Path $edgeProf) -and $chromeExe) {
    $browserExe = $chromeExe; $selectedBrand = "chrome"
  } elseif ($edgeExe) {
    $browserExe = $edgeExe; $selectedBrand = "edge"
  } elseif ($chromeExe) {
    $browserExe = $chromeExe; $selectedBrand = "chrome"
  }
}

if (-not $browserExe) {
  Write-Error "Neither Google Chrome nor Microsoft Edge was found. Install one or set GEMINI_BROWSER_PATH."
  exit 1
}

if (-not $ProfileDir) {
  $ProfileDir = Join-Path $env:USERPROFILE ".gemini\$selectedBrand-gemini-profile"
}
$resolvedProfile = [System.IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ProfileDir))
Assert-PlainPath $resolvedProfile
$ProfileDir = $resolvedProfile

try {
  $existing = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2 -MaximumRedirection 0 -ErrorAction Stop
  Write-Warning "Port $Port already responds. Run gemini_web_doctor to verify the dedicated profile before use."
  exit 0
} catch {
  # Not running yet; launch cleanly
}

New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null

$args = @(
  ('"--user-data-dir={0}"' -f [System.IO.Path]::GetFullPath($ProfileDir)),
  "--remote-debugging-port=$Port",
  "--remote-debugging-address=127.0.0.1",
  "--window-size=1280,900",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  $Url
)

Start-Process -FilePath $browserExe -ArgumentList $args
Write-Host "Launched dedicated Gemini $selectedBrand on 127.0.0.1:$Port (profile: $ProfileDir)." -ForegroundColor Cyan
Write-Host "If not signed in yet, sign in once at gemini.google.com in that window." -ForegroundColor Yellow
