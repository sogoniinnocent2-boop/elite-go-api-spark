#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

fail() { echo "FAIL: $*"; exit 1; }

[[ -f tests/setup.ts ]] || fail "tests/setup.ts missing — Jest cannot refuse live Firebase"
[[ -f tests/jest.afterEnv.ts ]] || fail "tests/jest.afterEnv.ts missing"
[[ -f tests/helpers/emulatorReachable.ts ]] || fail "tests/helpers/emulatorReachable.ts missing"
[[ -f firestore.rules ]] || fail "firestore.rules missing — emulator cannot start fail-closed"
[[ -f storage.rules ]] || fail "storage.rules missing — Storage emulator cannot start"
grep -q "elitego-staging" src/config/projectIds.ts || fail "staging project id missing from projectIds.ts"
grep -q "LIVE_CHARGING_ENABLED" src/platform/liveGates.ts || fail "live charging gate missing"
[[ -f tests-postgres/setup.ts ]] || fail "tests-postgres/setup.ts missing"
grep -q "node:24" Dockerfile || fail "Dockerfile must use Node 24 for Argon2id"

if git ls-files | grep -E 'service-account|FIREBASE_SERVICE_ACCOUNT|\.env$'; then
  fail "secret-like files are tracked"
fi

echo "OK: API source validation gates passed"
