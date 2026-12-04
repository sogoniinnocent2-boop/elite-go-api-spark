# Start Elite Go API for founder LAN testing against Firebase project elite-go-6c076.
# Does NOT use the pilot emulator suite (szengo-3c533). Does NOT enable billing or live payments.
# Listens on 0.0.0.0:3001 for same Wi-Fi phones.
$ErrorActionPreference = 'Stop'
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

$env:USE_EMULATOR = 'false'
$env:NODE_ENV = 'development'
$env:ELITE_ENV = 'DEVELOPMENT'
$env:FIREBASE_PROJECT_ID = 'elite-go-6c076'
$env:GOOGLE_CLOUD_PROJECT = 'elite-go-6c076'
$env:GCLOUD_PROJECT = 'elite-go-6c076'
$env:GOOGLE_CLOUD_QUOTA_PROJECT = 'elite-go-6c076'
$env:PORT = '3001'
$env:LIVE_CHARGING_ENABLED = 'false'
# Include localhost + current private LAN Admin origins (Wi-Fi / Ethernet).
$lanOrigins = @(
  'http://127.0.0.1:3000',
  'http://localhost:3000',
  'http://192.168.8.82:3000',
  'http://192.168.8.82:3000'
)
$env:CORS_ALLOWED_ORIGINS = ($lanOrigins -join ',')

# Ensure ADC quota project points at elite-go-6c076 (no billing enablement).
try {
  & gcloud auth application-default set-quota-project elite-go-6c076 2>$null | Out-Null
} catch {
  Write-Warning 'Could not set ADC quota project via gcloud; continuing with existing ADC.'
}

Write-Host 'Starting Elite Go API (FOUNDER LAN / elite-go-6c076) on 0.0.0.0:3001'
npm run dev
