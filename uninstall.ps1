# Safe uninstaller for Gemini Collab (Chrome & Edge) Antigravity Plugin.
param(
  [string]$InstallDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\gemini-collab"),
  [switch]$RemoveProfile,
  [switch]$RemoveSessions,
  [switch]$KeepBackups
)

$ErrorActionPreference = "Stop"

function Assert-PlainPath([string]$Path) {
  for ($item = [IO.DirectoryInfo]::new($Path); $null -ne $item; $item = $item.Parent) {
    if ((Test-Path -LiteralPath $item.FullName) -and
        ((Get-Item -Force -LiteralPath $item.FullName).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Linked installation paths are not supported."
    }
  }
}

function Assert-CollabDirectory([string]$Directory, [bool]$AllowEmpty = $false) {
  if (![IO.Directory]::Exists($Directory)) { return }
  Assert-PlainPath $Directory
  $manifest = Join-Path $Directory "plugin.json"
  if ([IO.File]::Exists($manifest)) {
    Assert-PlainPath $manifest
    $parsed = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    if ($parsed.name -ne "gemini-collab") {
      throw "Target directory belongs to a different plugin."
    }
  } elseif (!$AllowEmpty -and [IO.Directory]::GetFileSystemEntries($Directory).Length -gt 0) {
    throw "Refusing to remove a non-empty directory without a gemini-collab plugin.json manifest."
  }
}

$target = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir))
if ($target -eq [IO.Path]::GetPathRoot($target)) { throw "Cannot uninstall a drive root." }
$target = $target.TrimEnd('\')
$parent = [IO.Path]::GetDirectoryName($target)
$state = [IO.Path]::Combine($parent, "." + [IO.Path]::GetFileName($target) + ".upgrade")

foreach ($location in @($target, $state)) {
  Assert-PlainPath $location
  foreach ($cwd in @([Environment]::CurrentDirectory, $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.ProviderPath)) {
    if (($cwd.TrimEnd('\') + "\").StartsWith($location + "\", [StringComparison]::OrdinalIgnoreCase)) {
      throw "INSTALL_TARGET_BUSY_OR_DENIED: Change to a directory outside the plugin and retry."
    }
  }
}

Assert-CollabDirectory $target $false

$lock = $null
try {
  if ([IO.Directory]::Exists($state)) {
    $lockFile = Join-Path $state "install.lock"
    Assert-PlainPath $lockFile
    $lock = [IO.File]::Open($lockFile, 'OpenOrCreate', 'ReadWrite', 'None')
    foreach ($entry in [IO.Directory]::GetDirectories($state)) {
      $leaf = [IO.Path]::GetFileName($entry)
      if ($leaf -eq "previous" -or $leaf -eq "pending" -or $leaf -like "backup-*") {
        Assert-CollabDirectory $entry $true
      } else {
        Assert-PlainPath $entry
      }
    }
  }

  if ([IO.Directory]::Exists($target)) {
    try {
      Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction Stop
      Write-Host "Removed plugin directory: $target" -ForegroundColor Green
    } catch {
      throw "INSTALL_TARGET_BUSY_OR_DENIED: Cannot remove $target. Close hosts, MCP processes and terminals using it, then retry."
    }
  } else {
    Write-Host "Plugin directory not found (already removed): $target" -ForegroundColor Yellow
  }
} finally {
  if ($null -ne $lock) { $lock.Dispose() }
}

if ([IO.Directory]::Exists($state)) {
  if ($KeepBackups) {
    Write-Host "Kept upgrade backups in: $state" -ForegroundColor Cyan
  } else {
    try {
      Remove-Item -LiteralPath $state -Recurse -Force -ErrorAction Stop
      Write-Host "Removed upgrade backup state: $state" -ForegroundColor Green
    } catch {
      throw "INSTALL_BACKUP_BUSY_OR_DENIED: Cannot remove $state. Close programs using the backup directory and retry."
    }
  }
}

$profileDirs = @(
  (Join-Path $env:USERPROFILE ".gemini\edge-gemini-profile"),
  (Join-Path $env:USERPROFILE ".gemini\chrome-gemini-profile")
)
if ($RemoveProfile) {
  foreach ($pd in $profileDirs) {
    Assert-PlainPath $pd
    if (Test-Path -LiteralPath $pd) {
      Remove-Item -LiteralPath $pd -Recurse -Force -ErrorAction Stop
      Write-Host "Removed isolated browser profile: $pd" -ForegroundColor Green
    }
  }
} else {
  Write-Host "Kept isolated Chrome/Edge profiles so your login persists if you reinstall. Pass -RemoveProfile to delete them." -ForegroundColor Cyan
}

if ($RemoveSessions) {
  $sessionsBase = if ($env:GEMINI_EDGE_SESSIONS_FILE) {
    [IO.Path]::GetFullPath($env:GEMINI_EDGE_SESSIONS_FILE)
  } else {
    Join-Path $env:USERPROFILE ".gemini\edge-gemini-sessions.json"
  }
  foreach ($artifact in @($sessionsBase, "$sessionsBase.lock", "$sessionsBase.tasks", "$sessionsBase.history")) {
    Assert-PlainPath $artifact
    if (Test-Path -LiteralPath $artifact) {
      Remove-Item -LiteralPath $artifact -Recurse -Force -ErrorAction Stop
      Write-Host "Removed session state: $artifact" -ForegroundColor Green
    }
  }
}

if (Test-Path -LiteralPath (Join-Path $env:USERPROFILE ".gemini\collab-accounts")) {
  Write-Host "Named account profiles and sessions under .gemini\collab-accounts were retained." -ForegroundColor Cyan
}
Write-Host "Uninstall complete. Restart Antigravity to unload the MCP server." -ForegroundColor Green
