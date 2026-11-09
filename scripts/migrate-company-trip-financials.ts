/**
 * Copy company commission off trip documents into company_trip_financials,
 * verify the cent total, then delete the leaked fields.
 *
 * Dry-run unless --apply is passed.
 * Refuses to run unless FIRESTORE_EMULATOR_HOST is set, or --confirm-project matches.
 * Does not invent missing commission amounts.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../src/config/firebase';
import {
  COMPANY_TRIP_FINANCIALS,
  companyRecordFromTrip,
  readFinalCommissionCents,
  receiptWithoutCompanyFields,
  sumFinalCommission,
  tripCompanyFieldDeletes,
} from '../src/services/companyTripFinancials';

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] || '' : null;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const confirm = arg('--confirm-project');
  const emulator = !!process.env.FIRESTORE_EMULATOR_HOST;
  const project = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || '';
  if (!emulator && project !== 'szengo-3c533') {
    console.error('Refusing to migrate. Production migration is limited to project szengo-3c533.');
    process.exit(1);
  }
  if (!emulator && confirm !== project) {
    console.error(
      'Refusing to migrate. Pass --confirm-project szengo-3c533 and set FIREBASE_PROJECT_ID to the same value.'
    );
    process.exit(1);
  }
  if (!emulator && apply) {
    const manifestPath = process.env.BACKUP_MANIFEST || '';
    if (!manifestPath) {
      console.error('Refusing to apply. Set BACKUP_MANIFEST to the verified backup manifest.');
      process.exit(1);
    }
    const manifest = JSON.parse(require('fs').readFileSync(manifestPath, 'utf8'));
    if (manifest.projectId !== 'szengo-3c533' || manifest.verified !== true) {
      console.error('Refusing to apply. Backup manifest is missing or not verified for szengo-3c533.');
      process.exit(1);
    }
  }

  const snap = await db.collection('trips').get();
  let sourceCommission = 0;
  let copied = 0;
  const copiedRows: Array<{ commissionAmountCents: number | null }> = [];
  const stripIds: string[] = [];

  for (const doc of snap.docs) {
    const data = doc.data();
    const record = companyRecordFromTrip(doc.id, data);
    const finalCents = readFinalCommissionCents(data);
    if (finalCents != null) sourceCommission += finalCents;
    if (!record) continue;
    copiedRows.push({ commissionAmountCents: typeof record.commissionAmountCents === 'number' ? record.commissionAmountCents : null });
    stripIds.push(doc.id);
    copied += 1;
  }

  const copiedCommission = sumFinalCommission(copiedRows);
  const match = copiedCommission === sourceCommission;
  console.log(
    JSON.stringify(
      {
        mode: apply ? 'apply' : 'dry-run',
        project: project || '(unset)',
        emulator,
        tripsScanned: snap.size,
        recordsPrepared: copied,
        sourceFinalCommissionCents: sourceCommission,
        copiedFinalCommissionCents: copiedCommission,
        totalsMatch: match,
      },
      null,
      2
    )
  );

  if (!match) {
    console.error('Totals do not match. Trip fields were not removed.');
    process.exit(2);
  }

  const bookings = await db.collection('journey_bookings').get();
  let bookingSource = 0;
  const bookingStrip: string[] = [];
  const bookingCopiedRows: Array<{ commissionAmountCents?: number | null }> = [];
  for (const doc of bookings.docs) {
    const data = doc.data();
    const hasCompany =
      typeof data.platformCommissionZar === 'number' || typeof data.driverNetZar === 'number';
    if (!hasCompany) continue;
    if (typeof data.platformCommissionZar === 'number') {
      bookingSource += Math.round(data.platformCommissionZar * 100);
    }
    const record = companyRecordFromTrip(`elite-rides-${doc.id}`, { ...data, status: 'COMPLETED' });
    if (!record) continue;
    bookingCopiedRows.push({
      commissionAmountCents:
        typeof record.commissionAmountCents === 'number' ? record.commissionAmountCents : null,
    });
    bookingStrip.push(doc.id);
  }
  const bookingCopied = sumFinalCommission(bookingCopiedRows);
  const bookingMatch = bookingCopied === bookingSource;
  console.log(
    JSON.stringify({
      bookingDocs: bookings.size,
      bookingRecordsPrepared: bookingStrip.length,
      bookingSourceCommissionCents: bookingSource,
      bookingCopiedCommissionCents: bookingCopied,
      bookingTotalsMatch: bookingMatch,
    })
  );
  if (!bookingMatch) {
    console.error('Booking totals do not match. No booking or trip fields were removed.');
    process.exit(2);
  }

  if (!apply) {
    console.log('Dry-run only. Re-run with --apply to write records and strip trip fields.');
    return;
  }

  for (const id of bookingStrip) {
    const doc = bookings.docs.find((d) => d.id === id)!;
    const record = companyRecordFromTrip(`elite-rides-${doc.id}`, { ...doc.data(), status: 'COMPLETED' });
    if (!record) continue;
    await db.collection(COMPANY_TRIP_FINANCIALS).doc(`elite-rides-${doc.id}`).set(record, { merge: true });
    await doc.ref.update({
      platformCommissionZar: FieldValue.delete(),
      driverNetZar: FieldValue.delete(),
    });
  }

  for (const id of stripIds) {
    const doc = snap.docs.find((d) => d.id === id)!;
    const data = doc.data();
    const record = companyRecordFromTrip(doc.id, data);
    if (!record) continue;
    await db.collection(COMPANY_TRIP_FINANCIALS).doc(doc.id).set(record, { merge: true });
    const patch: Record<string, unknown> = { ...tripCompanyFieldDeletes() };
    const receipt = receiptWithoutCompanyFields(data.receipt);
    if (receipt) patch.receipt = receipt;
    await db.collection('trips').doc(id).update(patch);
  }
  console.log(`Copied and stripped company fields from ${stripIds.length} trips and ${bookingStrip.length} bookings.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
