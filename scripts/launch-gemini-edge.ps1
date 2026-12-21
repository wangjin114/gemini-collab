# Backwards-compatible wrapper launching dedicated Microsoft Edge for Gemini Web.
param(
  [int]$Port = 9333,
  [string]$ProfileDir = "",
  [string]$Url = "https://gemini.google.com/app"
)
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
& (Join-Path $scriptDir "launch-gemini-browser.ps1") -Browser "edge" -Port $Port -ProfileDir $ProfileDir -Url $Url
