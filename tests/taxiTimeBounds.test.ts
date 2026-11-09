import { createMemoryDb } from '../src/taxi/db';
import {
  CANCEL_CLOSE_MS,
  DEFAULT_GRACE_MS,
  REQUEST_CLOSE_MS,
  TaxiError,
  assertPassengerCanCancel,
  assertRequestsOpen,
  departureEpoch,
} from '../src/taxi/domain';
import * as journey from '../src/taxi/journey';

const departure = {
  departureId: 'dep-time',
  status: 'PUBLISHED',
  travelDate: '2026-11-06',
  departureTime: '10:00',
  seats: [{ number: '1', row: 1, status: 'AVAILABLE' }],
  operatorUid: 'driver-1',
};

const leaves = departureEpoch('2026-11-06', '10:00');

describe('scheduled departure cut-offs in SAST', () => {
  it('allows cancellation at 09:45:00 and 09:44:59 and rejects one millisecond later', () => {
    const booking = { status: 'AWAITING_CASH_AT_BOARDING', passengerUid: 'p' };
    expect(() => assertPassengerCanCancel(departure, booking, leaves - CANCEL_CLOSE_MS)).not.toThrow();
    expect(() => assertPassengerCanCancel(departure, booking, leaves - CANCEL_CLOSE_MS - 1000)).not.toThrow();
    expect(() => assertPassengerCanCancel(departure, booking, leaves - CANCEL_CLOSE_MS + 1)).toThrow(TaxiError);
  });

  it('rejects a new request at 09:50:00 and allows one millisecond earlier', () => {
    expect(() => assertRequestsOpen(departure, leaves - REQUEST_CLOSE_MS)).toThrow(/10 minutes/);
    expect(() => assertRequestsOpen(departure, leaves - REQUEST_CLOSE_MS - 1)).not.toThrow();
  });

  it('rejects a no-show before the five-minute grace and accepts it at the grace with contact', async () => {
    const db = createMemoryDb();
    const wall = (offsetMs: number) => {
      const clock = new Date(Date.now() + offsetMs + 2 * 60 * 60 * 1000);
      return { travelDate: clock.toISOString().slice(0, 10), departureTime: clock.toISOString().slice(11, 16) };
    };
    await db.set('taxi_departures', 'early', {
      departureId: 'early',
      operatorUid: 'driver-1',
      status: 'PUBLISHED',
      ...wall(10 * 60 * 1000),
      seats: [],
    });
    await db.set('taxi_bookings', 'bkg-early', {
      bookingId: 'bkg-early',
      departureId: 'early',
      passengerUid: 'passenger-1',
      operatorUid: 'driver-1',
      status: 'AWAITING_CASH_AT_BOARDING',
    });
    await expect(journey.reportNoShow(db, 'driver-1', 'bkg-early', { contacted: true, reason: 'Passenger not at rank' })).rejects.toMatchObject({ code: 'TOO_EARLY' });

    await db.set('taxi_departures', 'due', {
      departureId: 'due',
      operatorUid: 'driver-1',
      status: 'PUBLISHED',
      ...wall(-10 * 60 * 1000),
      seats: [],
    });
    await db.set('taxi_bookings', 'bkg-due', {
      bookingId: 'bkg-due',
      departureId: 'due',
      passengerUid: 'passenger-1',
      operatorUid: 'driver-1',
      status: 'AWAITING_CASH_AT_BOARDING',
    });
    await expect(journey.reportNoShow(db, 'driver-1', 'bkg-due', { contacted: false, reason: 'Passenger not at rank' })).rejects.toMatchObject({ code: 'CONTACT_REQUIRED' });
    const recorded = await journey.reportNoShow(db, 'driver-1', 'bkg-due', { contacted: true, reason: 'Passenger not at rank', clientRequestId: 'ns-1' });
    expect(recorded.status).toBe('MISSED_DEPARTURE');
    const replay = await journey.reportNoShow(db, 'driver-1', 'bkg-due', { contacted: true, reason: 'Passenger not at rank', clientRequestId: 'ns-1' });
    expect(replay.replayed).toBe(true);
  });
});
