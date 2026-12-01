param(
    [switch]$NoPush
)

$ErrorActionPreference = "Stop"
$serverDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $serverDir
$cloudflared = "C:\Program Files (x86)\cloudflared\cloudflared.exe"

if (-not (Test-Path $cloudflared)) {
    throw "cloudflared.exe not found at $cloudflared"
}

# 1. Ensure MariaDB service is running
$svc = Get-Service -Name "MariaDB" -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -ne "Running") {
    Write-Host "Starting MariaDB service..."
    Start-Service -Name "MariaDB"
}

# 2. Start Node backend if port 3000 is not already listening
$listening = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
    Write-Host "Starting ODYSSEY DB API server on port 3000..."
    Start-Process -FilePath "node" -ArgumentList "index.js" -WorkingDirectory $serverDir -WindowStyle Minimized
    Start-Sleep -Seconds 2
} else {
    Write-Host "ODYSSEY DB API server already listening on port 3000."
}

# 3. Stop any previous cloudflared tunnel for 127.0.0.1:3000 and launch a fresh one
Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500

$logFile = Join-Path $serverDir "cloudflared.err.log"
$outFile = Join-Path $serverDir "cloudflared.out.log"
if (Test-Path $logFile) { Remove-Item $logFile -Force }
if (Test-Path $outFile) { Remove-Item $outFile -Force }

Write-Host "Starting Cloudflare HTTPS tunnel to http://127.0.0.1:3000..."
$proc = Start-Process -FilePath $cloudflared `
    -ArgumentList "tunnel", "--url", "http://127.0.0.1:3000", "--no-autoupdate" `
    -RedirectStandardError $logFile -RedirectStandardOutput $outFile `
    -WorkingDirectory $serverDir -WindowStyle Minimized -PassThru

$tunnelUrl = $null
for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    foreach ($f in @($logFile, $outFile)) {
        if (Test-Path $f) {
            $raw = Get-Content $f -Raw -ErrorAction SilentlyContinue
            if ($raw -match "https://[a-z0-9-]+\.trycloudflare\.com") {
                $tunnelUrl = $Matches[0]
                break
            }
        }
    }
    if ($tunnelUrl) { break }
}

if (-not $tunnelUrl) {
    throw "Timed out waiting for cloudflared HTTPS URL. Check $logFile"
}

Write-Host "Live HTTPS API URL: $tunnelUrl"

# 4. Write api-config.json (root & android assets)
$configObj = [ordered]@{
    apiUrl = $tunnelUrl
    updatedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
}
$json = ($configObj | ConvertTo-Json) + "`n"
$rootCfg = Join-Path $repoRoot "api-config.json"
$androidCfg = Join-Path $repoRoot "android\app\src\main\assets\api-config.json"
[System.IO.File]::WriteAllText($rootCfg, $json, [System.Text.UTF8Encoding]::new($false))
if (Test-Path (Split-Path -Parent $androidCfg)) {
    [System.IO.File]::WriteAllText($androidCfg, $json, [System.Text.UTF8Encoding]::new($false))
}

if (-not $NoPush) {
    try {
        Set-Location $repoRoot
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        git add api-config.json android/app/src/main/assets/api-config.json 2>&1 | Out-Null
        $diff = git diff --cached --name-only
        if ($diff) {
            git commit -m "chore: update live API tunnel endpoint" 2>&1 | Out-Null
            if ($LASTEXITCODE -eq 0) {
                git push origin main 2>&1 | Out-Null
                if ($LASTEXITCODE -eq 0) {
                    Write-Host "Published updated api-config.json to GitHub main."
                } else {
                    Write-Warning "git push returned exit code $LASTEXITCODE"
                }
            }
        }
        $ErrorActionPreference = $prevEap
    } catch {
        Write-Warning "Could not push api-config.json automatically: $_"
    }
}

Write-Host ""
Write-Host "ODYSSEY Backend Ready!"
Write-Host "  MariaDB  : 127.0.0.1:3306 (DB: odyssey_db, User: root, Pass: odyssey123)"
Write-Host "  Local API: http://127.0.0.1:3000"
Write-Host "  HTTPS URL: $tunnelUrl"
Write-Host "  Tunnel PID: $($proc.Id)"
