/**
 * PUBLIC vehicle preview (no account yet): stateless, grants nothing, applies the same matrix as the
 * authenticated evaluator, and is IP rate limited. Real routes against the emulator.
 */
import request from 'supertest';

process.env.ELITE_ENV = process.env.ELITE_ENV || 'EMULATOR_PILOT';

import app from '../src/app';
import { db } from '../src/config/firebase';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

maybe('public vehicle preview (HTTP, emulator)', () => {
  const preview = (body: Record<string, unknown>) => request(app).post('/api/v1/vehicle-eligibility/preview').send(body);
  const base = { make: 'Toyota', model: 'Corolla', year: '2020', passengerCapacity: 5, bodyType: 'SEDAN' };

  it('needs no authentication and publishes the policy floors', async () => {
    const res = await request(app).get('/api/v1/vehicle-eligibility/public-policy');
    expect(res.status).toBe(200);
    expect(res.body.minYear).toEqual({ DRIVER: 2006, TAXI: 2010 });
    expect(res.body.categories.MINIBUS).toMatchObject({ DRIVER: false, TAXI: true });
  });

  it('applies the Driver matrix without an account: 7-seater ok, 2005 and minibus rejected with reasons', async () => {
    const seven = await preview({ audience: 'DRIVER', ...base, make: 'Acme', model: 'Unlisted Wagon', passengerCapacity: 7 });
    expect(seven.status).toBe(200);
    expect(seven.body).toMatchObject({ outcome: 'ELIGIBLE', vehicleClass: 'SEVEN_SEATER' });

    const old = await preview({ audience: 'DRIVER', ...base, year: '2005' });
    expect(old.body.outcome).toBe('REJECTED');
    expect(JSON.stringify(old.body)).toContain('2006');

    const quantum = await preview({ audience: 'DRIVER', ...base, make: 'Toyota', model: 'Quantum', passengerCapacity: 15, bodyType: 'MINIBUS' });
    expect(quantum.body.outcome).toBe('REJECTED');
    expect(String(quantum.body.message || '').length).toBeGreaterThan(10);
  });

  it('applies the Taxi matrix: Quantum ok, small car rejected, 2009 rejected', async () => {
    const quantum = await preview({ audience: 'TAXI', ...base, make: 'Toyota', model: 'Quantum', passengerCapacity: 15, bodyType: 'MINIBUS' });
    expect(quantum.body.outcome).toBe('ELIGIBLE');
    expect((await preview({ audience: 'TAXI', ...base })).body.outcome).toBe('REJECTED');
    const old = await preview({ audience: 'TAXI', ...base, make: 'Toyota', model: 'Quantum', year: '2009', passengerCapacity: 15, bodyType: 'MINIBUS' });
    expect(old.body.outcome).toBe('REJECTED');
  });

  it('rejects malformed input instead of guessing', async () => {
    const res = await preview({ audience: 'DRIVER', make: '', model: '', year: 'abcd', passengerCapacity: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBeTruthy();
    const badAudience = await preview({ audience: 'ADMIN', ...base });
    expect(badAudience.status).toBe(400);
    expect(badAudience.body.code).toBe('AUDIENCE_INVALID');
  });

  it('is stateless: nothing is written and a smuggled approval flag changes nothing', async () => {
    const countOf = async () => (await db.collection('vehicle_eligibility_reviews').get()).size
      + (await db.collection('vehicle_eligibility_events').get()).size;
    const before = await countOf();
    const res = await preview({
      audience: 'DRIVER', ...base, year: '2001',
      adminConfirmed: true, outcome: 'ELIGIBLE', vehicleEligibility: { outcome: 'ELIGIBLE' },
    });
    expect(res.body.outcome).toBe('REJECTED');
    expect(await countOf()).toBe(before);
  });

  it('is IP rate limited (429 with a clear code) so it cannot be used to enumerate the catalogue', async () => {
    let limited: request.Response | null = null;
    for (let i = 0; i < 60 && !limited; i += 1) {
      const res = await preview({ audience: 'DRIVER', ...base });
      if (res.status === 429) limited = res;
    }
    expect(limited).not.toBeNull();
    expect(limited!.body.code).toBe('VEHICLE_PREVIEW_RATE_LIMITED');
  });
});
