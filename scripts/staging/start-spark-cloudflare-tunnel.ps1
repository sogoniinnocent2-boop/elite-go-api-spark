# Expose local Elite Go API (port 3001) via Cloudflare Quick Tunnel — FREE, no GCP billing.
# Prerequisites: API already listening on 127.0.0.1:3001.
# Does NOT upgrade Firebase to Blaze.
$ErrorActionPreference = 'Continue'
$cloudflared = 'C:\Program Files (x86)\cloudflared\cloudflared.exe'
if (-not (Test-Path $cloudflared)) {
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd) { $cloudflared = $cmd.Source } else { throw 'cloudflared not found' }
}

$outDir = 'C:\egb\gate0'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$log = Join-Path $outDir 'cloudflare-tunnel-spark.log'
$urlFile = Join-Path $outDir 'spark-api-public-url.txt'
if (Test-Path $log) { Remove-Item $log -Force }

Write-Host 'Starting Cloudflare Quick Tunnel -> http://127.0.0.1:3001'
Write-Host "Log: $log"

# cloudflared writes progress to stderr; do not treat as terminating errors.
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $cloudflared
$psi.Arguments = 'tunnel --url http://127.0.0.1:3001 --no-autoupdate'
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
$null = $proc.Start()

$found = $false
while (-not $proc.HasExited) {
  $line = $proc.StandardError.ReadLine()
  if ($null -eq $line) {
    Start-Sleep -Milliseconds 200
    continue
  }
  Add-Content -Path $log -Value $line
  Write-Host $line
  if (-not $found -and $line -match 'https://[a-zA-Z0-9.-]+\.trycloudflare\.com') {
    $url = $Matches[0]
    Set-Content -Path $urlFile -Value $url -NoNewline
    $found = $true
    Write-Host ''
    Write-Host "PUBLIC_API_ORIGIN=$url"
    Write-Host "Android independentApiBaseUrl=$url/api/v1"
    Write-Host "Paystack webhook (TEST)=$url/api/v1/payments/webhooks/paystack"
    Write-Host "Saved: $urlFile"
  }
}

Write-Host "cloudflared exited with code $($proc.ExitCode)"
exit $proc.ExitCode
