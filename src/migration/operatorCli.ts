/**
 * Operator commands that only run inside the API container (for example via `railway ssh`).
 * Nothing here is exposed over HTTP.
 *
 *   node dist/migration/operatorCli.js status
 *   node dist/migration/operatorCli.js personas [--rotate]
 *   node dist/migration/operatorCli.js activate <email>
 *
 * `activate` prints a single-use password setup link for an account migrated from
 * Firebase that has not set a password yet.
 */
import { isPostgresBackend } from '../db/backendMode';

async function main() {
  if (!isPostgresBackend()) throw new Error('ELITE_DATA_BACKEND=postgres is required.');
  const [command, arg] = process.argv.slice(2);
  const { sql, closeDatabase } = await import('../db/postgres');
  const auth = await import('../auth/authService');
  let result: unknown;
  if (command === 'status') {
    const runs = await sql('SELECT id, status, started_at, finished_at FROM firebase_migration_runs ORDER BY started_at DESC LIMIT 5');
    const users = await sql(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE firebase_uid IS NOT NULL)::int AS migrated,
              count(*) FILTER (WHERE firebase_uid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM password_credentials p WHERE p.user_id = users.id))::int AS awaiting_password,
              count(*) FILTER (WHERE staging_test_account)::int AS staging_test
       FROM users`
    );
    const docs = await sql('SELECT count(*)::int AS c FROM app_documents');
    const failures = await sql('SELECT count(*)::int AS c FROM projection_failures');
    result = { migrationRuns: runs.rows, users: users.rows[0], documents: docs.rows[0].c, projectionFailures: failures.rows[0].c };
  } else if (command === 'personas') {
    const { provisionStagingPersonas } = await import('../services/stagingPersonas');
    result = await provisionStagingPersonas('operator-cli', arg === '--rotate');
  } else if (command === 'activate') {
    const user = await auth.findUserByEmail(auth.normalizeEmail(arg));
    if (!user || !user.firebase_uid) throw new Error('No migrated account matches that email.');
    if (user.account_status !== 'ACTIVE') throw new Error('That account is not active.');
    const cred = await sql('SELECT 1 FROM password_credentials WHERE user_id = $1', [user.id]);
    if (cred.rows.length) throw new Error('That account already has a password. Use the normal password reset.');
    const link = await auth.identityAdmin.generatePasswordResetLink(user.email);
    await auth.accountAudit(user.id, 'MIGRATION_ACTIVATION_LINK_ISSUED', { source: 'operator-cli' }, null);
    result = { email: user.email, link };
  } else {
    throw new Error('Usage: operatorCli.js status | personas [--rotate] | activate <email>');
  }
  console.log(JSON.stringify(result, null, 2));
  await closeDatabase();
  process.exit(0);
}

main().catch((err) => {
  console.error(JSON.stringify({ event: 'operator_cli_failed', error: String(err?.message || err).slice(0, 300) }));
  process.exit(1);
});
