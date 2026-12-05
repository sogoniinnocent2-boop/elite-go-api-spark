import {
  formatBookingDateTime,
  resolveBookingTiming,
  validateScheduledAppointment,
  distinctTimestampFields,
  SA_TIME_ZONE,
} from '../src/services/bookingDateTime';

describe('bookingDateTime', () => {
  test('distinguishes NOW vs SCHEDULED',
    () => {
      expect(resolveBookingTiming({ bookingType: 'NOW' })).toBe('NOW');
      expect(resolveBookingTiming({ bookingType: 'SCHEDULED', scheduledForMs: Date.now() + 3600000 })).toBe(
        'SCHEDULED'
      );
    }
  );

  test('formats Africa/Johannesburg labels without inventing times', () => {
    const scheduledForMs = Date.parse('2026-12-18T06:30:00.000Z'); // 08:30 SAST
    const display = formatBookingDateTime({
      bookingType: 'SCHEDULED',
      scheduledForMs,
    });
    expect(display.timing).toBe('SCHEDULED');
    expect(display.zoneId).toBe(SA_TIME_ZONE);
    expect(display.timeLabel).toBe('08:30');
    expect(display.summaryLine).toContain('SCHEDULED');
    expect(display.summaryLine).toContain('08:30');
  });

  test('rejects past and too-soon scheduled appointments', () => {
    const now = Date.parse('2026-12-05T10:00:00.000Z');
    expect(
      validateScheduledAppointment({
        product: 'SCHEDULED',
        scheduledForMs: now - 120000,
        nowMs: now,
      }).code
    ).toBe('SCHEDULE_IN_PAST');
    expect(
      validateScheduledAppointment({
        product: 'SCHEDULED',
        scheduledForMs: now + 5 * 60 * 1000,
        nowMs: now,
      }).code
    ).toBe('SCHEDULE_TOO_SOON');
    expect(
      validateScheduledAppointment({
        product: 'SCHEDULED',
        scheduledForMs: now + 45 * 60 * 1000,
        nowMs: now,
      }).ok
    ).toBe(true);
  });

  test('keeps timestamp fields distinct', () => {
    const fields = distinctTimestampFields({
      createdAt: 1,
      scheduledFor: 2,
      acceptedAt: 3,
      arrivedAt: 4,
      startedAt: 5,
      completedAt: 6,
    });
    expect(fields.requestedAt).toBe(1);
    expect(fields.scheduledFor).toBe(2);
    expect(fields.confirmedAt).toBe(3);
    expect(fields.collectedAt).toBe(5);
    expect(fields.completedAt).toBe(6);
  });
});
