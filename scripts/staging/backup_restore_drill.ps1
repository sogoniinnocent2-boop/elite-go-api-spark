# Staging-only Firestore export drill scaffold.
# Refuses pilot/production project IDs. Requires billing + Founder-authorized bucket.
param(
  [string]$Project = 'elitego-staging',
  [string]$BackupBucket = 'gs://elitego-staging-backups',
  [string]$RestoreDatabase = 'staging-recovery'
)
$ErrorActionPreference = 'Stop'
$gcloud = if (Get-Command gcloud -ErrorAction SilentlyContinue) {
  'gcloud'
} else {
  "$env:LOCALAPPDATA\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd"
}

if ($Project -ne 'elitego-staging') { throw 'Refusing: Project must be elitego-staging' }
if ($Project -eq 'szengo-3c533') { throw 'Refusing pilot/production project' }

$billing = & $gcloud billing projects describe $Project --format='value(billingEnabled)'
if ($billing -ne 'True') { throw "Billing not enabled on $Project — abort backup drill" }

$stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
$dest = "$BackupBucket/firestore/$stamp"
Write-Output "EXPORT_DEST=$dest"
$sw = [Diagnostics.Stopwatch]::StartNew()
& $gcloud firestore export $dest --project=$Project
$sw.Stop()
Write-Output "BACKUP_DURATION_SEC=$([math]::Round($sw.Elapsed.TotalSeconds,1))"
Write-Output "Next: restore into isolated DB '$RestoreDatabase' (do not overwrite default staging)."
Write-Output "Measure RTO on restore; compare record counts; record in WAVE12_BACKUP_RESTORE.md"
