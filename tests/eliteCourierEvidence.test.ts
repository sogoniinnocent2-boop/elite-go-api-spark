import { db } from '../src/config/firebase';
import {
  acceptEliteSend,
  attachCourierEvidence,
  createEliteSend,
  recordParcelCondition,
} from '../src/services/eliteSendService';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const PREFIX = `courier-ev-${Date.now()}`;

describe('Elite Courier cloud evidence', () => {
  jest.setTimeout(60000);
  const passenger = `${PREFIX}-p`;
  const driver = `${PREFIX}-d`;

  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Evidence Passenger',
    });
    await seedCompliantEliteDriver(driver, {
      isOnline: true,
      lastKnownLocation: { latitude: -25.67, longitude: 27.24, updatedAt: Date.now() },
    });
  });

  it('rejects local:// attach and accepts owned storage path', async () => {
    const created = await createEliteSend({
      passengerUid: passenger,
      serviceLine: 'ELITE_COURIER',
      paymentMethod: 'CARD',
      prohibitedItemsAccepted: true,
      idempotencyKey: `${PREFIX}-ev`,
      sender: { name: 'S', phone: '0821111111' },
      recipient: { name: 'R', phone: '0822222222' },
      collection: { address: 'A', latitude: -25.62, longitude: 27.15 },
      delivery: { address: 'B', latitude: -25.67, longitude: 27.24 },
      parcel: {
        category: 'SMALL',
        description: 'Box',
        weightKg: 1,
        photoRefs: [`elite_courier_evidence/${passenger}/pending/packaging.jpg`],
      },
    });
    const deliveryId = String(created.deliveryId);

    await expect(
      attachCourierEvidence(deliveryId, passenger, 'PASSENGER', {
        type: 'PACKAGING',
        storagePath: 'local://nope.jpg',
        mimeType: 'image/jpeg',
        byteSize: 1200,
      })
    ).rejects.toMatchObject({ code: 'EVIDENCE_CLOUD_REQUIRED' });

    const path = `elite_courier_evidence/${passenger}/${deliveryId}/damage.jpg`;
    const attached = await attachCourierEvidence(deliveryId, passenger, 'PASSENGER', {
      type: 'DAMAGE',
      storagePath: path,
      mimeType: 'image/jpeg',
      byteSize: 2048,
    });
    expect(Array.isArray(attached.custodyEvidence)).toBe(true);
    expect((attached.custodyEvidence as any[]).some((e) => e.storagePath === path)).toBe(true);

    await acceptEliteSend(deliveryId, driver);
    const conditioned = await recordParcelCondition(deliveryId, driver, 'COLLECTION', {
      condition: 'GOOD',
      note: 'Sealed',
      photoStoragePath: `elite_courier_evidence/${driver}/${deliveryId}/collection.jpg`,
    });
    expect(conditioned.collectionCondition).toBeTruthy();
    expect((conditioned.collectionCondition as any).condition).toBe('GOOD');
  });
});
