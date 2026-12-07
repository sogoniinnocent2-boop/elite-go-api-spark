import crypto from 'crypto';
import { db } from '../src/config/firebase';
import {
  evaluateNotificationGate,
  getNotificationPreferences,
  inQuietHours,
  localClockInTimeZone,
  nextQuietHoursEndMs,
  setNotificationPreferences,
} from '../src/services/notificationPreferences';
import {
  drainPendingNotifications,
  processDeferredNotificationsTick,
  sendNotificationToUser,
} from '../src/services/notificationService';
import {
  deliverDailyChallengeNotificationForUser,
  getDailyChallengeNotificationAdminReport,
} from '../src/services/elitePlay/dailyChallengeNotificationService';
import {
  clockInTimeZone,
  validatePickupHoursPreferences,
} from '../src/services/pickupHoursPolicy';

function uid(label: string) {
  return `qh-dc-${label}-${crypto.randomBytes(4).toString('hex')}`;
}

describe('Quiet Hours, Deferrals & Daily Challenge Notifications', () => {
  const createdUsers: string[] = [];

  afterAll(async () => {
    await drainPendingNotifications();
    await Promise.all(createdUsers.map((id) => db.collection('users').doc(id).delete().catch(() => {})));
  });

  it('validates quiet-hours ranges and timezone cleanly', async () => {
    const u = uid('val');
    createdUsers.push(u);

    await expect(setNotificationPreferences(u, { quietHoursStartMin: 1320, quietHoursEndMin: null })).rejects.toThrow(
      /INVALID_ARGUMENT/
    );
    await expect(setNotificationPreferences(u, { quietHoursStartMin: 600, quietHoursEndMin: 600 })).rejects.toThrow(
      /identical/i
    );
    await expect(setNotificationPreferences(u, { quietHoursStartMin: -1, quietHoursEndMin: 300 })).rejects.toThrow(
      /0 and 1439/
    );
    await expect(setNotificationPreferences(u, { timezone: 'Mars/Olympus' })).rejects.toThrow(/timezone/i);

    const saved = await setNotificationPreferences(u, {
      quietHoursStartMin: 22 * 60, // 22:00
      quietHoursEndMin: 7 * 60, // 07:00
      timezone: 'Africa/Johannesburg',
      quietHoursMode: 'DEFER_NON_CRITICAL',
    });
    expect(saved.quietHoursEnabled).toBe(true);
    expect(saved.quietHoursStartMin).toBe(1320);
    expect(saved.quietHoursEndMin).toBe(420);
    expect(saved.timezone).toBe('Africa/Johannesburg');
  });

  it('evaluates overnight quiet hours in SAST and computes exact end timestamp', () => {
    // 2026-12-06 21:30 UTC == 23:30 SAST (inside 22:00..07:00 quiet hours)
    const lateSast = Date.parse('2026-12-06T21:30:00.000Z');
    const prefs = {
      quietHoursStartMin: 22 * 60,
      quietHoursEndMin: 7 * 60,
      timezone: 'Africa/Johannesburg',
    };
    expect(inQuietHours(prefs, lateSast)).toBe(true);
    const endMs = nextQuietHoursEndMs(prefs, lateSast);
    // 07:00 SAST next day == 05:00 UTC (+ 15s margin)
    expect(endMs).toBe(Date.parse('2026-12-07T05:00:15.000Z'));
    expect(inQuietHours(prefs, endMs)).toBe(false);

    // Same instant in UTC is 21:30 (outside 22:00..07:00!)
    expect(inQuietHours({ ...prefs, timezone: 'UTC' }, lateSast)).toBe(false);
  });

  it('bypasses quiet hours for critical SOS while deferring non-critical alerts without duplicates', async () => {
    const u = uid('defer');
    createdUsers.push(u);
    await db.collection('users').doc(u).set({ role: 'PASSENGER', accountStatus: 'ACTIVE' });
    await setNotificationPreferences(u, {
      quietHoursStartMin: 22 * 60,
      quietHoursEndMin: 7 * 60,
      timezone: 'Africa/Johannesburg',
      quietHoursMode: 'DEFER_NON_CRITICAL',
    });

    const duringQuietMs = Date.parse('2026-12-06T21:30:00.000Z'); // 23:30 SAST
    expect(await evaluateNotificationGate(u, 'SAFETY_SOS', duringQuietMs)).toBe('ALLOW');
    expect(await evaluateNotificationGate(u, 'TRIP_ACCEPTED', duringQuietMs)).toBe('ALLOW_SILENT');
    expect(await evaluateNotificationGate(u, 'ELITE_PLAY_DAILY_CHALLENGE', duringQuietMs)).toBe('DEFER');

    const idKey = `DEFER-TEST-${u}`;
    const s1 = await sendNotificationToUser(
      u,
      'PASSENGER',
      { title: 'Daily Challenge', body: 'Ready!' },
      { eventType: 'ELITE_PLAY_DAILY_CHALLENGE', idempotencyKey: idKey, nowMs: duringQuietMs }
    );
    const s2 = await sendNotificationToUser(
      u,
      'PASSENGER',
      { title: 'Daily Challenge', body: 'Ready!' },
      { eventType: 'ELITE_PLAY_DAILY_CHALLENGE', idempotencyKey: idKey, nowMs: duringQuietMs }
    );
    expect(s1).toBe('DEFERRED');
    expect(s2).toBe('DEFERRED');

    // Flush right after quiet hours end (07:05 SAST = 05:05 UTC)
    const afterQuietMs = Date.parse('2026-12-07T05:05:00.000Z');
    const flushed = await processDeferredNotificationsTick(afterQuietMs);
    expect(flushed.delivered).toBeGreaterThanOrEqual(1);

    // Second flush delivers nothing twice
    const flushedAgain = await processDeferredNotificationsTick(afterQuietMs + 60_000);
    expect(flushedAgain.delivered).toBe(0);
  });

  it('sends Daily Challenge notifications once per day, respects opt-out & defers for moving drivers', async () => {
    const pax = uid('pax');
    const drvMoving = uid('drv-mov');
    const drvOptOut = uid('drv-opt');
    createdUsers.push(pax, drvMoving, drvOptOut);

    const noonSast = Date.parse('2026-12-06T10:00:00.000Z'); // 12:00 SAST
    const today = localClockInTimeZone(noonSast, 'Africa/Johannesburg').date;

    await Promise.all([
      db.collection('users').doc(pax).set({ role: 'PASSENGER', accountStatus: 'ACTIVE' }),
      db.collection('users').doc(drvMoving).set({
        role: 'DRIVER',
        verificationStatus: 'APPROVED',
        accountStatus: 'ACTIVE',
        lastKnownLocation: { latitude: -26.1, longitude: 28.0, speedMps: 12, updatedAt: noonSast },
      }),
      db.collection('users').doc(drvOptOut).set({
        role: 'DRIVER',
        verificationStatus: 'APPROVED',
        accountStatus: 'ACTIVE',
      }),
    ]);

    await db.collection('users').doc(drvOptOut).collection('settings').doc('elitePlay').set({
      dailyChallengeNotifications: false,
    });

    const p1 = await deliverDailyChallengeNotificationForUser({
      uid: pax,
      audience: 'PASSENGER',
      user: { role: 'PASSENGER' },
      nowMs: noonSast,
    });
    const p2 = await deliverDailyChallengeNotificationForUser({
      uid: pax,
      audience: 'PASSENGER',
      user: { role: 'PASSENGER' },
      nowMs: noonSast + 60_000,
    });
    expect(p1).toBe('SENT');
    expect(p2).toBe('ALREADY_SENT');

    const dMov = await deliverDailyChallengeNotificationForUser({
      uid: drvMoving,
      audience: 'DRIVER',
      user: {
        role: 'DRIVER',
        verificationStatus: 'APPROVED',
        lastKnownLocation: { latitude: -26.1, longitude: 28.0, speedMps: 12, updatedAt: noonSast },
      },
      nowMs: noonSast,
    });
    expect(dMov).toBe('DEFERRED_DRIVING');

    const dOpt = await deliverDailyChallengeNotificationForUser({
      uid: drvOptOut,
      audience: 'DRIVER',
      user: { role: 'DRIVER', verificationStatus: 'APPROVED' },
      nowMs: noonSast,
    });
    expect(dOpt).toBe('OPTED_OUT');

    const adminReport = await getDailyChallengeNotificationAdminReport(today);
    expect(adminReport.totalRecords).toBeGreaterThanOrEqual(2);
    expect((await getNotificationPreferences(pax)).timezone).toBe('Africa/Johannesburg');
  });

  it('supports Pickup Hours timezone evaluation and rejects invalid preferred times', () => {
    const instant = Date.parse('2026-12-06T10:30:00.000Z');
    expect(clockInTimeZone(instant, 'Africa/Johannesburg').minutes).toBe(12 * 60 + 30);
    expect(clockInTimeZone(instant, 'UTC').minutes).toBe(10 * 60 + 30);

    const invalid = validatePickupHoursPreferences({
      enabled: true,
      preferredTimes: { MORNING: '15:00' }, // Afternoon time placed in MORNING!
      timeZone: 'Invalid/Zone',
    });
    expect(invalid.ok).toBe(false);
  });
});
