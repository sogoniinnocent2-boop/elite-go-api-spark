import {
  audienceSentKeys,
  deliveryDocId,
  johannesburgParts,
  planDuePickupReminders,
  PICKUP_REMINDER_OFFSETS_MS,
} from '../src/services/pickupReminderService';

describe('pickupReminderService planner', () => {
  const pickupAt = Date.UTC(2026, 11, 8, 10, 0); // 12:00 SAST

  it('fires T24H only inside the scheduler window', () => {
    const fireAt = pickupAt - 24 * 60 * 60 * 1000;
    const due = planDuePickupReminders({
      scheduledPickupAtMs: pickupAt,
      nowMs: fireAt + 60_000,
      alreadySentKeys: new Set(),
    });
    expect(due.map((d) => d.key)).toEqual(['T24H']);
  });

  it('skips offsets already delivered', () => {
    const fireAt = pickupAt - 2 * 60 * 60 * 1000;
    const due = planDuePickupReminders({
      scheduledPickupAtMs: pickupAt,
      nowMs: fireAt + 30_000,
      alreadySentKeys: new Set(['T2H']),
    });
    expect(due).toHaveLength(0);
  });

  it('does not fire before the offset window', () => {
    const fireAt = pickupAt - 30 * 60 * 1000;
    const due = planDuePickupReminders({
      scheduledPickupAtMs: pickupAt,
      nowMs: fireAt - 60_000,
      alreadySentKeys: new Set(),
    });
    expect(due).toHaveLength(0);
  });

  it('does not fire after the tolerance window expires', () => {
    const fireAt = pickupAt - 30 * 60 * 1000;
    const due = planDuePickupReminders({
      scheduledPickupAtMs: pickupAt,
      nowMs: fireAt + 10 * 60 * 1000,
      alreadySentKeys: new Set(),
      windowMs: 5 * 60 * 1000,
    });
    expect(due).toHaveLength(0);
  });

  it('builds schedule- and driver-aware delivery document ids', () => {
    expect(deliveryDocId('trip1', 'PASSENGER', 'T24H', pickupAt)).toBe(`trip1_PASSENGER_T24H_${pickupAt}`);
    expect(deliveryDocId('trip1', 'DRIVER', 'T24H', pickupAt, 'drvA')).toBe(
      `trip1_DRIVER_T24H_${pickupAt}_drvA`
    );
    expect(deliveryDocId('trip1', 'PASSENGER', 'T24H', pickupAt + 3_600_000)).not.toBe(
      deliveryDocId('trip1', 'PASSENGER', 'T24H', pickupAt)
    );
  });

  it('formats Johannesburg wall time for notification body', () => {
    const parts = johannesburgParts(pickupAt);
    expect(parts.date).toMatch(/^2026-12-08$/);
    expect(parts.time).toMatch(/^12:00$/);
  });

  it('exposes the three M32 offsets', () => {
    expect(PICKUP_REMINDER_OFFSETS_MS.map((o) => o.key)).toEqual(['T24H', 'T2H', 'T30M']);
  });

  it('ignores cancelled and prior-schedule deliveries when computing sent keys', () => {
    const keys = audienceSentKeys(
      [
        { audience: 'PASSENGER', offsetKey: 'T24H', scheduledPickupAtMs: pickupAt, status: 'CLAIMED' },
        { audience: 'PASSENGER', offsetKey: 'T2H', scheduledPickupAtMs: pickupAt, status: 'CANCELLED' },
        {
          audience: 'PASSENGER',
          offsetKey: 'T30M',
          scheduledPickupAtMs: pickupAt - 86_400_000,
          status: 'CLAIMED',
        },
      ],
      'PASSENGER',
      { scheduledPickupAtMs: pickupAt }
    );
    expect([...keys]).toEqual(['T24H']);
  });

  it('allows a new Driver to receive reminders after reassignment', () => {
    const keysOld = audienceSentKeys(
      [{ audience: 'DRIVER', offsetKey: 'T24H', scheduledPickupAtMs: pickupAt, uid: 'drv-old', status: 'CLAIMED' }],
      'DRIVER',
      { scheduledPickupAtMs: pickupAt, uid: 'drv-new' }
    );
    expect(keysOld.has('T24H')).toBe(false);

    const keysSame = audienceSentKeys(
      [{ audience: 'DRIVER', offsetKey: 'T24H', scheduledPickupAtMs: pickupAt, uid: 'drv-new', status: 'CLAIMED' }],
      'DRIVER',
      { scheduledPickupAtMs: pickupAt, uid: 'drv-new' }
    );
    expect(keysSame.has('T24H')).toBe(true);
  });
});
