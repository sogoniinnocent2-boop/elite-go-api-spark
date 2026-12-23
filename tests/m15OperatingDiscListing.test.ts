/**
 * M15 — Operating Disc listing vs eligibility stub consistency.
 * Reproduces M14 failure: ACTIVE stub without createdAt invisible to orderBy('createdAt')
 * while eligibility still saw the stub and issue refused a second ACTIVE disc.
 */
import { db } from '../src/config/firebase';
import {
  getDriverDiscs,
  isCompleteOperatingDisc,
  issueDisc,
} from '../src/services/discService';

const DAY_MS = 24 * 60 * 60 * 1000;
const DRIVER = `m15-disc-${Date.now()}`;

describe('M15 Operating Disc listing and incomplete stub upgrade', () => {
  afterAll(async () => {
    const snap = await db.collection('operatingDiscs').where('driverUid', '==', DRIVER).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
    await db.collection('users').doc(DRIVER).delete().catch(() => undefined);
  });

  it('lists ACTIVE stubs that omit createdAt (eligibility/UI parity)', async () => {
    const id = `disc-stub-${DRIVER}`;
    await db.collection('operatingDiscs').doc(id).set({
      driverUid: DRIVER,
      status: 'ACTIVE',
      issuedAt: Date.now() - DAY_MS,
      expiresAt: Date.now() + 30 * DAY_MS,
      // intentionally no createdAt, discNumber, or discId
    });

    const discs = await getDriverDiscs(DRIVER);
    expect(discs.length).toBeGreaterThanOrEqual(1);
    const stub = discs.find((d) => d.discId === id || (d as any).driverUid === DRIVER);
    expect(stub).toBeTruthy();
    expect(String(stub!.status)).toBe('ACTIVE');
    expect(isCompleteOperatingDisc(stub)).toBe(false);
  });

  it('upgrades an incomplete ACTIVE stub on first free issue instead of blocking forever', async () => {
    await db.collection('users').doc(DRIVER).set(
      {
        role: 'DRIVER',
        fullName: 'M15 Disc Driver',
        vehicleInfo: {
          make: 'Toyota',
          model: 'Corolla',
          registrationNumber: 'M15DISC1GP',
        },
      },
      { merge: true }
    );

    const issued = await issueDisc({
      driverUid: DRIVER,
      driverName: 'M15 Disc Driver',
      vehicleRegNumber: 'M15 DISC 1 GP',
      vehicleMake: 'Toyota',
      vehicleModel: 'Corolla',
    });

    expect(issued.status).toBe('ACTIVE');
    expect(issued.discNumber).toMatch(/^EG-/);
    expect(issued.isFirstIssue).toBe(true);
    expect(issued.issueFeeCents).toBe(0);
    expect(isCompleteOperatingDisc(issued)).toBe(true);

    const listed = await getDriverDiscs(DRIVER);
    const activeComplete = listed.filter((d) => isCompleteOperatingDisc(d));
    expect(activeComplete.length).toBe(1);
    expect(activeComplete[0].discNumber).toBe(issued.discNumber);

    const stubs = listed.filter((d) => d.status === 'REPLACED');
    expect(stubs.length).toBeGreaterThanOrEqual(1);
  });
});
