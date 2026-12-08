# Deploy Elite Go API to Cloud Run on elitego-staging from a CLEAN git tree.
# Excludes uncommitted taxi/admin WIP by archiving a known-good SHA.
# Requires: open billing, gcloud authenticated, Cloud Build.
$ErrorActionPreference = 'Stop'
$gcloud = if (Get-Command gcloud -ErrorAction SilentlyContinue) {
  'gcloud'
} else {
  "$env:LOCALAPPDATA\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd"
}
$Project = 'elitego-staging'
$Region = if ($env:EG_STAGING_REGION) { $env:EG_STAGING_REGION } else { 'europe-west1' }
$Service = 'elite-go-api-staging'
$RuntimeSa = "elite-go-api-staging@$Project.iam.gserviceaccount.com"
$ReleaseSha = if ($env:EG_STAGING_API_SHA) { $env:EG_STAGING_API_SHA } else { '3fe04e9' }
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')

if ($Project -ne 'elitego-staging') { throw 'Refusing deploy: project must be elitego-staging.' }

& $gcloud config set project $Project
$billing = & $gcloud billing projects describe $Project --format='value(billingEnabled)'
if ($billing -ne 'True') {
  throw "Billing is not enabled on $Project. Re-open billing account and link before Cloud Run deploy."
}

# Refuse accidental pilot/prod project ids in env
$forbidden = @('szengo-3c533')
foreach ($f in $forbidden) {
  if ($env:FIREBASE_PROJECT_ID -eq $f -or $env:STAGING_FIREBASE_PROJECT_ID -eq $f) {
    throw "Refusing deploy: forbidden Firebase project id $f"
  }
}

& $gcloud services enable run.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com secretmanager.googleapis.com iam.googleapis.com --project $Project

# Ensure dedicated runtime SA (idempotent)
$saExists = & $gcloud iam service-accounts describe $RuntimeSa --project $Project 2>$null
if (-not $saExists) {
  & $gcloud iam service-accounts create elite-go-api-staging `
    --project $Project `
    --display-name 'Elite Go API Staging Cloud Run'
}

# Least-privilege baseline roles for Admin SDK + secrets + logging
$roles = @(
  'roles/datastore.user',
  'roles/firebase.admin',
  'roles/storage.objectAdmin',
  'roles/secretmanager.secretAccessor',
  'roles/logging.logWriter',
  'roles/run.invoker'
)
foreach ($role in $roles) {
  & $gcloud projects add-iam-policy-binding $Project `
    --member="serviceAccount:$RuntimeSa" `
    --role=$role `
    --condition=None `
    --quiet 2>$null | Out-Null
}

# Clean export of release SHA (excludes dirty WIP)
$Work = Join-Path $env:TEMP ("elite-go-api-staging-" + $ReleaseSha)
if (Test-Path $Work) { Remove-Item -Recurse -Force $Work }
New-Item -ItemType Directory -Path $Work | Out-Null
Set-Location $Root
git rev-parse "$ReleaseSha^{commit}" | Out-Null
git archive --format=tar $ReleaseSha | tar -xf - -C $Work
# Ensure Dockerfile from archive is present
if (-not (Test-Path (Join-Path $Work 'Dockerfile'))) {
  throw "Clean archive of $ReleaseSha missing Dockerfile"
}

$Cors = 'https://elitego-staging.web.app,https://elitego-staging.firebaseapp.com'
$Bucket = 'elitego-staging.firebasestorage.app'
$EnvVars = @(
  'ELITE_ENV=STAGING',
  'STAGING_FIREBASE_PROJECT_ID=elitego-staging',
  'FIREBASE_PROJECT_ID=elitego-staging',
  "FIREBASE_STORAGE_BUCKET=$Bucket",
  "CORS_ALLOWED_ORIGINS=$Cors",
  'NODE_ENV=production'
) -join ','

Set-Location $Work
& $gcloud run deploy $Service `
  --source . `
  --region $Region `
  --project $Project `
  --service-account $RuntimeSa `
  --allow-unauthenticated `
  --set-env-vars $EnvVars `
  --memory 512Mi `
  --cpu 1 `
  --min-instances 0 `
  --max-instances 3 `
  --timeout 60 `
  --port 8080 `
  --no-cpu-throttling

$url = & $gcloud run services describe $Service --region $Region --project $Project --format='value(status.url)'
$rev = & $gcloud run services describe $Service --region $Region --project $Project --format='value(status.latestReadyRevisionName)'
Write-Output "SERVICE_URL=$url"
Write-Output "REVISION=$rev"
Write-Output "RELEASE_SHA=$ReleaseSha"
Write-Output "RUNTIME_SA=$RuntimeSa"
Write-Output "Verify: Invoke-WebRequest $url/health -UseBasicParsing"
