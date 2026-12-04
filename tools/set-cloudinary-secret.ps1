# Asks for the Cloudinary API secret, checks it with Cloudinary, and only then
# saves it to the Worker. The secret is never printed or written to a file.
$ErrorActionPreference = "Stop"
$worker = Join-Path $PSScriptRoot "..\worker"
$config = Get-Content (Join-Path $worker "wrangler.toml") -Raw
$cloud = [regex]::Match($config, 'CLOUDINARY_CLOUD_NAME\s*=\s*"([^"]+)"').Groups[1].Value
$key = [regex]::Match($config, 'CLOUDINARY_API_KEY\s*=\s*"([^"]+)"').Groups[1].Value

Write-Host "Cloud name: $cloud"
Write-Host "API key:    $key"
Write-Host "Copy the API SECRET shown next to this API key, then paste it here (right-click) and press Enter."
$secure = Read-Host "API secret" -AsSecureString
$secret = (New-Object System.Net.NetworkCredential("", $secure)).Password.Trim()
Write-Host "Received $($secret.Length) characters."

if ($secret -notmatch '^[A-Za-z0-9_-]{10,}$') {
    Write-Host "Not saved: that is not a bare API secret. Do not include quotes, asterisks, spaces or 'cloudinary://'." -ForegroundColor Red
    exit 1
}

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$basic = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("${key}:${secret}"))
try {
    Invoke-RestMethod "https://api.cloudinary.com/v1_1/$cloud/ping" -Headers @{ Authorization = "Basic $basic" } | Out-Null
} catch {
    Write-Host "Not saved: Cloudinary rejected this secret ($($_.Exception.Message))." -ForegroundColor Red
    exit 1
}
Write-Host "Cloudinary accepted the secret. Saving it to the Worker..." -ForegroundColor Green

Push-Location $worker
try { $secret | & npx.cmd wrangler secret put CLOUDINARY_API_SECRET } finally { Pop-Location }
