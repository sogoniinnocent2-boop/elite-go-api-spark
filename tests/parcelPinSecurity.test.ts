/**
 * Parcel PINs must never sit on the driver-readable delivery document, and wrong
 * attempts must be counted (a throw inside the transaction used to roll them back).
 */
import { db } from '../src/config/firebase';
import {
  acceptEliteSend,
  createEliteSend,
  deliveryPinMatches,
  getEliteSendForActor,
  verifyCollectionPin,
} from '../src/services/eliteSendService';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const PREFIX = `parcel-pin-${Date.now()}`;

describe('deliveryPinMatches (pure)', () => {
  it('prefers the secure PIN and only falls back to a legacy hash', () => {
    expect(deliveryPinMatches('1234', '1234', undefined)).toBe(true);
    expect(deliveryPinMatches('1235', '1234', undefined)).toBe(false);
    expect(deliveryPinMatches('1234', null, undefined)).toBe(false);
  });
});

describe('parcel PIN storage and lockout (emulator)', () => {
  jest.setTimeout(90000);
  const passenger = `${PREFIX}-p`;
  const driver = `${PREFIX}-d`;
  const legacyDriver = `${PREFIX}-d2`;

  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({ role: 'PASSENGER', accountStatus: 'ACTIVE', fullName: 'Parcel Pin P' });
    for (const uid of [driver, legacyDriver]) {
      await seedCompliantEliteDriver(uid, {
        isOnline: true,
        fullName: 'Parcel Pin D',
        lastKnownLocation: { latitude: -25.67, longitude: 27.24, updatedAt: Date.now() },
      });
    }
  });

  it('keeps PIN material off the delivery document and counts wrong attempts', async () => {
    const created = await createEliteSend({
      passengerUid: passenger,
      serviceLine: 'ELITE_COURIER',
      paymentMethod: 'CARD',
      prohibitedItemsAccepted: true,
      sender: { name: 'Sender', phone: '0821111111' },
      recipient: { name: 'Recipient', phone: '0822222222' },
      collection: { address: 'Boitekong Ext 2', latitude: -25.62, longitude: 27.15 },
      delivery: { address: 'Rustenburg CBD', latitude: -25.67, longitude: 27.24 },
      parcel: {
        category: 'SMALL',
        description: 'Clothes parcel',
        weightKg: 2,
        photoRefs: [`elite_courier_evidence/${passenger}/pending/packaging.jpg`],
      },
    });
    const deliveryId = String(created.deliveryId);
    expect(created.collectionPin).toMatch(/^\d{4}$/);

    const doc = (await db.collection('elite_send_deliveries').doc(deliveryId).get()).data()!;
    for (const field of ['collectionPinPlain', 'deliveryPinPlain', 'trackingTokenPlain', 'collectionPinHash', 'deliveryPinHash']) {
      expect(doc).not.toHaveProperty(field);
    }
    const secrets = (await db.collection('elite_send_deliveries').doc(deliveryId).collection('secure').doc('pins').get()).data()!;
    expect(secrets.collectionPin).toBe(created.collectionPin);
    expect(secrets.deliveryPin).toBe(created.deliveryPin);

    const asPassenger = await getEliteSendForActor(deliveryId, passenger, 'PASSENGER');
    expect(asPassenger.collectionPin).toBe(created.collectionPin);

    await acceptEliteSend(deliveryId, driver);
    const asDriver = await getEliteSendForActor(deliveryId, driver, 'DRIVER');
    expect(asDriver).not.toHaveProperty('collectionPin');

    const wrong = created.collectionPin === '0000' ? '1111' : '0000';
    await expect(verifyCollectionPin(deliveryId, driver, wrong)).rejects.toThrow(/4 attempt\(s\) left/);
    const afterWrong = (await db.collection('elite_send_deliveries').doc(deliveryId).get()).data()!;
    expect(afterWrong.pinAttemptsCollection).toBe(1);

    await expect(verifyCollectionPin(deliveryId, driver, String(created.collectionPin))).resolves.toEqual({ verified: true });
    const afterOk = (await db.collection('elite_send_deliveries').doc(deliveryId).collection('secure').doc('pins').get()).data()!;
    expect(afterOk.collectionPin).toBeNull();
    expect(afterOk.deliveryPin).toBe(created.deliveryPin);
  });

  it('migrates legacy on-document PINs into the secure subdocument when a driver accepts', async () => {
    const created = await createEliteSend({
      passengerUid: passenger,
      serviceLine: 'ELITE_COURIER',
      paymentMethod: 'CARD',
      prohibitedItemsAccepted: true,
      sender: { name: 'Sender', phone: '0821111111' },
      recipient: { name: 'Recipient', phone: '0822222222' },
      collection: { address: 'Boitekong Ext 2', latitude: -25.62, longitude: 27.15 },
      delivery: { address: 'Rustenburg CBD', latitude: -25.67, longitude: 27.24 },
      parcel: {
        category: 'SMALL',
        description: 'Legacy parcel',
        weightKg: 1,
        photoRefs: [`elite_courier_evidence/${passenger}/pending/legacy.jpg`],
      },
    });
    const deliveryId = String(created.deliveryId);
    const ref = db.collection('elite_send_deliveries').doc(deliveryId);
    // Simulate a booking written before the secure subdocument existed.
    await ref.collection('secure').doc('pins').delete();
    await ref.update({ collectionPinPlain: '5151', deliveryPinPlain: '6262' });

    await acceptEliteSend(deliveryId, legacyDriver);
    const doc = (await ref.get()).data()!;
    expect(doc).not.toHaveProperty('collectionPinPlain');
    expect(doc).not.toHaveProperty('deliveryPinPlain');
    const secrets = (await ref.collection('secure').doc('pins').get()).data()!;
    expect(secrets.collectionPin).toBe('5151');
    expect(secrets.deliveryPin).toBe('6262');
    await expect(verifyCollectionPin(deliveryId, legacyDriver, '5151')).resolves.toEqual({ verified: true });
  });
});
