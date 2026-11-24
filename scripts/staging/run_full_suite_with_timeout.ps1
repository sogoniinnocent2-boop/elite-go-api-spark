# Rerun full API Jest suite with a hard wall-clock timeout and written diagnosis.
param(
  [int]$TimeoutSeconds = 600,
  [string]$OutFile = ''
)
$ErrorActionPreference = 'Continue'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
if (-not $OutFile) {
  $OutFile = Join-Path $Root "docs\evidence\api_full_suite_$(Get-Date -Format 'yyyyMMdd_HHmmss').txt"
}
# Prefer Admin wave12 evidence path when present
$wave12 = 'C:\Users\cash\OneDrive\Desktop\AndroidStudioProjects\elite-go-admin\docs\evidence\master_upgrade_wave12\api_full_suite_raw.txt'
if (Test-Path (Split-Path $wave12)) { $OutFile = $wave12 }

Set-Location $Root
"START=$(Get-Date -Format o) TIMEOUT=${TimeoutSeconds}s" | Set-Content $OutFile
$job = Start-Job -ScriptBlock {
  param($cwd)
  Set-Location $cwd
  npx jest --runInBand --forceExit --testTimeout=60000 2>&1
} -ArgumentList $Root

$finished = Wait-Job $job -Timeout $TimeoutSeconds
if (-not $finished) {
  Stop-Job $job -ErrorAction SilentlyContinue
  $partial = Receive-Job $job -ErrorAction SilentlyContinue
  Add-Content $OutFile ($partial | Out-String)
  Add-Content $OutFile "`nRESULT=TIMEOUT after ${TimeoutSeconds}s"
  Add-Content $OutFile 'DIAGNOSIS: Suite exceeded wall clock. Likely open handles / long emulator tests. Re-run with --detectOpenHandles on failing pattern.'
  Remove-Job $job -Force -ErrorAction SilentlyContinue
  Write-Output "TIMEOUT — see $OutFile"
  exit 2
}

$output = Receive-Job $job
Add-Content $OutFile ($output | Out-String)
$code = 0
if ($output -match 'Test Suites:.*failed') { $code = 1 }
if ($output -match 'FAIL ') { $code = 1 }
Add-Content $OutFile "`nRESULT=COMPLETED exitHint=$code END=$(Get-Date -Format o)"
Remove-Job $job -Force -ErrorAction SilentlyContinue
$output | Select-Object -Last 30
exit $code
