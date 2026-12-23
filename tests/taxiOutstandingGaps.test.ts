import { createMemoryDb } from '../src/taxi/db';
import { COL } from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';
import { employerConsentBody, guardianConsentBody } from './helpers/schoolConsent';
import { taxiNotify, taxiNotificationProviders } from '../src/taxi/notify';

describe('work employee invitations', () => {
  async function seedEmployer(db = createMemoryDb(), ownerUid = 'owner-1') {
    const employer = await passenger.saveEmployer(db, ownerUid, { businessName: 'MineCo', ...employerConsentBody });
    return { db, ownerUid, employer };
  }

  it('creates invite with hashed token, once-on-create inviteCode, PILOT_CODE_ONLY delivery', async () => {
    const { db, ownerUid, employer } = await seedEmployer();
    const invite = await passenger.inviteWorkEmployee(db, ownerUid, {
      employerId: employer.employerId,
      name: 'Thabo',
      email: 'thabo@example.com',
    });
    expect(invite.status).toBe('INVITED');
    expect(invite.inviteCode).toMatch(/^[a-f0-9]{48}$/);
    expect(invite.deliveryStatus).toBe('PILOT_CODE_ONLY');
    expect(invite.smsDelivery).toBe('UNAVAILABLE');
    expect(invite.emailDelivery).toBe('UNAVAILABLE');
    expect(invite.pushDelivery).toBe('UNAVAILABLE');
    expect(invite.intendedEmailMasked).toContain('***');
    const stored = await db.get(COL.workEmployeeInvitations, invite.invitationId);
    expect(stored).toBeTruthy();
    expect(stored!.tokenHash).toBeTruthy();
    expect(stored!.tokenHash).not.toBe(invite.inviteCode);
  });

  it('claim creates employee; claim replay is idempotent; revoked/expired/cross-employer blocked', async () => {
    const { db, ownerUid, employer } = await seedEmployer();
    const invite = await passenger.inviteWorkEmployee(db, ownerUid, {
      employerId: employer.employerId,
      name: 'Lebo',
      email: 'lebo@example.com',
      phone: '0821234567',
    });

    const claimed = await passenger.claimWorkEmployeeInvitation(db, 'emp-1', { token: invite.inviteCode });
    expect(claimed.status).toBe('ACCEPTED');
    expect(claimed.idempotent).toBe(false);
    expect(claimed.employeeId).toBeTruthy();

    const replay = await passenger.claimWorkEmployeeInvitation(db, 'emp-1', { token: invite.inviteCode });
    expect(replay.idempotent).toBe(true);

    await expect(
      passenger.claimWorkEmployeeInvitation(db, 'emp-2', { token: invite.inviteCode })
    ).rejects.toMatchObject({ code: 'INVITE_CONSUMED' });

    const invite2 = await passenger.inviteWorkEmployee(db, ownerUid, {
      employerId: employer.employerId,
      name: 'Other',
      email: 'other@example.com',
    });
    await passenger.revokeWorkEmployeeInvitation(db, ownerUid, invite2.invitationId);
    await expect(
      passenger.claimWorkEmployeeInvitation(db, 'emp-3', { token: invite2.inviteCode })
    ).rejects.toMatchObject({ code: 'INVITE_REVOKED' });

    const invite3 = await passenger.inviteWorkEmployee(db, ownerUid, {
      employerId: employer.employerId,
      name: 'Expire',
      email: 'expire@example.com',
    });
    const row = await db.get(COL.workEmployeeInvitations, invite3.invitationId);
    expect(row).toBeTruthy();
    row!.expiresAt = Date.now() - 1000;
    await db.set(COL.workEmployeeInvitations, invite3.invitationId, row!);
    await expect(
      passenger.claimWorkEmployeeInvitation(db, 'emp-4', { token: invite3.inviteCode })
    ).rejects.toMatchObject({ code: 'INVITE_EXPIRED' });

    const otherOwner = await passenger.saveEmployer(db, 'owner-2', { businessName: 'OtherCo', ...employerConsentBody });
    const foreign = await passenger.inviteWorkEmployee(db, 'owner-2', {
      employerId: otherOwner.employerId,
      name: 'X',
      email: 'x@example.com',
    });
    await expect(
      passenger.listWorkEmployeeInvitations(db, ownerUid, otherOwner.employerId)
    ).rejects.toMatchObject({ code: 'NOT_YOUR_EMPLOYER' });
    await expect(
      passenger.revokeWorkEmployeeInvitation(db, ownerUid, foreign.invitationId)
    ).rejects.toMatchObject({ code: 'NOT_YOUR_EMPLOYER' });
  });

  it('resend invalidates old token; patch assignment + deactivate', async () => {
    const { db, ownerUid, employer } = await seedEmployer();
    const invite = await passenger.inviteWorkEmployee(db, ownerUid, {
      employerId: employer.employerId,
      name: 'Pat',
      email: 'pat@example.com',
    });
    const oldCode = invite.inviteCode;
    const resent = await passenger.resendWorkEmployeeInvitation(db, ownerUid, invite.invitationId);
    expect(resent.inviteCode).toBeTruthy();
    expect(resent.inviteCode).not.toBe(oldCode);
    await expect(
      passenger.claimWorkEmployeeInvitation(db, 'emp-9', { token: oldCode })
    ).rejects.toMatchObject({ code: 'INVITE_NOT_FOUND' });

    const claimed = await passenger.claimWorkEmployeeInvitation(db, 'emp-9', { token: resent.inviteCode });
    const patched = await passenger.patchWorkEmployee(db, ownerUid, claimed.employeeId!, {
      routeId: 'route_1',
      shift: 'NIGHT',
      seatLabel: 'A1',
    });
    expect(patched.routeId).toBe('route_1');
    expect(patched.shift).toBe('NIGHT');
    expect(patched.seatLabel).toBe('A1');
    const deactivated = await passenger.deactivateWorkEmployee(db, ownerUid, claimed.employeeId!);
    expect(deactivated.status).toBe('DEACTIVATED');
    const mine = await passenger.myWorkEmployments(db, 'emp-9');
    expect(mine.employees.some((e: any) => e.employeeId === claimed.employeeId)).toBe(true);
  });
});

describe('admin passengers suspend', () => {
  const travelDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  function localDeparture() {
    return {
      departureId: 'dep_suspend_local',
      serviceType: 'LOCAL',
      status: 'PUBLISHED',
      operatorUid: 'driver-1',
      operatorName: 'Thabo',
      driverVerified: true,
      vehicleLabel: 'Quantum',
      vehicleRegistration: 'ABC123GP',
      origin: 'Boitekong',
      destination: 'Rustenburg',
      farePerPassengerCents: 1500,
      departureTime: '07:30',
      travelDate,
      acceptedSeatCount: 0,
      seats: Array.from({ length: 4 }, (_, index) => ({
        number: String(index + 1),
        row: 1,
        status: 'AVAILABLE',
      })),
    };
  }

  it('lists masked passengers, suspends, blocks via assert, reinstates', async () => {
    const db = createMemoryDb();
    await db.set(COL.bookings, 'bk1', {
      bookingId: 'bk1',
      passengerUid: 'pax-1',
      passengerName: 'Ada',
      status: 'COMPLETED',
      createdAt: Date.now(),
    });
    await db.set(COL.passengerAdminState, 'pax-1', {
      uid: 'pax-1',
      email: 'ada@example.com',
      phone: '0829998877',
      fullName: 'Ada',
      status: 'ACTIVE',
    });

    const listed = await passenger.listAdminPassengers(db, { q: 'ada' });
    expect(listed.passengers).toHaveLength(1);
    expect(listed.passengers[0].emailMasked).toContain('***');
    expect(listed.passengers[0].phoneMasked).toMatch(/\*\*\*\d{4}/);

    const suspended = await passenger.suspendAdminPassenger(db, 'ops-1', 'pax-1', 'Fraud review');
    expect(suspended.status).toBe('SUSPENDED');
    await expect(passenger.assertPassengerNotSuspended(db, 'pax-1')).rejects.toMatchObject({
      code: 'PASSENGER_SUSPENDED',
    });

    const books = await passenger.adminPassengerBookings(db, 'pax-1');
    expect(books.bookings).toHaveLength(1);
    const audit = await passenger.adminPassengerAudit(db, 'pax-1');
    expect(audit.audit.some((a: any) => a.action === 'PASSENGER_SUSPENDED')).toBe(true);

    const back = await passenger.reinstateAdminPassenger(db, 'ops-1', 'pax-1', 'Cleared');
    expect(back.status).toBe('ACTIVE');
    await expect(passenger.assertPassengerNotSuspended(db, 'pax-1')).resolves.toBeUndefined();
  });

  it('createLocalRequest rejects PASSENGER_SUSPENDED after suspend; succeeds after reinstate', async () => {
    const db = createMemoryDb();
    await db.set(COL.departures, 'dep_suspend_local', localDeparture());
    await db.set(COL.passengerAdminState, 'pax-1', {
      uid: 'pax-1',
      email: 'ada@example.com',
      phone: '0829998877',
      fullName: 'Ada',
      status: 'ACTIVE',
    });

    await passenger.suspendAdminPassenger(db, 'ops-1', 'pax-1', 'Pilot suspend gate');
    await expect(
      passenger.createLocalRequest(db, 'pax-1', {
        departureId: 'dep_suspend_local',
        seatCount: 1,
        passengerName: 'Ada',
      })
    ).rejects.toMatchObject({ code: 'PASSENGER_SUSPENDED', status: 403 });

    await passenger.reinstateAdminPassenger(db, 'ops-1', 'pax-1', 'Cleared for pilot');
    const booked = await passenger.createLocalRequest(db, 'pax-1', {
      departureId: 'dep_suspend_local',
      seatCount: 1,
      passengerName: 'Ada',
    });
    expect(booked.status).toBe('REQUESTED');
    expect(booked.bookingId).toBeTruthy();
  });
});

describe('complaints authz shapes', () => {
  it('reporter creates and lists mine; admin assign/status/note/resolve/reopen', async () => {
    const db = createMemoryDb();
    const created = await passenger.createComplaint(db, 'pax-2', {
      subject: 'Late pickup',
      category: 'LOCAL',
      description: 'Driver was 40 minutes late without notice.',
      reporterRole: 'PASSENGER',
    });
    expect(created.status).toBe('OPEN');
    expect(created.complaintId).toBeTruthy();

    const mine = await passenger.myComplaints(db, 'pax-2');
    expect(mine.complaints).toHaveLength(1);
    expect((await passenger.myComplaints(db, 'stranger')).complaints).toHaveLength(0);

    const assigned = await passenger.assignComplaint(db, 'ops-1', created.complaintId, 'agent-1');
    expect(assigned.status).toBe('ASSIGNED');
    expect(assigned.assigneeUid).toBe('agent-1');

    await passenger.addComplaintNote(db, 'ops-1', created.complaintId, 'Called passenger');
    const investigating = await passenger.setComplaintStatus(db, 'ops-1', created.complaintId, 'INVESTIGATING');
    expect(investigating.status).toBe('INVESTIGATING');

    const resolved = await passenger.resolveComplaint(db, 'ops-1', created.complaintId, 'Apology issued');
    expect(resolved.status).toBe('RESOLVED');
    const reopened = await passenger.reopenComplaint(db, 'ops-1', created.complaintId, 'New evidence');
    expect(reopened.status).toBe('INVESTIGATING');

    const listed = await passenger.listAdminComplaints(db, { status: 'INVESTIGATING', q: 'late' });
    expect(listed.complaints.length).toBeGreaterThanOrEqual(1);

    await expect(
      passenger.createComplaint(db, 'pax-2', {
        subject: 'x',
        category: 'NOT_A_REAL_CATEGORY',
        description: 'y',
      })
    ).rejects.toMatchObject({ code: 'BAD_CATEGORY' });
  });
});

describe('school holiday calendar + manifest exclusion', () => {
  it('excludes holiday dates from manifest and rejects attendance with HOLIDAY', async () => {
    const db = createMemoryDb();
    await db.set(COL.operators, 'driver-1', {
      uid: 'driver-1',
      accountStatus: 'ACTIVE',
      servicesApproved: ['SCHOOL'],
    });
    const learner = await passenger.saveLearner(db, 'parent-1', {
      firstName: 'Neo',
      schoolName: 'Boitekong Primary',
      grade: '3',
      pickupArea: 'Unit 1',
      dropoffArea: 'Boitekong Primary',
      ...guardianConsentBody,
    });
    const request = await passenger.createSchoolRequest(db, 'parent-1', {
      learnerId: learner.learnerId,
      plan: 'MONTHLY',
      days: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
    });
    const proposed = await passenger.acceptSchoolRequest(db, 'driver-1', request.requestId, 50000);
    const confirmed = await passenger.confirmSchoolContract(db, 'parent-1', proposed.contractId);

    const holiday = '2099-06-16';
    await passenger.adminCreateSchoolCalendar(db, 'ops-1', {
      schoolName: 'Boitekong Primary',
      dates: [holiday],
      source: 'ADMIN',
    });

    const manifest = await passenger.schoolDailyManifest(db, 'driver-1', holiday);
    expect(manifest.learners.some((l: any) => l.contractId === proposed.contractId)).toBe(false);
    expect(manifest.holidayExcluded.some((l: any) => l.contractId === proposed.contractId)).toBe(true);

    await expect(
      passenger.recordSchoolAttendance(db, 'driver-1', proposed.contractId, {
        event: 'PICKUP',
        code: '000000',
        date: holiday,
      })
    ).rejects.toMatchObject({ code: 'HOLIDAY' });
    expect(confirmed.pinMode).toBe('DAILY_ROTATING');

    const calendars = await passenger.relevantSchoolCalendars(db, 'parent-1');
    expect(calendars.calendars.length).toBeGreaterThanOrEqual(1);
  });
});

describe('taxi notify pushDelivery honesty + providers', () => {
  it('records EMULATOR_SKIP pushDelivery in Jest and documents SMS BLOCKED without Twilio', async () => {
    const db = createMemoryDb();
    const result = await taxiNotify(db, 'u1', 'TEST', 'Hello', 'Body');
    expect(result.pushDelivery).toBe('EMULATOR_SKIP');
    const stored = await db.get(COL.notifications, result.notificationId);
    expect(stored).toBeTruthy();
    expect(stored!.pushDelivery).toBe('EMULATOR_SKIP');
    expect(stored!.status).toBe('IN_APP_RECORDED');

    const providers = taxiNotificationProviders();
    expect(providers.sms).toBe('UNAVAILABLE');
    expect(providers.note).toMatch(/BLOCKED|TWILIO/i);
  });
});
