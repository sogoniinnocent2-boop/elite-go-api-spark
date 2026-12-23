/**
 * Runs after the Jest environment is ready (and after setupFiles env vars).
 * Drains fire-and-forget notification work so suites do not log after teardown.
 * Cancels leftover REQUESTED trips only when a loopback Firestore emulator is reachable.
 *
 * Memory-only suites (School/Work TaxiDb) must not hang or contact cloud Firebase
 * when the emulator is down. Integration suites still fail loud via requireFirestoreEmulator.
 */
import { drainPendingNotifications } from '../src/services/notificationService';
import { assertLoopbackEmulatorHost, isFirestoreEmulatorReachable } from './helpers/emulatorReachable';

async function cancelLeftoverRequestedTrips(): Promise<number> {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (!host) return 0;
  assertLoopbackEmulatorHost(host, 'jest.afterEnv');
  if (!(await isFirestoreEmulatorReachable(750))) {
    return 0;
  }
  const { db } = await import('../src/config/firebase');
  let cancelled = 0;
  // Cap iterations so a pathological emulator never hangs teardown.
  for (let i = 0; i < 10; i++) {
    const snap = await db.collection('trips').where('status', '==', 'REQUESTED').limit(200).get();
    if (snap.empty) break;
    const batch = db.batch();
    for (const doc of snap.docs) {
      batch.set(
        doc.ref,
        {
          status: 'CANCELLED',
          cancellationReason: 'jest-afterenv-requested-cleanup',
          cancelledAt: Date.now(),
        },
        { merge: true }
      );
      cancelled += 1;
    }
    await batch.commit();
    if (snap.size < 200) break;
  }
  return cancelled;
}

beforeAll(async () => {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (host) {
    assertLoopbackEmulatorHost(host, 'jest.afterEnv');
    const reachable = await isFirestoreEmulatorReachable(750);
    process.env.ELITE_JEST_FIRESTORE_REACHABLE = reachable ? 'true' : 'false';
  } else {
    process.env.ELITE_JEST_FIRESTORE_REACHABLE = 'false';
  }
  await cancelLeftoverRequestedTrips();
});

afterAll(async () => {
  if (process.env.ELITE_JEST_FIRESTORE_REACHABLE === 'false') {
    await Promise.race([
      drainPendingNotifications(),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  } else {
    await drainPendingNotifications();
  }
  await cancelLeftoverRequestedTrips();
});
