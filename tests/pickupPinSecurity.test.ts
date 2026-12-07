import { db } from '../src/config/firebase';
import {
  MAX_PIN_ATTEMPTS,
  acceptTripRequest,
  hashPickupPin,
  pickupPinMatches,
  verifyPickupPinTrusted,
} from '../src/services/tripLifecycle';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

describe('pickupPinMatches (pure)', () => {
  test('secure PIN is authoritative', () => {
    expect(pickupPinMatches('4826', '4826', {})).toBe(true);
    expect(pickupPinMatches(' 4826 ', '4826', {})).toBe(true);
    expect(pickupPinMatches('4827', '4826', {})).toBe(false);
    // A stale legacy hash must not override the secure PIN.
    expect(pickupPinMatches('1111', '4826', { pickupPinHash: hashPickupPin('1111') })).toBe(false);
  });

  test('legacy fields are only a fallback when no secure PIN exists', () => {
    expect(pickupPinMatches('1111', null, { pickupPinHash: hashPickupPin('1111') })).toBe(true);
    expect(pickupPinMatches('2222', undefined, { pickupPin: '2222' })).toBe(true);
    expect(pickupPinMatches('2222', null, {})).toBe(false);
  });
});

describe('pickup PIN verification (emulator)', () => {
  let ready = false;
  const run = `pin${Date.now().toString(36)}`;
  const PICKUP = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
  const DEST = { address: 'OR Tambo', latitude: -26.1367, longitude: 28.2411 };

  beforeAll(async () => {
    try {
      await Promise.race([
        db.collection('_health').doc('pickupPinSecurity').set({ at: Date.now() }, { merge: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('firestore-timeout')), 4000)),
      ]);
      ready = true;
    } catch {
      console.warn('[pickupPinSecurity.test] Firestore emulator unavailable; emulator cases skipped.');
    }
  });

  async function seedTrip(tag: string, status: 'REQUESTED' | 'ACCEPTED', legacy: Record<string, unknown> = {}) {
    const passenger = `${run}-p-${tag}`;
    const driver = `${run}-d-${tag}`;
    const tripId = `${run}-trip-${tag}`;
    const pin = '4826';
    await db.collection('users').doc(passenger).set({ role: 'PASSENGER', fullName: 'Pin P', email: `${passenger}@example.com` });
    await seedCompliantEliteDriver(driver, { isOnline: true, fullName: 'Pin D', email: `${driver}@example.com` });
    const now = Date.now();
    await db.collection('trips').doc(tripId).set({
      tripId,
      passengerUid: passenger,
      ...(status === 'ACCEPTED' ? { driverUid: driver, assignmentStatus: 'LIVE', acceptedAt: now } : {}),
      status,
      bookingType: 'NOW',
      pickupLocation: PICKUP,
      destination: DEST,
      fareEstimate: 180,
      pinAttempts: 0,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 300_000,
      ...legacy,
    });
    await db.collection('trips').doc(tripId).collection('secure').doc('pin').set({ pickupPin: pin, createdAt: now });
    return { tripId, driver, pin };
  }

  test('wrong PINs are counted and lock the trip after the maximum', async () => {
    if (!ready) return;
    const { tripId, driver, pin } = await seedTrip('lock', 'ACCEPTED');
    for (let i = 1; i <= MAX_PIN_ATTEMPTS; i++) {
      await expect(verifyPickupPinTrusted(tripId, driver, '0000')).rejects.toThrow(
        i < MAX_PIN_ATTEMPTS ? /Incorrect pickup PIN/ : /Too many invalid PIN attempts/
      );
      const snap = await db.collection('trips').doc(tripId).get();
      expect(snap.data()?.pinAttempts).toBe(i);
    }
    // Even the correct PIN is refused once locked.
    await expect(verifyPickupPinTrusted(tripId, driver, pin)).rejects.toThrow(/Too many invalid PIN attempts/);
    const snap = await db.collection('trips').doc(tripId).get();
    expect(snap.data()?.status).toBe('ACCEPTED');
  });

  test('correct PIN starts the trip and scrubs legacy PIN material', async () => {
    if (!ready) return;
    const { tripId, driver, pin } = await seedTrip('legacy', 'ACCEPTED', {
      pickupPinHash: hashPickupPin('4826'),
      pickupPin: '4826',
    });
    const res = await verifyPickupPinTrusted(tripId, driver, pin);
    expect(res.status).toBe('IN_PROGRESS');
    const data = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(data).not.toHaveProperty('pickupPinHash');
    expect(data).not.toHaveProperty('pickupPin');
    expect(data.pinAttempts).toBe(0);
  });

  test('accepting a legacy trip removes the PIN hash before the driver can read it', async () => {
    if (!ready) return;
    const { tripId, driver } = await seedTrip('accept', 'REQUESTED', { pickupPinHash: hashPickupPin('4826') });
    await acceptTripRequest(tripId, driver);
    const data = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(data.driverUid).toBe(driver);
    expect(data).not.toHaveProperty('pickupPinHash');
  });
});
