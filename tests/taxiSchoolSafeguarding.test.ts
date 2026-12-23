import { createMemoryDb } from '../src/taxi/db';
import { COL } from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';
import * as schoolSafe from '../src/taxi/schoolSafeguarding';
import { employerConsentBody, guardianConsentBody } from './helpers/schoolConsent';

async function activeSchoolContract() {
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
    ...guardianConsentBody,
  });
  const request = await passenger.createSchoolRequest(db, 'parent-1', {
    learnerId: learner.learnerId,
    plan: 'WEEKLY',
  });
  const proposed = await passenger.acceptSchoolRequest(db, 'driver-1', request.requestId, 80000);
  await passenger.confirmSchoolContract(db, 'parent-1', proposed.contractId);
  return { db, learner, contractId: proposed.contractId };
}

describe('school safeguarding workflows', () => {
  it('rejects checkbox-only guardian consent and stores named authority evidence', async () => {
    const db = createMemoryDb();
    await expect(
      passenger.saveLearner(db, 'parent-1', {
        firstName: 'Lerato',
        schoolName: 'Boitekong Primary',
        guardianConsent: true,
      })
    ).rejects.toMatchObject({ code: 'GUARDIAN_IDENTITY_REQUIRED' });
    const learner = await passenger.saveLearner(db, 'parent-1', {
      firstName: 'Lerato',
      schoolName: 'Boitekong Primary',
      ...guardianConsentBody,
    });
    expect(learner.consentId).toBeTruthy();
    expect(learner.guardianRelationship).toBe('PARENT');
  });

  it('issues event-scoped daily PINs, blocks strangers, replay and reuse across events', async () => {
    const { db, contractId } = await activeSchoolContract();
    await expect(
      schoolSafe.issueSchoolDailyPin(db, 'parent-2', contractId, { event: 'PICKUP' })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_CONTRACT' });
    await expect(
      schoolSafe.issueSchoolDailyPin(db, 'driver-1', contractId, { event: 'PICKUP' })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_CONTRACT' });
    const pickup = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, { event: 'PICKUP' });
    const dropoff = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, { event: 'DROPOFF' });
    expect(pickup.pin).not.toBe(dropoff.pin);
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', contractId, { event: 'DROPOFF', code: pickup.pin })
    ).rejects.toMatchObject({ code: 'BAD_CODE' });
    const recorded = await passenger.recordSchoolAttendance(db, 'driver-1', contractId, {
      event: 'PICKUP',
      code: pickup.pin,
    });
    expect(recorded.verifiedBy).toBe('driver-1');
    expect(recorded.note).toMatch(/not proof of attendance/);
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', contractId, { event: 'PICKUP', code: pickup.pin })
    ).rejects.toMatchObject({ code: 'ALREADY_RECORDED' });
    await expect(
      schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, { event: 'PICKUP' })
    ).rejects.toMatchObject({ code: 'PIN_ALREADY_USED' });
  });

  it('recovers an unused daily PIN and invalidates the previous code', async () => {
    const { db, contractId } = await activeSchoolContract();
    const first = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, { event: 'PICKUP' });
    await expect(
      schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, { event: 'PICKUP' })
    ).rejects.toMatchObject({ code: 'PIN_ALREADY_ISSUED' });
    const recovered = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, {
      event: 'PICKUP',
      recover: true,
    });
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', contractId, { event: 'PICKUP', code: first.pin })
    ).rejects.toMatchObject({ code: 'BAD_CODE' });
    const recorded = await passenger.recordSchoolAttendance(db, 'driver-1', contractId, {
      event: 'PICKUP',
      code: recovered.pin,
    });
    expect(recorded.event).toBe('PICKUP');
  });

  it('records missed-pickup exceptions without authorising handover', async () => {
    const { db, contractId } = await activeSchoolContract();
    const row = await schoolSafe.reportSchoolException(db, 'driver-1', contractId, {
      type: 'DRIVER_NOT_ARRIVED',
      note: 'Traffic',
    });
    expect(row.status).toBe('OPEN');
    expect(row.handoverAuthorised).toBe(false);
    expect(row.responsibleParty).toBe('OPERATOR');
    const emergency = await schoolSafe.reportSchoolException(db, 'parent-1', contractId, { type: 'EMERGENCY' });
    expect(emergency.status).toBe('ESCALATED');
    await expect(
      schoolSafe.reportSchoolException(db, 'stranger', contractId, { type: 'PIN_FAILURE' })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_CONTRACT' });
  });

  it('restricts emergency contacts and school incidents to authorised roles', async () => {
    const { db, learner, contractId } = await activeSchoolContract();
    await schoolSafe.saveLearnerEmergencyContact(db, 'parent-1', learner.learnerId, {
      name: 'Aunt',
      phone: '0820000000',
      relationship: 'AUNT',
    });
    const parentView = await schoolSafe.listLearnerEmergencyContacts(db, 'parent-1', learner.learnerId);
    expect(parentView).toHaveLength(1);
    await expect(
      schoolSafe.listLearnerEmergencyContacts(db, 'stranger', learner.learnerId)
    ).rejects.toMatchObject({ code: 'NOT_AUTHORISED' });
    const incident = await schoolSafe.reportSchoolIncident(db, 'parent-1', {
      contractId,
      description: 'Learner not at gate',
    });
    await expect(schoolSafe.getSchoolIncident(db, 'stranger', incident.incidentId)).rejects.toMatchObject({
      code: 'NOT_AUTHORISED',
    });
    const handled = await schoolSafe.adminHandleSchoolIncident(db, 'admin-1', incident.incidentId, {
      status: 'ASSIGNED',
      note: 'Safety desk',
    });
    expect(handled.handlerUid).toBe('admin-1');
    expect(handled.history.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps original payment records immutable through dispute, correction and reversal', async () => {
    const { db, contractId } = await activeSchoolContract();
    await passenger.confirmSchoolPayment(db, 'driver-1', contractId, 'CASH-WEEK-1');
    const historyBefore = await schoolSafe.paymentCorrectionHistory(db, 'driver-1', contractId);
    const originalId = historyBefore.originals[0].paymentId;
    const originalStatus = historyBefore.originals[0].status;
    await expect(
      schoolSafe.requestSchoolPaymentCorrection(db, 'parent-1', contractId, {
        kind: 'REVERSAL',
        reason: 'Parent cannot reverse',
      })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_CONTRACT' });
    await expect(
      passenger.confirmSchoolPayment(db, 'driver-1', contractId, { reference: 'CASH-BAD', amountCents: 1 })
    ).rejects.toMatchObject({ code: 'AMOUNT_MISMATCH' });
    const requested = await schoolSafe.requestSchoolPaymentCorrection(db, 'driver-1', contractId, {
      kind: 'REVERSAL',
      reason: 'Cash was not received',
    });
    await expect(
      schoolSafe.approveSchoolPaymentCorrection(db, 'driver-1', requested.correctionId, { decision: 'APPROVE' })
    ).rejects.toMatchObject({ code: 'SELF_APPROVAL' });
    const approved = await schoolSafe.approveSchoolPaymentCorrection(db, 'admin-1', requested.correctionId, {
      decision: 'APPROVE',
    });
    expect(approved.originalPaymentUnchanged).toBe(true);
    expect(approved.independentlyVerified).toBe(false);
    const historyAfter = await schoolSafe.paymentCorrectionHistory(db, 'admin-1', contractId, true);
    expect(historyAfter.originals[0].paymentId).toBe(originalId);
    expect(historyAfter.originals[0].status).toBe(originalStatus);
    expect(historyAfter.paymentStatus).toBe('REVERSED');
    await expect(
      schoolSafe.requestSchoolPaymentCorrection(db, 'driver-1', contractId, {
        kind: 'REVERSAL',
        reason: 'Again',
      })
    ).rejects.toMatchObject({ code: 'ALREADY_REVERSED' });
    await expect(
      passenger.confirmSchoolPayment(db, 'driver-1', contractId, { reference: 'CASH-WEEK-2' })
    ).rejects.toMatchObject({ code: 'PAYMENT_LOCKED' });
  });

  it('rejects an expired daily PIN and a revoked guardian consent', async () => {
    const { db, learner, contractId } = await activeSchoolContract();
    const yesterday = '2020-01-01';
    const issued = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, {
      event: 'PICKUP',
      date: yesterday,
    });
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', contractId, {
        event: 'PICKUP',
        code: issued.pin,
        date: yesterday,
      })
    ).rejects.toMatchObject({ code: 'PIN_EXPIRED' });
    await schoolSafe.revokeSchoolConsent(db, 'parent-1', learner.learnerId, 'Guardian withdrew authority');
    await expect(
      schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, { event: 'DROPOFF' })
    ).rejects.toMatchObject({ code: 'CONSENT_REVOKED' });
    const consentRows = (await db.list(COL.consentRecords, { field: 'learnerId', value: learner.learnerId })).map(
      (row) => row.data
    );
    expect(consentRows[0].contractId).toBe(contractId);
    expect(consentRows[0].revoked).toBe(true);
  });

  it('invalidates unused PINs and denies pickup, drop-off, replay and replacement after revoke', async () => {
    const { db, learner, contractId } = await activeSchoolContract();
    const pickup = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, { event: 'PICKUP' });
    const dropoff = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, { event: 'DROPOFF' });
    const revoked = await schoolSafe.revokeSchoolConsent(db, 'parent-1', learner.learnerId, 'Guardian withdrew authority');
    expect(revoked.revokedBy).toBe('parent-1');
    expect(revoked.reason).toBe('Guardian withdrew authority');
    expect(revoked.contractIds).toContain(contractId);
    const pins = (await db.list(COL.schoolDailyPins, { field: 'learnerId', value: learner.learnerId })).map((row) => row.data);
    expect(pins.every((pin) => pin.invalidatedAt && pin.invalidReason === 'CONSENT_REVOKED')).toBe(true);
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', contractId, { event: 'PICKUP', code: pickup.pin })
    ).rejects.toMatchObject({ code: 'CONSENT_REVOKED' });
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', contractId, { event: 'DROPOFF', code: dropoff.pin })
    ).rejects.toMatchObject({ code: 'CONSENT_REVOKED' });
    await expect(
      schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, { event: 'PICKUP', recover: true })
    ).rejects.toMatchObject({ code: 'CONSENT_REVOKED' });
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', contractId, { event: 'PICKUP', code: pickup.pin })
    ).rejects.toMatchObject({ code: 'CONSENT_REVOKED' });
  });

  it('keeps recorded attendance after revoke and leaves an unrelated contract PIN usable', async () => {
    const first = await activeSchoolContract();
    const pickup = await schoolSafe.issueSchoolDailyPin(first.db, 'parent-1', first.contractId, { event: 'PICKUP' });
    const recorded = await passenger.recordSchoolAttendance(first.db, 'driver-1', first.contractId, {
      event: 'PICKUP',
      code: pickup.pin,
    });
    await schoolSafe.revokeSchoolConsent(first.db, 'parent-1', first.learner.learnerId, 'Stop transport');
    const history = (await first.db.list(COL.attendance, { field: 'contractId', value: first.contractId })).map(
      (row) => row.data
    );
    expect(history.some((row) => row.attendanceId === recorded.attendanceId)).toBe(true);

    const db = first.db;
    await db.set(COL.operators, 'driver-2', {
      uid: 'driver-2',
      accountStatus: 'ACTIVE',
      servicesApproved: ['SCHOOL'],
      fullName: 'Second School Driver',
    });
    const otherLearner = await passenger.saveLearner(db, 'parent-2', {
      firstName: 'Thabo',
      schoolName: 'Boitekong Primary',
      ...guardianConsentBody,
    });
    const otherRequest = await passenger.createSchoolRequest(db, 'parent-2', {
      learnerId: otherLearner.learnerId,
      plan: 'WEEKLY',
    });
    const otherProposed = await passenger.acceptSchoolRequest(db, 'driver-2', otherRequest.requestId, 80000);
    await passenger.confirmSchoolContract(db, 'parent-2', otherProposed.contractId);
    const otherPin = await schoolSafe.issueSchoolDailyPin(db, 'parent-2', otherProposed.contractId, { event: 'PICKUP' });
    const otherRecorded = await passenger.recordSchoolAttendance(db, 'driver-2', otherProposed.contractId, {
      event: 'PICKUP',
      code: otherPin.pin,
    });
    expect(otherRecorded.event).toBe('PICKUP');
  });

  it('rejects unauthorised consent revoke and treats duplicate revoke as idempotent', async () => {
    const { db, learner } = await activeSchoolContract();
    await expect(
      schoolSafe.revokeSchoolConsent(db, 'stranger', learner.learnerId, 'Not the guardian')
    ).rejects.toMatchObject({ code: 'NOT_YOUR_LEARNER' });
    const first = await schoolSafe.revokeSchoolConsent(db, 'parent-1', learner.learnerId, 'First revoke');
    const second = await schoolSafe.revokeSchoolConsent(db, 'parent-1', learner.learnerId, 'Second revoke');
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.revokedAt).toBe(first.revokedAt);
  });

  it('serialises concurrent consent revoke and attendance so a stale PIN cannot win after revoke', async () => {
    const { db, learner, contractId } = await activeSchoolContract();
    const pickup = await schoolSafe.issueSchoolDailyPin(db, 'parent-1', contractId, { event: 'PICKUP' });
    const [revokeResult, attendanceResult] = await Promise.allSettled([
      schoolSafe.revokeSchoolConsent(db, 'parent-1', learner.learnerId, 'Concurrent revoke'),
      passenger.recordSchoolAttendance(db, 'driver-1', contractId, { event: 'PICKUP', code: pickup.pin }),
    ]);
    expect(revokeResult.status).toBe('fulfilled');
    const attendance = (await db.list(COL.attendance, { field: 'contractId', value: contractId })).map((row) => row.data);
    if (attendanceResult.status === 'fulfilled') {
      expect(attendance).toHaveLength(1);
    } else {
      expect(attendanceResult.reason).toMatchObject({ code: 'CONSENT_REVOKED' });
      expect(attendance).toHaveLength(0);
    }
    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', contractId, { event: 'PICKUP', code: pickup.pin })
    ).rejects.toMatchObject({ code: expect.stringMatching(/CONSENT_REVOKED|ALREADY_RECORDED/) });
  });

  it('blocks work requests and boarding after employer consent revoke', async () => {
    const db = createMemoryDb();
    const employer = await passenger.saveEmployer(db, 'owner-1', { businessName: 'MineCo', ...employerConsentBody });
    await expect(
      schoolSafe.revokeWorkConsent(db, 'stranger', employer.employerId, 'No authority')
    ).rejects.toMatchObject({ code: 'NOT_YOUR_EMPLOYER' });
    const first = await schoolSafe.revokeWorkConsent(db, 'owner-1', employer.employerId, 'Authority withdrawn');
    const second = await schoolSafe.revokeWorkConsent(db, 'owner-1', employer.employerId, 'Again');
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    await expect(
      passenger.createWorkRequest(db, 'owner-1', {
        employerId: employer.employerId,
        workplace: 'Mine',
        pickupArea: 'Gate',
        plan: 'WEEKLY',
      })
    ).rejects.toMatchObject({ code: 'CONSENT_REVOKED' });
  });

  it('denies work pickup and drop-off after employer consent revoke and keeps prior attendance', async () => {
    const db = createMemoryDb();
    await db.set(COL.operators, 'work-driver', {
      uid: 'work-driver',
      accountStatus: 'ACTIVE',
      servicesApproved: ['WORK'],
      fullName: 'Work Driver',
    });
    const employer = await passenger.saveEmployer(db, 'owner-1', { businessName: 'MineCo', ...employerConsentBody });
    const request = await passenger.createWorkRequest(db, 'owner-1', {
      employerId: employer.employerId,
      workplace: 'Mine',
      pickupArea: 'Gate',
      plan: 'WEEKLY',
    });
    const proposed = await passenger.acceptWorkRequest(db, 'work-driver', request.requestId, 50000);
    const confirmed = await passenger.confirmWorkContract(db, 'owner-1', proposed.contractId);
    const recorded = await passenger.recordWorkAttendance(db, 'work-driver', proposed.contractId, {
      event: 'PICKUP',
      code: confirmed.boardingCode,
    });
    await schoolSafe.revokeWorkConsent(db, 'owner-1', employer.employerId, 'Authority withdrawn');
    const history = (await db.list(COL.attendance, { field: 'contractId', value: proposed.contractId })).map((row) => row.data);
    expect(history.some((row) => row.attendanceId === recorded.attendanceId)).toBe(true);
    await expect(
      passenger.recordWorkAttendance(db, 'work-driver', proposed.contractId, {
        event: 'DROPOFF',
        code: confirmed.boardingCode,
      })
    ).rejects.toMatchObject({ code: 'CONSENT_REVOKED' });
  });

  it('lets admin escalate an exception without authorising handover', async () => {
    const { db, contractId } = await activeSchoolContract();
    const row = await schoolSafe.reportSchoolException(db, 'driver-1', contractId, { type: 'PIN_FAILURE' });
    const listed = await schoolSafe.listSchoolExceptions(db, 'parent-1', contractId);
    expect(listed[0].exceptionId).toBe(row.exceptionId);
    await expect(schoolSafe.listSchoolExceptions(db, 'stranger', contractId)).rejects.toMatchObject({
      code: 'NOT_YOUR_CONTRACT',
    });
    const handled = await schoolSafe.adminHandleSchoolException(db, 'admin-1', row.exceptionId, {
      status: 'RESOLVED',
      note: 'Parent confirmed no handover',
    });
    expect(handled.handoverAuthorised).toBe(false);
    expect(handled.escalationOutcome).toBe('ADMIN_RESOLVED_NO_AUTO_HANDOVER');
  });

  it('rejects a correction amount that does not match the original payment', async () => {
    const { db, contractId } = await activeSchoolContract();
    await passenger.confirmSchoolPayment(db, 'driver-1', contractId, 'CASH-WEEK-1');
    await expect(
      schoolSafe.requestSchoolPaymentCorrection(db, 'driver-1', contractId, {
        kind: 'CORRECTION',
        reason: 'Wrong amount',
        amountCents: 1,
      })
    ).rejects.toMatchObject({ code: 'AMOUNT_MISMATCH' });
    const history = await schoolSafe.paymentCorrectionHistory(db, 'parent-1', contractId);
    expect(history.originals[0].status).toBe('PAID_OPERATOR_CONFIRMED');
    expect(history.originals[0].independentlyVerified).toBe(false);
  });

  it('requires named employer authority evidence', async () => {
    const db = createMemoryDb();
    await expect(
      passenger.saveEmployer(db, 'owner-1', { businessName: 'MineCo', ...{ employerAuthorityConsent: true } })
    ).rejects.toMatchObject({ code: 'EMPLOYER_IDENTITY_REQUIRED' });
    const employer = await passenger.saveEmployer(db, 'owner-1', { businessName: 'MineCo', ...employerConsentBody });
    expect(employer.consentId).toBeTruthy();
  });
});
