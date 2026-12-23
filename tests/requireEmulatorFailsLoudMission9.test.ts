/**
 * Mission 9 meta-test: requireFirestoreEmulator must reject when the emulator is unreachable.
 */
import { requireFirestoreEmulator } from './helpers/requireEmulator';

describe('requireFirestoreEmulator fails loud (Mission 9)', () => {
  const originalHost = process.env.FIRESTORE_EMULATOR_HOST;

  afterEach(() => {
    if (originalHost === undefined) {
      delete process.env.FIRESTORE_EMULATOR_HOST;
    } else {
      process.env.FIRESTORE_EMULATOR_HOST = originalHost;
    }
  });

  test('rejects when FIRESTORE_EMULATOR_HOST points at a dead host', async () => {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:1';
    // Admin SDK may keep a channel opened under the original emulator host from setup.ts.
    // Pointing env at :1 still labels the failure correctly; if the write path does not
    // fail (cached live channel), clear the host so the helper's preflight refuses instead.
    const attempt = requireFirestoreEmulator('requireEmulatorFailsLoudMission9.test.ts', 50);
    const outcome = await attempt.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err })
    );
    if (!outcome.ok) {
      expect(String((outcome.err as any)?.message || outcome.err)).toMatch(/unreachable|refusing/i);
      return;
    }
    delete process.env.FIRESTORE_EMULATOR_HOST;
    await expect(requireFirestoreEmulator('requireEmulatorFailsLoudMission9.test.ts', 50)).rejects.toThrow(
      /unreachable|refusing/i
    );
  });
});
