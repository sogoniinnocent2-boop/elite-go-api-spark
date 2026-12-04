# Elite Go API against elitego-staging (cloud Firebase Spark, no emulators, no Blaze).
# Listens on 0.0.0.0:3001. Live payments remain disabled.
$ErrorActionPreference = 'Stop'
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

$env:USE_EMULATOR = 'false'
$env:NODE_ENV = 'development'
$env:ELITE_ENV = 'STAGING'
$env:FIREBASE_PROJECT_ID = 'elitego-staging'
$env:STAGING_FIREBASE_PROJECT_ID = 'elitego-staging'
$env:GOOGLE_CLOUD_PROJECT = 'elitego-staging'
$env:GCLOUD_PROJECT = 'elitego-staging'
$env:GOOGLE_CLOUD_QUOTA_PROJECT = 'elitego-staging'
$env:FIREBASE_STORAGE_BUCKET = 'elitego-staging.firebasestorage.app'
$env:PORT = '3001'
$env:LIVE_CHARGING_ENABLED = 'false'
# Free OSM Nominatim/OSRM proxy (no Google Maps billing)
$env:MAPS_ALLOW_PUBLIC_UPSTREAM = 'true'
$env:MAPS_USER_AGENT = 'EliteGoAPI/1.0 (spark-staging; support@theelitecrew.com)'

# Admin + local tooling origins. Append tunnel/admin via CORS_ALLOWED_ORIGINS_EXTRA.
$origins = @(
  'http://127.0.0.1:3000',
  'http://localhost:3000',
  'https://elitego-staging.web.app',
  'https://elitego-staging.firebaseapp.com'
)
if ($env:CORS_ALLOWED_ORIGINS_EXTRA) {
  $origins += ($env:CORS_ALLOWED_ORIGINS_EXTRA -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}
$env:CORS_ALLOWED_ORIGINS = ($origins -join ',')

try {
  & gcloud auth application-default set-quota-project elitego-staging 2>$null | Out-Null
} catch {
  Write-Warning 'ADC quota project not updated; continuing.'
}

Write-Host 'Starting Elite Go API (STAGING / elitego-staging Spark) on 0.0.0.0:3001'
npm run dev
