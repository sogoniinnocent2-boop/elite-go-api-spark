import { createMemoryDb } from '../src/taxi/db';
import { COL } from '../src/taxi/engine';
import { paymentLabel } from '../src/taxi/domain';
import * as passenger from '../src/taxi/passengerServices';

const TRAVEL_DATE = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

function departure(operatorUid: string) {
  return {
    departureId: 'dep_local',
    serviceType: 'LOCAL',
    status: 'PUBLISHED',
    operatorUid,
    operatorName: 'Thabo Mokoena',
    driverVerified: true,
    vehicleLabel: 'Toyota Quantum',
    vehicleRegistration: 'ABC123GP',
    origin: 'Boitekong',
    destination: 'Rustenburg Taxi Rank',
    farePerPassengerCents: 1500,
    departureTime: '07:30',
    travelDate: TRAVEL_DATE,
    acceptedSeatCount: 0,
    seats: Array.from({ length: 2 }, (_, index) => ({ number: String(index + 1), row: 1, status: 'AVAILABLE' })),
  };
}

describe('local taxi requests', () => {
  it('keeps a request unconfirmed until the driver accepts, then blocks extra seats', async () => {
    const db = createMemoryDb();
    await db.set(COL.departures, 'dep_local', departure('driver-1'));
    const first = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: 'dep_local',
      seatCount: 1,
      passengerName: 'Amina Naidoo',
    });
    expect(first.status).toBe('REQUESTED');
    expect(first.receiptReady).toBe(false);
    await expect(passenger.acceptLocalRequest(db, 'driver-2', first.bookingId)).rejects.toMatchObject({ code: 'NOT_YOUR_REQUEST' });
    const accepted = await passenger.acceptLocalRequest(db, 'driver-1', first.bookingId);
    expect(accepted.status).toBe('CONFIRMED');
    expect(accepted.reference).toBeTruthy();
    expect(accepted.vehicleRegistration).toBe('ABC123GP');
    expect(accepted.cashLabel.toLowerCase()).not.toContain('paid');

    const second = await passenger.createLocalRequest(db, 'passenger-b', {
      departureId: 'dep_local',
      seatCount: 1,
      passengerName: 'Second Passenger',
    });
    await passenger.acceptLocalRequest(db, 'driver-1', second.bookingId);
    await expect(
      passenger.createLocalRequest(db, 'passenger-c', {
        departureId: 'dep_local',
        seatCount: 1,
        passengerName: 'Third Passenger',
      })
    ).rejects.toMatchObject({ code: 'TAXI_FULL' });
  });
});

describe('school and work contracts', () => {
  it('hides another parent\'s learner and requires a code before handover', async () => {
    const db = createMemoryDb();
    await db.set(COL.operators, 'driver-1', {
      uid: 'driver-1',
      accountStatus: 'ACTIVE',
      servicesApproved: ['SCHOOL'],
      fullName: 'School Driver',
    });
    const learner = await passenger.saveLearner(db, 'parent-1', {
      firstName: 'Lerato',
      schoolName: 'Boitekong Primary',
      pickupArea: 'Boitekong',
      dropoffArea: 'Boitekong Primary',
    });
    expect(await passenger.myLearners(db, 'parent-2')).toHaveLength(0);
    const request = await passenger.createSchoolRequest(db, 'parent-1', {
      learnerId: learner.learnerId,
      plan: 'MONTHLY',
      direction: 'BOTH',
    });
    await expect(passenger.acceptSchoolRequest(db, 'local-only', request.requestId, 80000)).rejects.toMatchObject({
      code: 'NOT_SCHOOL_DRIVER',
    });
    const proposed = await passenger.acceptSchoolRequest(db, 'driver-1', request.requestId, 80000);
    await expect(passenger.acceptSchoolRequest(db, 'driver-1', request.requestId, 80000)).rejects.toMatchObject({
      code: 'ALREADY_TAKEN',
    });
    expect(proposed.paymentLabel).toBe('Pending');
    const confirmed = await passenger.confirmSchoolContract(db, 'parent-1', proposed.contractId);
    expect(confirmed.paymentStatus).toBe('DUE');
    expect(confirmed.paymentLabel).not.toMatch(/^Paid$/);
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', proposed.contractId, { event: 'PICKUP', code: 'WRONG' })
    ).rejects.toMatchObject({ code: 'BAD_CODE' });
    const attendance = await passenger.recordSchoolAttendance(db, 'driver-1', proposed.contractId, {
      event: 'PICKUP',
      code: confirmed.pickupCode,
    });
    expect(attendance.event).toBe('PICKUP');
    const paid = await passenger.confirmSchoolPayment(db, 'driver-1', proposed.contractId, 'CASH-WEEK-1');
    expect(paid.paymentLabel).toBe(paymentLabel('PAID_OPERATOR_CONFIRMED'));
    expect(paid.independentlyVerified).toBe(false);
  });

  it('lets one driver accept a work request and blocks a second', async () => {
    const db = createMemoryDb();
    await db.set(COL.operators, 'driver-1', {
      uid: 'driver-1',
      accountStatus: 'ACTIVE',
      servicesApproved: ['WORK'],
    });
    const request = await passenger.createWorkRequest(db, 'employee-1', {
      employerName: 'Elite Crew',
      workplace: 'Rustenburg CBD',
      pickupArea: 'Boitekong',
      shift: 'DAY',
      plan: 'WEEKLY',
      employeeCount: 3,
      group: true,
    });
    const proposed = await passenger.acceptWorkRequest(db, 'driver-1', request.requestId, 45000);
    expect(proposed.status).toBe('PROPOSED');
    expect(proposed.paymentStatus).toBe('PENDING');
    await expect(passenger.acceptWorkRequest(db, 'driver-1', request.requestId, 45000)).rejects.toMatchObject({
      code: 'ALREADY_TAKEN',
    });
    const active = await passenger.confirmWorkContract(db, 'employee-1', proposed.contractId);
    expect(active.status).toBe('ACTIVE');
    expect(active.paymentLabel).toBe('Due');
    const pickup = await passenger.recordWorkAttendance(db, 'driver-1', proposed.contractId, { event: 'PICKUP' });
    expect(pickup.event).toBe('PICKUP');
    await expect(passenger.recordWorkAttendance(db, 'other-driver', proposed.contractId, { event: 'DROPOFF' })).rejects.toMatchObject({
      code: 'NOT_YOUR_CONTRACT',
    });
  });
});
