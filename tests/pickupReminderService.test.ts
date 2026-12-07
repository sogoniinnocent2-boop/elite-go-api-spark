import {
  deliveryDocId,
  johannesburgParts,
  planDuePickupReminders,
  PICKUP_REMINDER_OFFSETS_MS,
} from '../src/services/pickupReminderService';

describe('pickupReminderService planner', () => {
  const pickupAt = Date.UTC(2026, 11, 8, 10, 0); // 12:00 SAST

  it('fires T24H only inside the scheduler window',
    () => {
      const fireAt = pickupAt - 24 * 60 * 60 * 1000;
      const due = planDuePickupReminders({
        scheduledPickupAtMs: pickupAt,
        nowMs: fireAt + 60_000,
        alreadySentKeys: new Set(),
      });
      expect(due.map((d) => d.key)).toEqual(['T24H']);
    });

  it('skips offsets already delivered',
    () => {
      const fireAt = pickupAt - 2 * 60 * 60 * 1000;
      const due = planDuePickupReminders({
        scheduledPickupAtMs: pickupAt,
        nowMs: fireAt + 30_000,
        alreadySentKeys: new Set(['T2H']),
      });
      expect(due).toHaveLength(0);
    });

  it('does not fire before the offset window',
    () => {
      const fireAt = pickupAt - 30 * 60 * 1000;
      const due = planDuePickupReminders({
        scheduledPickupAtMs: pickupAt,
        nowMs: fireAt - 60_000,
        alreadySentKeys: new Set(),
      });
      expect(due).toHaveLength(0);
    });

  it('does not fire after the tolerance window expires',
    () => {
      const fireAt = pickupAt - 30 * 60 * 1000;
      const due = planDuePickupReminders({
        scheduledPickupAtMs: pickupAt,
        nowMs: fireAt + 10 * 60 * 1000,
        alreadySentKeys: new Set(),
        windowMs: 5 * 60 * 1000,
      });
      expect(due).toHaveLength(0);
    });

  it('builds stable delivery document ids per audience',
    () => {
      expect(deliveryDocId('trip1', 'PASSENGER', 'T24H')).toBe('trip1_PASSENGER_T24H');
      expect(deliveryDocId('trip1', 'DRIVER', 'T24H')).toBe('trip1_DRIVER_T24H');
    });

  it('formats Johannesburg wall time for notification body',
    () => {
      const parts = johannesburgParts(pickupAt);
      expect(parts.date).toMatch(/^2026-12-08$/);
      expect(parts.time).toMatch(/^12:00$/);
    });

  it('exposes the three M32 offsets',
    () => {
      expect(PICKUP_REMINDER_OFFSETS_MS.map((o) => o.key)).toEqual(['T24H', 'T2H', 'T30M']);
    });
});
