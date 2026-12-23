// Mission 8 section 4.4 / 12 - simultaneous membership payment calls against the REAL Firestore
// adapter (createFirestoreTaxiDb), sandbox only (LIVE_CHARGING_ENABLED is false). Synthetic
// accounts and a synthetic, check-digit-valid ID number; every document created is removed afterwards.
import { db as firestore } from '../src/config/firebase';
import { createFirestoreTaxiDb } from '../src/taxi/firestoreDb';
import * as taxi from '../src/taxi/engine';

const RUN = `m8pay${Date.now().toString(36)}`;

function luhnSaId(seed: number): string {
  // YYMMDD (1985-03-07) + 4 digit sequence + citizen(0) + 8 + check digit
  const body = `850307${String(5000 + (seed % 4000)).padStart(4, '0')}08`;
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    let d = Number(body[i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return body + String((10 - (sum % 10)) % 10);
}

const before = new Map<string, Set<string>>();
const PREFIXES = ['taxi_', 'identity', 'audit'];

// listCollections() can fail on a degraded emulator, so fall back to a fixed list.
const FALLBACK_COLLECTIONS = [
  'taxi_payment_records',
  'taxi_subscriptions',
  'taxi_association_memberships',
  'taxi_audit_logs',
  'taxi_membership_locks',
  'taxi_operators',
  'taxi_vehicles',
  'taxi_notifications',
];

async function targetCollections() {
  try {
    return await firestore.listCollections();
  } catch {
    return FALLBACK_COLLECTIONS.map((id) => firestore.collection(id));
  }
}

async function snapshotIds() {
  const cols = await targetCollections();
  for (const c of cols) {
    if (!PREFIXES.some((p) => c.id.startsWith(p))) continue;
    const refs = await c.listDocuments();
    before.set(c.id, new Set(refs.map((r) => r.id)));
  }
}

async function removeNewDocs() {
  const cols = await targetCollections();
  for (const c of cols) {
    if (!PREFIXES.some((p) => c.id.startsWith(p))) continue;
    const known = before.get(c.id) ?? new Set<string>();
    const refs = await c.listDocuments();
    for (const r of refs) if (!known.has(r.id)) await r.delete().catch(() => {});
  }
}

async function seedApprovedDriver(db: ReturnType<typeof createFirestoreTaxiDb>, uid: string) {
  await taxi.registerOperator(db, uid, {
    accountKind: 'INDEPENDENT_DRIVER',
    fullName: 'M8 Concurrency Driver',
    phone: '0730000999',
    email: `${uid}@example.test`,
    saIdNumber: luhnSaId(Date.now()),
    dateOfBirth: '1985-03-07',
    licenceNumber: 'L1',
    licenceCode: 'C1',
    licenceExpiry: '2028-01-01',
    prdpNumber: 'P1',
    prdpCategory: 'P',
    prdpExpiry: '2028-01-01',
    servicesRequested: ['LOCAL'],
    declarationAccepted: true,
    isTermsAccepted: true,
    isPrivacyAcknowledged: true,
    termsVersion: '1.0',
    privacyVersion: '1.0',
  });
  await taxi.reviewOperator(db, `${RUN}-admin`, uid, {
    documents: { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' },
    servicesApproved: ['LOCAL'],
  });
  return taxi.acceptMembershipTerms(db, uid, 'INDEPENDENT');
}

describe('Mission 8 concurrency: Taxi membership payment (real Firestore adapter, sandbox)', () => {
  beforeAll(snapshotIds);
  afterAll(removeNewDocs);

  test('simultaneous initiations return one pending checkout; simultaneous confirmations activate once with one receipt', async () => {
    const db = createFirestoreTaxiDb();
    const uid = `${RUN}-driver`;
    await seedApprovedDriver(db, uid);

    const starts = await Promise.all([
      taxi.initiateMembershipSandboxCheckout(db, uid),
      taxi.initiateMembershipSandboxCheckout(db, uid),
      taxi.initiateMembershipSandboxCheckout(db, uid),
    ]);
    const ids = new Set(starts.map((s: any) => s.paymentId));
    expect(ids.size).toBe(1);
    const started = starts[0] as any;
    expect(started.environment).toBe('SANDBOX_ONLY');
    expect(started.liveChargingEnabled).toBe(false);

    const results = await Promise.all(
      [1, 2, 3].map(() =>
        taxi.confirmMembershipSandboxCheckout(db, uid, started.paymentId, {
          checkoutSecret: started.checkoutSecret,
          outcome: 'SUCCESS',
        })
      )
    );
    const fresh = results.filter((r: any) => !r.replayed);
    expect(fresh).toHaveLength(1);
    for (const r of results as any[]) {
      expect(r.payment.status).toBe('SUCCESSFUL');
      expect(r.receipt?.receiptId).toBeTruthy();
      expect(r.receipt.sandbox).toBe(true);
      expect(r.receipt.collectedLive).toBe(false);
    }
    expect(new Set((results as any[]).map((r) => r.receipt.receiptId)).size).toBe(1);

    const history = await taxi.listMembershipPayments(db, uid);
    expect(history.payments.filter((p: any) => p.status === 'SUCCESSFUL')).toHaveLength(1);
    const billing = await taxi.billingFor(db, uid);
    expect(billing[0].status).toBe('SANDBOX_RECORDED');
    expect(billing[0].paid).toBe(false); // a sandbox record is never treated as real money
  });

  test('a SUCCESS and a FAILED confirmation racing cannot both be recorded as the outcome', async () => {
    const db = createFirestoreTaxiDb();
    const uid = `${RUN}-driver2`;
    await seedApprovedDriver(db, uid);
    const started: any = await taxi.initiateMembershipSandboxCheckout(db, uid);
    const settled = await Promise.allSettled([
      taxi.confirmMembershipSandboxCheckout(db, uid, started.paymentId, { checkoutSecret: started.checkoutSecret, outcome: 'SUCCESS' }),
      taxi.confirmMembershipSandboxCheckout(db, uid, started.paymentId, { checkoutSecret: started.checkoutSecret, outcome: 'FAILED' }),
    ]);
    // Whatever order won, the stored payment has exactly one terminal state and the receipt rule holds.
    const history = await taxi.listMembershipPayments(db, uid);
    const row = history.payments.find((p: any) => p.paymentId === started.paymentId) as any;
    expect(['SUCCESSFUL', 'FAILED']).toContain(row.status);
    const billing = await taxi.billingFor(db, uid);
    if (row.status === 'SUCCESSFUL') expect(billing[0].status).toBe('SANDBOX_RECORDED');
    else expect(billing[0].status).toBe('AWAITING_PAYMENT');
    expect(settled.length).toBe(2);
  });
});
