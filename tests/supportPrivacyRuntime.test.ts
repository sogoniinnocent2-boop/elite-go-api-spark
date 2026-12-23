/**
 * Support privacy runtime checks. Emulator + synthetic identities only.
 * Prepared for the first runtime acceptance batch. Not executed while the RAM gate is closed.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { requireFirestoreEmulator } from './helpers/requireEmulator';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const runId = Date.now();
const passenger = `support-pax-${runId}`;
const otherPassenger = `support-other-${runId}`;
const driver = `support-drv-${runId}`;
const otherDriver = `support-drv-other-${runId}`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });

function assertPublicCase(body: Record<string, unknown>) {
  expect(body.auditHistory).toBeUndefined();
  expect(body.reporterUid).toBeUndefined();
  expect(body.passengerUid).toBeUndefined();
  expect(body.driverUid).toBeUndefined();
  expect(body.staffingNote).toBeUndefined();
  expect(JSON.stringify(body)).not.toMatch(/staff-/);
}

describe('Support privacy runtime', () => {
  beforeAll(async () => {
    await requireFirestoreEmulator('supportPrivacyRuntime.test.ts');
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Support Passenger',
    });
    await db.collection('users').doc(otherPassenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Other Support Passenger',
    });
    await seedCompliantEliteDriver(driver, { fullName: 'Support Driver' });
    await seedCompliantEliteDriver(otherDriver, { fullName: 'Other Support Driver' });
  });

  test('passenger create/list/follow-up omit staff and owner identifiers', async () => {
    const created = await request(app)
      .post('/api/v1/passenger/support/cases')
      .set(auth(passenger))
      .send({
        subject: 'Lost synthetic bag',
        category: 'LOST_ITEM',
        message: 'Left a test bag in the vehicle',
        idempotencyKey: `support-${runId}`,
      });
    expect(created.status).toBe(201);
    assertPublicCase(created.body);

    await db.collection('support_cases').doc(String(created.body.caseId)).set(
      {
        auditHistory: [{ byUid: 'staff-9', action: 'CREATED' }],
        staffingNote: 'internal',
      },
      { merge: true }
    );

    const list = await request(app).get('/api/v1/passenger/support/cases').set(auth(passenger));
    expect(list.status).toBe(200);
    const row = (list.body.cases as Record<string, unknown>[]).find((c) => c.caseId === created.body.caseId);
    expect(row).toBeTruthy();
    assertPublicCase(row!);

    const otherList = await request(app).get('/api/v1/passenger/support/cases').set(auth(otherPassenger));
    expect(otherList.status).toBe(200);
    expect((otherList.body.cases as { caseId: string }[]).some((c) => c.caseId === created.body.caseId)).toBe(false);

    const follow = await request(app)
      .post(`/api/v1/passenger/support/cases/${created.body.caseId}/follow-up`)
      .set(auth(passenger))
      .send({ message: 'Still looking for the test bag', idempotencyKey: `fu-${runId}` });
    expect(follow.status).toBe(200);
    assertPublicCase(follow.body);

    const stolen = await request(app)
      .post(`/api/v1/passenger/support/cases/${created.body.caseId}/follow-up`)
      .set(auth(otherPassenger))
      .send({ message: 'Should not be allowed here' });
    expect([403, 404]).toContain(stolen.status);
  });

  test('driver create/list/detail/reply/reopen omit staff identifiers', async () => {
    const created = await request(app)
      .post('/api/v1/driver/support-cases')
      .set(auth(driver))
      .send({
        subject: 'Driver synthetic case',
        description: 'Need help with a completed synthetic trip',
        category: 'OTHER',
      });
    expect(created.status).toBe(201);
    expect(created.body.case).toBeTruthy();
    assertPublicCase(created.body.case);

    const caseId = String(created.body.case.caseId);
    const list = await request(app).get('/api/v1/driver/support-cases').set(auth(driver));
    expect(list.status).toBe(200);
    const listed = (list.body.cases as Record<string, unknown>[]).find((c) => c.caseId === caseId);
    expect(listed).toBeTruthy();
    assertPublicCase(listed!);

    const detail = await request(app).get(`/api/v1/driver/support-centre/cases/${caseId}`).set(auth(driver));
    expect(detail.status).toBe(200);
    assertPublicCase(detail.body.case);

    const stolen = await request(app).get(`/api/v1/driver/support-centre/cases/${caseId}`).set(auth(otherDriver));
    expect([403, 404]).toContain(stolen.status);

    const reply = await request(app)
      .post(`/api/v1/driver/support-centre/cases/${caseId}/reply`)
      .set(auth(driver))
      .send({ body: 'Adding a synthetic driver reply' });
    expect(reply.status).toBe(200);
    assertPublicCase(reply.body.case);
    expect(JSON.stringify(reply.body)).not.toContain(driver);
    expect(JSON.stringify(reply.body.case.thread || [])).not.toContain(driver);

    await db.collection('support_cases').doc(caseId).set({ status: 'RESOLVED' }, { merge: true });
    const reopen = await request(app)
      .post(`/api/v1/driver/support-centre/cases/${caseId}/reopen`)
      .set(auth(driver))
      .send({ note: 'Reopening synthetic case' });
    expect(reopen.status).toBe(200);
    assertPublicCase(reopen.body.case);
    expect(JSON.stringify(reopen.body)).not.toContain(driver);
  });
});
