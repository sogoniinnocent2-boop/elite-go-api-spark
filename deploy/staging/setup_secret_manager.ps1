# Create staging Secret Manager placeholders and grant Cloud Run SA accessor.
# Does NOT set secret VALUES — Founder/operator adds versions via console or gcloud.
# Requires: billingEnabled=true on elitego-staging.
$ErrorActionPreference = 'Stop'
$gcloud = if (Get-Command gcloud -ErrorAction SilentlyContinue) {
  'gcloud'
} else {
  "$env:LOCALAPPDATA\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd"
}
$Project = 'elitego-staging'
$RuntimeSa = "elite-go-api-staging@$Project.iam.gserviceaccount.com"

$billing = & $gcloud billing projects describe $Project --format='value(billingEnabled)'
if ($billing -ne 'True') { throw "Billing not enabled on $Project" }

& $gcloud services enable secretmanager.googleapis.com --project $Project

# Names only — never commit values. Create empty secrets if missing.
$secrets = @(
  'elitego-staging-webhook-hmac',
  'elitego-staging-card-sandbox',
  'elitego-staging-payshap-sandbox',
  'elitego-staging-messaging-sandbox'
)

foreach ($name in $secrets) {
  $exists = & $gcloud secrets describe $name --project $Project 2>$null
  if (-not $exists) {
    & $gcloud secrets create $name --project $Project --replication-policy=automatic
    Write-Output "CREATED_SECRET=$name (add a version before use)"
  } else {
    Write-Output "EXISTS_SECRET=$name"
  }
  & $gcloud secrets add-iam-policy-binding $name `
    --project $Project `
    --member="serviceAccount:$RuntimeSa" `
    --role='roles/secretmanager.secretAccessor' `
    --quiet 2>$null | Out-Null
}

Write-Output "Done. Add secret versions in console. Do not print values. Do not put secrets in VITE_ vars."
Write-Output "Mount on Cloud Run with --set-secrets after versions exist."
