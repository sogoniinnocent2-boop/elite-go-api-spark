#!/usr/bin/env bash
# API contract smoke: public health document shape. Does not authenticate.
set -euo pipefail
URL="${1:-https://api-staging.elitego.co.za/health}"
TMP="$(mktemp)"
curl -fsS --max-time 30 "$URL" > "$TMP"
python3 - "$TMP" <<'PY'
import json, sys
h = json.load(open(sys.argv[1], encoding="utf-8"))
required = ["status", "environment", "projectId", "liveChargingEnabled", "payments"]
missing = [k for k in required if k not in h]
if missing:
    raise SystemExit(f"FAIL: health contract missing {missing}")
if h.get("dataBackend") == "POSTGRESQL":
    db = h.get("database") or {}
    if h["environment"] != "STAGING" or not db.get("connected") or not db.get("migrationVersion"):
        raise SystemExit("FAIL: staging PostgreSQL backend is not healthy")
elif h["environment"] != "STAGING" or h["projectId"] != "elitego-staging":
    raise SystemExit(f"FAIL: health identity {h.get('environment')} {h.get('projectId')}")
if h["liveChargingEnabled"] is not False:
    raise SystemExit("FAIL: live charging is not off")
print("OK: /health contract matches staging identity")
PY
