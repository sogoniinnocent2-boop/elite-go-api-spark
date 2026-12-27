# Elite Go API — staging pipeline

See Android repo `docs/elite_go/ELITE_GO_CICD_AND_SCALABILITY_ASSESSMENT.md` for the cross-platform assessment.

This repository's workflow: `.github/workflows/staging-pipeline.yml`

- Tests run only against loopback Firebase emulators.
- Staging deploy is manual `workflow_dispatch` and requires `RAILWAY_TOKEN`.
- Production deploy is not implemented.
