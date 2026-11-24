# Deploy Elite Go API to Cloud Run on elitego-staging.
# Requires: open billing on elitego-staging, gcloud authenticated, Docker/Cloud Build.
$ErrorActionPreference = 'Stop'
$gcloud = if (Get-Command gcloud -ErrorAction SilentlyContinue) {
  'gcloud'
} else {
  "$env:LOCALAPPDATA\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd"
}
$Project = 'elitego-staging'
$Region = $env:EG_STAGING_REGION
if (-not $Region) { $Region = 'europe-west1' }
$Service = 'elite-go-api-staging'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')

& $gcloud config set project $Project
$billing = & $gcloud billing projects describe $Project --format='value(billingEnabled)'
if ($billing -ne 'True') {
  throw "Billing is not enabled on $Project. Re-open billing account and link before Cloud Run deploy."
}

& $gcloud services enable run.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com secretmanager.googleapis.com --project $Project

$Cors = 'https://elitego-staging.web.app,https://elitego-staging.firebaseapp.com'
Set-Location $Root
& $gcloud run deploy $Service `
  --source . `
  --region $Region `
  --project $Project `
  --allow-unauthenticated `
  --set-env-vars "ELITE_ENV=STAGING,STAGING_FIREBASE_PROJECT_ID=elitego-staging,FIREBASE_PROJECT_ID=elitego-staging,FIREBASE_STORAGE_BUCKET=elitego-staging.firebasestorage.app,CORS_ALLOWED_ORIGINS=$Cors,NODE_ENV=production" `
  --memory 512Mi `
  --cpu 1 `
  --min-instances 0 `
  --max-instances 3 `
  --timeout 60 `
  --port 8080

$url = & $gcloud run services describe $Service --region $Region --project $Project --format='value(status.url)'
Write-Output "SERVICE_URL=$url"
Write-Output "Verify: Invoke-WebRequest $url/health"
