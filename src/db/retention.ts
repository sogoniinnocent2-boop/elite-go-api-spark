import { sql } from './postgres';

/** Removes expired operational and token records. Business and audit history is kept. */
export async function runRetentionCleanup(): Promise<number> {
  const statements = [
    `DELETE FROM app_documents WHERE collection_path = 'schedulerRuns' AND created_at < now() - interval '3 days'`,
    `DELETE FROM file_access_tokens WHERE expires_at < now() - interval '1 day'`,
    `DELETE FROM password_reset_tokens WHERE expires_at < now() - interval '7 days'`,
    `DELETE FROM email_verification_tokens WHERE expires_at < now() - interval '7 days'`,
    `DELETE FROM login_attempts WHERE created_at < now() - interval '30 days'`,
    `DELETE FROM operational_events WHERE created_at < now() - interval '30 days'`,
    `DELETE FROM refresh_sessions WHERE family_id IN (
       SELECT family_id FROM refresh_sessions GROUP BY family_id HAVING max(expires_at) < now() - interval '30 days'
     )`,
  ];
  let removed = 0;
  for (const statement of statements) removed += (await sql(statement)).rowCount;
  return removed;
}
