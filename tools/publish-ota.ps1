# Publishes the current dist/ as an over-the-air web-bundle update.
# Builds the web app, zips dist/, computes SHA-256, uploads the zip to
# ubuntuserver:/home/jon/replay12-bundles via scp, then writes latest.json.
# The phone checks http://100.89.58.49:8787/bundle/latest.json (Tailscale).
#
# Usage:  pwsh -File tools/publish-ota.ps1 [-Notes "what changed"]
param(
  [string]$Notes = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$remoteDir = "/home/jon/replay12-bundles"
$remoteFile = "ubuntuserver:"
$baseUrl = "https://sync.tekonline.com.au/bundle"

Write-Host "==> building web app"
npm run build
if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }

# Next version: 1.0.<n+1> based on the latest manifest on the server
$currentVersion = $null
try {
  $raw = ssh -o BatchMode=yes ubuntuserver "cat $remoteDir/latest.json 2>/dev/null" 2>$null
  if ($raw) {
    $m = [regex]::Match(($raw -join "`n"), '"version"\s*:\s*"([^"]+)"')
    if ($m.Success) { $currentVersion = $m.Groups[1].Value }
  }
} catch { $currentVersion = $null }
$nextNum = 1
if ($currentVersion -match '^1\.0\.(\d+)$') { $nextNum = [int]$Matches[1] + 1 }
$version = "1.0.$nextNum"

Write-Host "==> publishing bundle $version (previous: $currentVersion)"

$tmp = Join-Path $env:TEMP "replay12-ota"
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$zipName = "bundle-$version.zip"
$zipPath = Join-Path $tmp $zipName
Remove-Item $zipPath -ErrorAction SilentlyContinue

Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory((Join-Path $root "dist"), $zipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)

$hash = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item $zipPath).Length
$url = "$baseUrl/$zipName"

$manifest = [ordered]@{
  version  = $version
  url      = $url
  checksum = $hash
  notes    = $Notes
  publishedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
} | ConvertTo-Json -Depth 4
$manifestPath = Join-Path $tmp "latest.json"
Set-Content -Path $manifestPath -Value $manifest -Encoding utf8NoBOM

Write-Host "==> uploading $zipName ($size bytes, sha256 $hash)"
scp -o BatchMode=yes $zipPath "${remoteFile}${remoteDir}/${zipName}"
if ($LASTEXITCODE -ne 0) { throw "scp bundle failed" }
scp -o BatchMode=yes $manifestPath "${remoteFile}${remoteDir}/latest.json"
if ($LASTEXITCODE -ne 0) { throw "scp manifest failed" }

# keep only the newest 8 zips
ssh -o BatchMode=yes ubuntuserver "cd $remoteDir && ls -1t bundle-*.zip 2>/dev/null | tail -n +9 | xargs -r rm -f"

# Verify from this PC over Tailscale
$verify = Invoke-RestMethod -Uri "$baseUrl/latest.json?t=$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())" -TimeoutSec 10
if ($verify.version -ne $version) { throw "manifest verification failed: server reports $($verify.version)" }

Write-Host ""
Write-Host "Published Replay 12 OTA bundle $version"
Write-Host "  url:      $url"
Write-Host "  checksum: $hash"
Write-Host "  size:     $size bytes"
Write-Host "The app checks on launch / foreground / every 5 min and stages the update for the next launch."
