/**
 * Mission 8 §9: a Fleet Owner is a business account, distinct from individual (Taxi Driver) registrations.
 * - A fleet registration never consumes or creates an individual Taxi Driver identity claim.
 * - An individual with the same ID can still register as a Taxi Driver (and is still protected from duplicates).
 * - Declaring "FLEET_OWNER" cannot be used to dodge the one-registration-per-person rule for individuals:
 *   the individual's claim still blocks a second individual registration afterwards.
 * Emulator only; synthetic ID numbers.
 */
import request from 'supertest';

jest.mock('../src/middleware/rateLimiter', () => {
  const actual = jest.requireActual('../src/middleware/rateLimiter');
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? pass : v]));
});

import app from '../src/app';
import { db } from '../src/config/firebase';
import { ID_CLAIMS } from '../src/services/identityRegistry';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

const RUN = `idf${Date.now().toString(36)}`;
let counter = 0;
function luhnOk(d: string) {
  let s = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    s += n;
  }
  return s % 10 === 0;
}
function saId() {
  counter += 1;
  const year = 60 + (Math.floor(Math.random() * 30) % 35);
  const seq = String(Math.floor(Math.random() * 9000) + 1000 + (counter % 7));
  const base = `${year}0${1 + (counter % 9)}1${(counter % 8) + 1}${seq.slice(0, 4)}08`.slice(0, 12);
  for (let c = 0; c < 10; c++) if (luhnOk(base + c)) return base + c;
  throw new Error('no id');
}
const uidOf = (n: string) => `${RUN}-${n}`;
const post = (uid: string, path: string, body: object) =>
  request(app).post(path).set('Authorization', `Bearer mock-token-${uid}`).send(body);
const claimsOf = async (uid: string) => (await db.collection(ID_CLAIMS).where('ownerUid', '==', uid).get()).docs.map((d) => d.data());

const driverBody = (n: string, id: string) => ({
  fullName: 'Synthetic Taxi Driver',
  phone: '0712345678',
  email: `${n}@example.com`,
  servicesRequested: 'LOCAL',
  accountKind: 'INDEPENDENT_DRIVER',
  saIdNumber: id,
  dateOfBirth: '1980-01-01',
  licenceNumber: 'LIC123',
  declarationAccepted: true,
  isTermsAccepted: true,
  isPrivacyAcknowledged: true,
  termsVersion: '1.0',
  privacyVersion: '1.0',
});
const fleetBody = (n: string, id: string) => ({
  accountKind: 'FLEET_OWNER',
  fullName: 'Synthetic Fleet Owner',
  businessName: `Synthetic Fleet ${n}`,
  companyRegistration: `K2026/${n}`,
  phone: '0711111111',
  email: `${n}@example.com`,
  saIdNumber: id,
  servicesRequested: ['LOCAL'],
  declarationAccepted: true,
  isTermsAccepted: true,
  isPrivacyAcknowledged: true,
  termsVersion: '1.0',
  privacyVersion: '1.0',
});

maybe('Fleet is distinct from individual identity registration', () => {
  it('a fleet registration with an ID creates no individual claim, and the same person can still register as a Taxi Driver', async () => {
    const id = saId();
    const fleet = await post(uidOf('fleet-1'), '/api/v1/taxi/operators', fleetBody('f1', id));
    expect([200, 201]).toContain(fleet.status);
    expect(await claimsOf(uidOf('fleet-1'))).toHaveLength(0);

    const driver = await post(uidOf('drv-1'), '/api/v1/taxi/operators', driverBody('d1', id));
    expect(driver.status).toBe(201);
    const claims = await claimsOf(uidOf('drv-1'));
    expect(claims).toHaveLength(1);
    expect(claims[0].category).toBe('TAXI_DRIVER');
  });

  it('the individual claim still blocks a second individual registration, even after a fleet registration by the same person', async () => {
    const id = saId();
    expect((await post(uidOf('drv-2'), '/api/v1/taxi/operators', driverBody('d2', id))).status).toBe(201);
    const fleet = await post(uidOf('fleet-2'), '/api/v1/taxi/operators', fleetBody('f2', id));
    expect([200, 201]).toContain(fleet.status);
    const again = await post(uidOf('drv-3'), '/api/v1/taxi/operators', driverBody('d3', id));
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('IDENTITY_ALREADY_REGISTERED');
    expect(await claimsOf(uidOf('drv-3'))).toHaveLength(0);
  });

  it('fleet-first then individual: independent, and a second individual with that ID is refused', async () => {
    const id = saId();
    expect([200, 201]).toContain((await post(uidOf('fleet-3'), '/api/v1/taxi/operators', fleetBody('f3', id))).status);
    expect((await post(uidOf('drv-4'), '/api/v1/taxi/operators', driverBody('d4', id))).status).toBe(201);
    expect((await post(uidOf('drv-5'), '/api/v1/taxi/operators', driverBody('d5', id))).status).toBe(409);
  });

  it('a fleet owner row is stored as FLEET_OWNER and the response carries no raw ID value', async () => {
    const id = saId();
    const r = await post(uidOf('fleet-4'), '/api/v1/taxi/operators', fleetBody('f4', id));
    expect([200, 201]).toContain(r.status);
    expect(JSON.stringify(r.body)).not.toContain(id);
    expect(r.body.accountKind).toBe('FLEET_OWNER');
  });
});
