# Reads the Cloudinary API secret, checks it with Cloudinary, and only then saves
# it to the Worker. The secret is never printed or written to a file.
#   -FromClipboard   read the copied value directly instead of pasting at a prompt
param([switch]$FromClipboard)

$ErrorActionPreference = "Stop"
$worker = Join-Path $PSScriptRoot "..\worker"
$config = Get-Content (Join-Path $worker "wrangler.toml") -Raw
$cloud = [regex]::Match($config, 'CLOUDINARY_CLOUD_NAME\s*=\s*"([^"]+)"').Groups[1].Value
$key = [regex]::Match($config, 'CLOUDINARY_API_KEY\s*=\s*"([^"]+)"').Groups[1].Value

Write-Host "Cloud name: $cloud"
Write-Host "API key:    $key"

if ($FromClipboard) {
    $raw = [string](Get-Clipboard -Raw)
} else {
    Write-Host "Paste the API SECRET for this API key (right-click), then press Enter."
    $secure = Read-Host "API secret" -AsSecureString
    $raw = (New-Object System.Net.NetworkCredential("", $secure)).Password
}

$secret = $raw.Trim()
Write-Host "Received $($secret.Length) characters."
if ($raw.Length -ne $secret.Length) { Write-Host "(Removed $($raw.Length - $secret.Length) space or line-break characters from the ends.)" }

# Only reject things that can never be part of a secret. Cloudinary decides the rest.
if (-not $secret) {
    Write-Host "Not saved: nothing was received." -ForegroundColor Red
    exit 1
}
if ($secret -match '[^\x21-\x7e]|["''*]|cloudinary:') {
    Write-Host "Not saved: the value contains spaces, line breaks, control characters, quotes, asterisks or 'cloudinary:'. Copy only the revealed secret." -ForegroundColor Red
    exit 1
}

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$basic = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("${key}:${secret}"))
try {
    Invoke-RestMethod "https://api.cloudinary.com/v1_1/$cloud/ping" -Headers @{ Authorization = "Basic $basic" } | Out-Null
} catch {
    $reason = $_.Exception.Message
    if ($_.ErrorDetails.Message) { $reason = "$reason $($_.ErrorDetails.Message)" }
    $reason = $reason.Replace($secret, "[hidden]").Replace($basic, "[hidden]")
    Write-Host "Not saved. Validation failed: $reason" -ForegroundColor Red
    exit 1
}
Write-Host "Validation passed. Saving to the Worker..." -ForegroundColor Green

$OutputEncoding = [Text.Encoding]::ASCII # no byte-order mark in the piped value
Push-Location $worker
try {
    $secret | & npx.cmd wrangler secret put CLOUDINARY_API_SECRET
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Wrangler could not save the secret. See its message above." -ForegroundColor Red
        exit 1
    }
    $names = (& npx.cmd wrangler secret list | Out-String)
    if ($names -notmatch 'CLOUDINARY_API_SECRET') {
        Write-Host "The CLOUDINARY_API_SECRET binding was not found." -ForegroundColor Red
        exit 1
    }
    Write-Host "Done: the Worker has the CLOUDINARY_API_SECRET binding." -ForegroundColor Green
    if ($FromClipboard) { Set-Clipboard -Value " "; Write-Host "Clipboard cleared." }
} finally {
    Pop-Location
}
