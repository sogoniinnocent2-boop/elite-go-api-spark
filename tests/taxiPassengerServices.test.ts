import { createMemoryDb } from '../src/taxi/db';
import { seedCompliantTaxiOperator } from './helpers/taxiCompliant';
import { COL } from '../src/taxi/engine';
import { paymentLabel } from '../src/taxi/domain';
import * as passenger from '../src/taxi/passengerServices';
import * as schoolSafe from '../src/taxi/schoolSafeguarding';
import { employerConsentBody, guardianConsentBody } from './helpers/schoolConsent';

const TRAVEL_DATE = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

function departure(operatorUid: string, vehicleId = `veh-${operatorUid}`) {
  return {
    vehicleId,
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
    await seedCompliantTaxiOperator(db, 'driver-1', { services: ['LOCAL'] });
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
  it('runs school request → accept → confirm, records absence, and keeps learner PII first-name-only', async () => {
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
      grade: 'Grade 4',
      pickupArea: 'Boitekong',
      dropoffArea: 'Boitekong Primary',
      ...guardianConsentBody,
    });
    expect(await passenger.myLearners(db, 'parent-2')).toHaveLength(0);
    await expect(passenger.createSchoolRequest(db, 'parent-1', { plan: 'WEEKLY' })).rejects.toMatchObject({
      code: 'MISSING_FIELD',
    });
    const request = await passenger.createSchoolRequest(db, 'parent-1', {
      learnerId: learner.learnerId,
      plan: 'MONTHLY',
      direction: 'BOTH',
      days: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
      morningTime: '06:30',
      afternoonTime: '14:00',
    });
    expect(request.learnerFirstName).toBe('Lerato');
    expect(request.grade).toBe('Grade 4');
    expect(JSON.stringify(request)).not.toMatch(/surname|idNumber|address/i);
    expect(await passenger.mySchoolRequests(db, 'parent-1')).toHaveLength(1);
    await expect(passenger.acceptSchoolRequest(db, 'local-only', request.requestId, 80000)).rejects.toMatchObject({
      code: 'NOT_SCHOOL_DRIVER',
    });
    const proposed = await passenger.acceptSchoolRequest(db, 'driver-1', request.requestId, 80000);
    await expect(passenger.acceptSchoolRequest(db, 'driver-1', request.requestId, 80000)).rejects.toMatchObject({
      code: 'ALREADY_TAKEN',
    });
    expect(proposed.paymentLabel).toBe('Pending');
    expect(proposed.grade).toBe('Grade 4');
    const confirmed = await passenger.confirmSchoolContract(db, 'parent-1', proposed.contractId);
    expect(confirmed.paymentStatus).toBe('DUE');
    expect(confirmed.paymentLabel).not.toMatch(/^Paid$/);
    const absenceDate = new Date().toISOString().slice(0, 10);
    const absence = await passenger.reportSchoolAbsence(db, 'parent-1', proposed.contractId, {
      date: absenceDate,
      reason: 'Clinic appointment',
    });
    expect(absence.reason).toBe('Clinic appointment');
    await expect(
      passenger.reportSchoolAbsence(db, 'parent-2', proposed.contractId, { date: absenceDate, reason: 'Nope' })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_CONTRACT' });
    const manifest = await passenger.schoolDailyManifest(db, 'driver-1', absenceDate);
    expect(manifest.absent).toHaveLength(1);
    expect(manifest.learners.find((row: any) => row.contractId === proposed.contractId)).toBeUndefined();
    const pickupPin = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', proposed.contractId, { event: 'PICKUP' });
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', proposed.contractId, { event: 'PICKUP', code: 'WRONG' })
    ).rejects.toMatchObject({ code: 'BAD_CODE' });
    const attendance = await passenger.recordSchoolAttendance(db, 'driver-1', proposed.contractId, {
      event: 'PICKUP',
      code: pickupPin.pin,
    });
    expect(attendance.event).toBe('PICKUP');
    const history = await passenger.schoolContractHistory(db, 'parent-1', proposed.contractId);
    expect(history.attendance).toHaveLength(1);
    expect(history.absences).toHaveLength(1);
    await expect(passenger.confirmSchoolPayment(db, 'parent-1', proposed.contractId, 'CASH-WEEK-1')).rejects.toMatchObject({
      code: 'NOT_YOUR_CONTRACT',
    });
    const paid = await passenger.confirmSchoolPayment(db, 'driver-1', proposed.contractId, 'CASH-WEEK-1');
    expect(paid.paymentLabel).toBe(paymentLabel('PAID_OPERATOR_CONFIRMED'));
    expect(paid.independentlyVerified).toBe(false);
  });

  it('runs work request → accept → confirm with employer registration and payment model label', async () => {
    const db = createMemoryDb();
    await db.set(COL.operators, 'driver-1', {
      uid: 'driver-1',
      accountStatus: 'ACTIVE',
      servicesApproved: ['WORK'],
    });
    const employer = await passenger.saveEmployer(db, 'employee-1', {
      businessName: 'Elite Crew',
      registrationNumber: '2020/123456/07',
      ...employerConsentBody,
    });
    expect(await passenger.myEmployers(db, 'employee-1')).toHaveLength(1);
    expect(await passenger.myEmployers(db, 'stranger')).toHaveLength(0);
    const request = await passenger.createWorkRequest(db, 'employee-1', {
      employerId: employer.employerId,
      workplace: 'Rustenburg CBD',
      pickupArea: 'Boitekong',
      shift: 'DAY',
      startTime: '06:00',
      endTime: '17:00',
      days: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
      plan: 'WEEKLY',
      employeeCount: 3,
      group: true,
      paymentModel: 'COMPANY_PAID',
    });
    expect(request.employerName).toBe('Elite Crew');
    expect(request.paymentModel).toBe('COMPANY_PAID');
    expect(request.paymentModelLabel).toBe('Company paid');
    expect(await passenger.myWorkRequests(db, 'employee-1')).toHaveLength(1);
    const proposed = await passenger.acceptWorkRequest(db, 'driver-1', request.requestId, 45000);
    expect(proposed.status).toBe('PROPOSED');
    expect(proposed.paymentStatus).toBe('PENDING');
    expect(proposed.paymentModel).toBe('COMPANY_PAID');
    await expect(passenger.acceptWorkRequest(db, 'driver-1', request.requestId, 45000)).rejects.toMatchObject({
      code: 'ALREADY_TAKEN',
    });
    const active = await passenger.confirmWorkContract(db, 'employee-1', proposed.contractId);
    expect(active.status).toBe('ACTIVE');
    expect(active.paymentLabel).toBe('Due');
    expect(active.paymentModel).toBe('COMPANY_PAID');
    expect(active.paymentModelLabel).toBe('Company paid');
    expect(active.boardingCode).toMatch(/^[0-9A-F]+$/i);
    await expect(
      passenger.recordWorkAttendance(db, 'driver-1', proposed.contractId, { event: 'PICKUP', code: 'WRONG' })
    ).rejects.toMatchObject({ code: 'BAD_CODE' });
    const pickup = await passenger.recordWorkAttendance(db, 'driver-1', proposed.contractId, {
      event: 'PICKUP',
      code: active.boardingCode,
    });
    expect(pickup.event).toBe('PICKUP');
    await expect(passenger.recordWorkAttendance(db, 'other-driver', proposed.contractId, { event: 'DROPOFF', code: active.boardingCode })).rejects.toMatchObject({
      code: 'NOT_YOUR_CONTRACT',
    });
    const recurring = await passenger.myRecurring(db, 'employee-1');
    expect(JSON.stringify(recurring.work)).not.toMatch(/boardingCodeHash/i);
  });
});

describe('groupBookingsByStatus', () => {
  it('groups operator bookings without inventing fees', () => {
    const grouped = passenger.groupBookingsByStatus([
      { bookingId: 'a', status: 'REQUESTED', cashStatus: 'FARE_DUE' },
      { bookingId: 'b', status: 'CONFIRMED', cashStatus: 'FARE_DUE' },
      { bookingId: 'c', status: 'CONFIRMED', cashStatus: 'CASH_COLLECTED_DRIVER_REPORTED' },
      { bookingId: 'd', status: 'BOARDED', cashStatus: 'FARE_DUE' },
      { bookingId: 'e', status: 'DECLINED', cashStatus: 'FARE_DUE' },
    ]);
    expect(grouped.pending).toHaveLength(1);
    expect(grouped.confirmed).toHaveLength(2);
    expect(grouped.paid).toHaveLength(1);
    expect(grouped.unpaid).toHaveLength(2);
    expect(grouped.boarded).toHaveLength(1);
    expect(grouped.cancelled).toHaveLength(1);
  });
});
