/**
 * M26 Driver OTP — unit tests (hashing, expiry, replay, rate, role gate).
 * Uses Firestore emulator when available; pure crypto helpers always run.
 */

import {
  __testGenerateOtp,
  __testHashOtp,
  DRIVER_OTP_ROLES,
  maskPhone,
} from '../src/services/driverOtpService';

describe('driverOtpService helpers', () => {
  it('generates a 6-digit OTP', () => {
    for (let i = 0; i < 20; i++) {
      const code = __testGenerateOtp();
      expect(code).toMatch(/^\d{6}$/);
    }
  });

  it('hashes OTPs with salt (never equal to plaintext)', () => {
    const hash = __testHashOtp('123456', 'salt-a');
    expect(hash).toHaveLength(64);
    expect(hash).not.toContain('123456');
    expect(__testHashOtp('123456', 'salt-a')).toBe(hash);
    expect(__testHashOtp('123456', 'salt-b')).not.toBe(hash);
    expect(__testHashOtp('654321', 'salt-a')).not.toBe(hash);
  });

  it('masks phone numbers', () => {
    expect(maskPhone('+27821234567')).toBe('***4567');
    expect(maskPhone('12')).toBe('***');
  });

  it('requires OTP for driver roles only', () => {
    expect(DRIVER_OTP_ROLES.has('DRIVER')).toBe(true);
    expect(DRIVER_OTP_ROLES.has('TAXI_DRIVER')).toBe(true);
    expect(DRIVER_OTP_ROLES.has('FLEET_OWNER')).toBe(true);
    expect(DRIVER_OTP_ROLES.has('PASSENGER')).toBe(false);
    expect(DRIVER_OTP_ROLES.has('ADMIN')).toBe(false);
  });
});

describe('driverOtpService Firestore flow', () => {
  const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;

  const maybe = hasEmulator ? it : it.skip;

  maybe('start → verify → replay rejected; wrong code fails; expiry enforced', async () => {
    jest.resetModules();
    process.env.ELITE_ENV = process.env.ELITE_ENV || 'EMULATOR_PILOT';
    process.env.OTP_DEV_EXPOSE = '1';

    const { db } = await import('../src/config/firebase');
    const svc = await import('../src/services/driverOtpService');

    const uid = `otp-test-${Date.now()}`;
    await db.collection('users').doc(uid).set({
      role: 'DRIVER',
      email: `otp.${uid}@example.com`,
      phone: '+27820001111',
      verificationStatus: 'APPROVED',
      accountStatus: 'ACTIVE',
    });

    const started = await svc.startDriverOtpChallenge({ uid, channel: 'EMAIL', deviceId: 'dev-1' });
    expect(started.challengeId).toBeTruthy();
    expect(started.maskedDestination).toContain('***@');
    expect(started.devCode).toMatch(/^\d{6}$/);

    await expect(
      svc.verifyDriverOtpChallenge({
        uid,
        challengeId: started.challengeId,
        code: '000000',
        deviceId: 'dev-1',
      })
    ).rejects.toMatchObject({ code: 'OTP_INVALID' });

    const ok = await svc.verifyDriverOtpChallenge({
      uid,
      challengeId: started.challengeId,
      code: started.devCode!,
      deviceId: 'dev-1',
    });
    expect(ok.verified).toBe(true);

    await expect(
      svc.verifyDriverOtpChallenge({
        uid,
        challengeId: started.challengeId,
        code: started.devCode!,
        deviceId: 'dev-1',
      })
    ).rejects.toMatchObject({ code: 'OTP_REPLAY' });

    const status = await svc.getDriverOtpStatus(uid);
    expect(status.required).toBe(true);
    expect(status.verified).toBe(true);

    // Expired challenge
    const started2 = await svc.startDriverOtpChallenge({ uid, channel: 'EMAIL', deviceId: 'dev-2' });
    await db.collection(svc.OTP_CHALLENGES).doc(started2.challengeId).set(
      { expiresAt: Date.now() - 1000 },
      { merge: true }
    );
    await expect(
      svc.verifyDriverOtpChallenge({
        uid,
        challengeId: started2.challengeId,
        code: started2.devCode || '123456',
        deviceId: 'dev-2',
      })
    ).rejects.toMatchObject({ code: 'OTP_EXPIRED' });

    // Passenger not gated
    const pax = `otp-pax-${Date.now()}`;
    await db.collection('users').doc(pax).set({ role: 'PASSENGER', email: 'pax@example.com' });
    const paxStatus = await svc.getDriverOtpStatus(pax);
    expect(paxStatus.required).toBe(false);
    expect(paxStatus.verified).toBe(true);
  }, 30000);
});
