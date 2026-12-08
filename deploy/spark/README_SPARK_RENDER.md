# Spark path — Render Free (no Firebase Blaze)

**Do not deploy until the founder approves Render and supplies a Firebase service-account secret.**

## Preconditions

1. Firebase project `elitego-staging` stays on **Spark** (billing off).
2. Owner creates a service account key in Firebase Console (Admin SDK).
3. Owner creates a Render account (Free plan; no GCP billing involved).
4. This repo currently has **no git remote** — either add a private GitHub remote or deploy via Render Docker/CLI from a clean export.

## Credential wiring (required code note)

`src/config/firebase.ts` currently relies on Application Default Credentials.
On Render, set a secret file or JSON env and point Admin SDK at it before deploy:

- Preferred: Render secret file + `GOOGLE_APPLICATION_CREDENTIALS=/etc/secrets/sa.json`
- Or: small STAGING-only loader for `GOOGLE_APPLICATION_CREDENTIALS_JSON` (not yet merged — add only after owner approval)

Never put the service-account JSON in Hosting builds or `VITE_*` vars.

## After a successful `/health`

1. Note `https://<service>.onrender.com`.
2. Rebuild Admin `--mode staging` with `VITE_API_URL=https://<service>.onrender.com/api/v1`.
3. Rebuild Web with `VITE_API_BASE_URL=https://<service>.onrender.com/api/v1`.
4. `firebase deploy --only hosting:admin` and `hosting:app` on `elitego-staging`.
5. Retest Auth + a ride while the founder PC is offline.
6. Document cold-start behaviour in acceptance evidence.

## Explicit non-goals

- No Cloud Run.
- No Blaze upgrade.
- No second API or second Firestore project.
