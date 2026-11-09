/**
 * Moves full ID / passport numbers from users, taxi_operators and
 * taxi_sponsored_drivers into identity_private, then masks the profile copy.
 *
 * EMULATOR ONLY. Production identity migration is not authorised.
 * Dry-run unless --apply is passed. Prints counts only, never numbers.
 */
import { db } from '../src/config/firebase';
import { runIdentityMigration } from '../src/services/identityMigration';

async function main() {
  const host = process.env.FIRESTORE_EMULATOR_HOST || '';
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
    console.error('Refusing to run. FIRESTORE_EMULATOR_HOST must point at a local emulator (127.0.0.1:<port>).');
    process.exit(1);
  }
  const apply = process.argv.includes('--apply');
  const summary = await runIdentityMigration(db, { apply });
  console.log(JSON.stringify(summary, null, 2));
  if (summary.outcomes.CONFLICT || summary.outcomes.VERIFY_FAILED) process.exitCode = 2;
}

main().catch((error) => {
  console.error('Identity migration failed:', error instanceof Error ? error.message : 'unknown error');
  process.exit(1);
});
