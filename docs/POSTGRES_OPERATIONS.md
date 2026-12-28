# PostgreSQL operations

The API runs on Railway PostgreSQL when `ELITE_DATA_BACKEND=postgres`. Firebase is not used at runtime.

## Required configuration

- `DATABASE_URL`: Railway private reference to the Postgres service.
- `AUTH_JWT_SECRET`: at least 32 characters. Changing it signs everyone out.
- `FILE_ENCRYPTION_KEY`: at least 32 characters. Keep a copy outside Railway. Uploaded files and sealed identity records cannot be read without it.
- `CORS_ALLOWED_ORIGINS`, `WEB_PUBLIC_URL`, `PUBLIC_API_BASE_URL`.

Migrations in `src/db/migrations` run automatically on startup.

## Operator commands

Run these inside the API container with `railway ssh`:

```sh
node dist/migration/operatorCli.js status
node dist/migration/operatorCli.js personas [--rotate]
node dist/migration/operatorCli.js activate <email>
```

`activate` prints a single-use, 30-minute password link for a migrated account that has no password yet. Every issue is audited.

## Firebase import

```sh
node dist/migration/runFirebaseImport.js          # dry run
node dist/migration/runFirebaseImport.js --apply
```

The import only reads Firebase and never overwrites existing PostgreSQL records. Each run is stored in `firebase_migration_runs`.

## Email

Railway Hobby blocks outbound SMTP. Set `EMAIL_PROVIDER=webhook`, `EMAIL_WEBHOOK_URL` and `EMAIL_WEBHOOK_TOKEN` to an HTTPS bridge. `deploy/mail-bridge/elitego-mail-bridge.php` is a bridge for the existing hosting account. It accepts only Elite Go sender mailboxes and requires the bearer token.

## Backup and recovery

1. Take a logical backup from the Postgres service: `pg_dump -U postgres -d railway -Fc -f /tmp/elitego.dump`.
2. Copy the dump off Railway and store it encrypted, separately from `FILE_ENCRYPTION_KEY`.
3. Restore into an empty database with `pg_restore --no-owner -U postgres -d <database> elitego.dump`.
4. Start the API against the restored database and confirm `/health` reports `database.connected=true` and the expected migration version.
