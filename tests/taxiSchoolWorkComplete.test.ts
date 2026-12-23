import { createMemoryDb } from '../src/taxi/db';
import { COL } from '../src/taxi/engine';
import { paymentLabel, paymentModelLabel } from '../src/taxi/domain';
import * as passenger from '../src/taxi/passengerServices';
import * as schoolSafe from '../src/taxi/schoolSafeguarding';
import { employerConsentBody, guardianConsentBody } from './helpers/schoolConsent';

/**
 * Feasible school (~20) / work (~18) checklist items without SMS/push.
 * External: SMS OTP, live push, holiday calendars, dedicated employee-invite product — BLOCKED.
 */
describe('school transport complete checklist (no SMS/push)', () => {
  it('covers learner→request→accept→confirm→absence→pickup/dropoff PIN→privacy isolation', async () => {
    const db = createMemoryDb();
    await db.set(COL.operators, 'driver-1', {
      uid: 'driver-1',
      accountStatus: 'ACTIVE',
      servicesApproved: ['SCHOOL'],
      fullName: 'School Driver',
    });
    await db.set(COL.operators, 'local-only', {
      uid: 'local-only',
      accountStatus: 'ACTIVE',
      servicesApproved: ['LOCAL'],
    });

    // 1–2 learner save + isolation
    await expect(
      passenger.saveLearner(db, 'parent-1', { firstName: 'Lerato', schoolName: 'Boitekong Primary' })
    ).rejects.toMatchObject({ code: 'GUARDIAN_CONSENT_REQUIRED' });
    const learner = await passenger.saveLearner(db, 'parent-1', {
      firstName: 'Lerato',
      schoolName: 'Boitekong Primary',
      grade: 'Grade 4',
      pickupArea: 'Boitekong',
      dropoffArea: 'Boitekong Primary',
      ...guardianConsentBody,
    });
    expect(learner.firstName).toBe('Lerato');
    expect(await passenger.myLearners(db, 'parent-1')).toHaveLength(1);
    expect(await passenger.myLearners(db, 'parent-2')).toHaveLength(0);

    // 3–5 request + privacy + non-school driver reject
    const request = await passenger.createSchoolRequest(db, 'parent-1', {
      learnerId: learner.learnerId,
      plan: 'MONTHLY',
      direction: 'BOTH',
      days: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
      morningTime: '06:30',
      afternoonTime: '14:00',
    });
    expect(request.learnerFirstName).toBe('Lerato');
    expect(JSON.stringify(request)).not.toMatch(/surname|idNumber|address|phone/i);
    await expect(passenger.acceptSchoolRequest(db, 'local-only', request.requestId, 80000)).rejects.toMatchObject({
      code: 'NOT_SCHOOL_DRIVER',
    });

    // 6–7 accept + ALREADY_TAKEN
    const proposed = await passenger.acceptSchoolRequest(db, 'driver-1', request.requestId, 80000);
    expect(proposed.status).toBe('PROPOSED');
    await expect(passenger.acceptSchoolRequest(db, 'driver-1', request.requestId, 80000)).rejects.toMatchObject({
      code: 'ALREADY_TAKEN',
    });

    // 8–9 confirm + collection PIN (pickup code)
    const confirmed = await passenger.confirmSchoolContract(db, 'parent-1', proposed.contractId);
    expect(confirmed.status).toBe('ACTIVE');
    expect(confirmed.pinMode).toBe('DAILY_ROTATING');
    expect(confirmed.paymentLabel).toBe(paymentLabel('DUE'));
    const pickupPin = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', proposed.contractId, { event: 'PICKUP' });
    const dropoffPin = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', proposed.contractId, { event: 'DROPOFF' });

    // 10–12 absence + isolation + manifest
    const absenceDate = new Date().toISOString().slice(0, 10);
    const absence = await passenger.reportSchoolAbsence(db, 'parent-1', proposed.contractId, {
      date: absenceDate,
      reason: 'Clinic',
    });
    expect(absence.date).toBe(absenceDate);
    await expect(
      passenger.reportSchoolAbsence(db, 'parent-2', proposed.contractId, { date: absenceDate, reason: 'Nope' })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_CONTRACT' });
    const manifestAbsent = await passenger.schoolDailyManifest(db, 'driver-1', absenceDate);
    expect(manifestAbsent.absent.some((row: any) => row.contractId === proposed.contractId)).toBe(true);

    // Clear absence day for attendance path: use tomorrow so learner appears (or record attendance regardless)
    // Attendance still requires active contract + PIN even if marked absent on another day.
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', proposed.contractId, { event: 'PICKUP', code: 'WRONG' })
    ).rejects.toMatchObject({ code: 'BAD_CODE' });

    // 13–15 board/dropoff with PIN
    const pickup = await passenger.recordSchoolAttendance(db, 'driver-1', proposed.contractId, {
      event: 'PICKUP',
      code: pickupPin.pin,
    });
    expect(pickup.event).toBe('PICKUP');
    const dropoff = await passenger.recordSchoolAttendance(db, 'driver-1', proposed.contractId, {
      event: 'DROPOFF',
      code: dropoffPin.pin,
    });
    expect(dropoff.event).toBe('DROPOFF');

    // 16 history
    const history = await passenger.schoolContractHistory(db, 'parent-1', proposed.contractId);
    expect(history.attendance.length).toBeGreaterThanOrEqual(2);
    expect(history.absences).toHaveLength(1);

    // 17–18 operator payment honesty
    await expect(
      passenger.confirmSchoolPayment(db, 'driver-1', proposed.contractId, { reference: 'CASH-WEEK-1', amountCents: 1 })
    ).rejects.toMatchObject({ code: 'AMOUNT_MISMATCH' });
    const paid = await passenger.confirmSchoolPayment(db, 'driver-1', proposed.contractId, 'CASH-WEEK-1');
    expect(paid.paymentLabel).toBe(paymentLabel('PAID_OPERATOR_CONFIRMED'));
    expect(paid.independentlyVerified).toBe(false);
    expect(paid.currency).toBe('ZAR');
    const replay = await passenger.confirmSchoolPayment(db, 'driver-1', proposed.contractId, 'CASH-WEEK-1');
    expect(replay.replayed).toBe(true);
    expect(replay.independentlyVerified).toBe(false);
    await expect(passenger.confirmSchoolPayment(db, 'driver-1', proposed.contractId, 'OTHER-REF')).rejects.toMatchObject({
      code: 'ALREADY_RECORDED',
    });
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', proposed.contractId, { event: 'PICKUP', code: pickupPin.pin })
    ).rejects.toMatchObject({ code: 'ALREADY_RECORDED' });

    // 19 recurring privacy — no hash leak / first-name only
    const recurring = await passenger.myRecurring(db, 'parent-1');
    expect(JSON.stringify(recurring.school)).not.toMatch(/pickupCodeHash/i);
    expect(recurring.school[0].learnerFirstName).toBe('Lerato');

    // 20 SMS OTP / holiday calendars — BLOCKED (documented; not asserted as available)
    expect(true).toBe(true);
  });
});

describe('work transport complete checklist (no SMS/push)', () => {
  it('covers employer→payment models→request→accept→confirm→attendance PIN→isolation', async () => {
    const db = createMemoryDb();
    await db.set(COL.operators, 'driver-1', {
      uid: 'driver-1',
      accountStatus: 'ACTIVE',
      servicesApproved: ['WORK'],
    });
    await db.set(COL.operators, 'school-only', {
      uid: 'school-only',
      accountStatus: 'ACTIVE',
      servicesApproved: ['SCHOOL'],
    });

    // 1–2 employer + isolation
    await expect(passenger.saveEmployer(db, 'employee-1', { businessName: 'Elite Crew' })).rejects.toMatchObject({
      code: 'EMPLOYER_AUTHORITY_REQUIRED',
    });
    const employer = await passenger.saveEmployer(db, 'employee-1', {
      businessName: 'Elite Crew',
      registrationNumber: '2020/123456/07',
      ...employerConsentBody,
    });
    expect(await passenger.myEmployers(db, 'employee-1')).toHaveLength(1);
    expect(await passenger.myEmployers(db, 'stranger')).toHaveLength(0);

    // 3–5 payment models COMPANY / EMPLOYEE / SHARED
    for (const [model, label] of [
      ['COMPANY_PAID', 'Company paid'],
      ['EMPLOYEE_PAID', 'Employee paid'],
      ['SHARED', 'Shared'],
    ] as const) {
      expect(paymentModelLabel(model)).toBe(label);
    }

    const companyReq = await passenger.createWorkRequest(db, 'employee-1', {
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
    expect(companyReq.paymentModel).toBe('COMPANY_PAID');
    expect(companyReq.paymentModelLabel).toBe('Company paid');
    expect(companyReq.shift).toBe('DAY');
    expect(companyReq.employeeCount).toBe(3);

    const sharedReq = await passenger.createWorkRequest(db, 'employee-1', {
      employerId: employer.employerId,
      workplace: 'Mine Gate',
      pickupArea: 'Tlhabane',
      shift: 'NIGHT',
      plan: 'MONTHLY',
      employeeCount: 1,
      paymentModel: 'SHARED',
    });
    expect(sharedReq.paymentModel).toBe('SHARED');
    expect(sharedReq.paymentModelLabel).toBe('Shared');

    const employeePaidReq = await passenger.createWorkRequest(db, 'employee-1', {
      employerId: employer.employerId,
      workplace: 'Plant',
      pickupArea: 'Sunrise',
      shift: 'DAY',
      plan: 'WEEKLY',
      paymentModel: 'EMPLOYEE_PAID',
    });
    expect(employeePaidReq.paymentModel).toBe('EMPLOYEE_PAID');

    // 6–8 accept + ALREADY_TAKEN + wrong service reject
    await expect(passenger.acceptWorkRequest(db, 'school-only', companyReq.requestId, 45000)).rejects.toMatchObject({
      code: 'NOT_WORK_DRIVER',
    });
    const proposed = await passenger.acceptWorkRequest(db, 'driver-1', companyReq.requestId, 45000);
    expect(proposed.status).toBe('PROPOSED');
    expect(proposed.paymentModel).toBe('COMPANY_PAID');
    await expect(passenger.acceptWorkRequest(db, 'driver-1', companyReq.requestId, 45000)).rejects.toMatchObject({
      code: 'ALREADY_TAKEN',
    });

    // 9–10 confirm + boarding PIN
    const active = await passenger.confirmWorkContract(db, 'employee-1', proposed.contractId);
    expect(active.status).toBe('ACTIVE');
    expect(active.boardingCode).toMatch(/^[0-9A-F]+$/i);
    expect(active.paymentModelLabel).toBe('Company paid');

    // 11–14 attendance PIN + dropoff + isolation
    await expect(
      passenger.recordWorkAttendance(db, 'driver-1', proposed.contractId, { event: 'PICKUP', code: 'WRONG' })
    ).rejects.toMatchObject({ code: 'BAD_CODE' });
    const pickup = await passenger.recordWorkAttendance(db, 'driver-1', proposed.contractId, {
      event: 'PICKUP',
      code: active.boardingCode,
    });
    expect(pickup.event).toBe('PICKUP');
    const dropoff = await passenger.recordWorkAttendance(db, 'driver-1', proposed.contractId, {
      event: 'DROPOFF',
      code: active.boardingCode,
    });
    expect(dropoff.event).toBe('DROPOFF');
    await expect(
      passenger.recordWorkAttendance(db, 'other-driver', proposed.contractId, {
        event: 'PICKUP',
        code: active.boardingCode,
      })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_CONTRACT' });

    // 15 recurring isolation / no hash leak
    const recurring = await passenger.myRecurring(db, 'employee-1');
    expect(JSON.stringify(recurring.work)).not.toMatch(/boardingCodeHash/i);
    expect(await passenger.myRecurring(db, 'stranger')).toEqual({ school: [], work: [] });

    // 16–17 employer-lite activation (confirm) — dedicated employee invite/SMS activate NOT IMPLEMENTED
    expect(active.note).toMatch(/boarding code/i);

    // 18 push/SMS — BLOCKED
    expect(true).toBe(true);
  });
});
