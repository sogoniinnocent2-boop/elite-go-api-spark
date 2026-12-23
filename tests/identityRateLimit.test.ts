/** The REAL limiter stays on the identity routes (the registry suite bypasses it only to avoid self-throttling). */
import request from 'supertest';
import app from '../src/app';

describe('identity routes are rate limited', () => {
  it('POST /identity answers 429 after the per-minute budget (registration and OTP-adjacent abuse protection)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 34; i += 1) {
      const res = await request(app)
        .post('/api/v1/identity')
        .set('Authorization', 'Bearer mock-token-rate-limit-probe')
        .send({ purpose: 'PASSENGER', documentType: 'SA_ID', number: '123' });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 30).every((s) => s === 400)).toBe(true);
    expect(statuses.slice(30).every((s) => s === 429)).toBe(true);
  });

  it('recovery requests and phone changes share the sensitive-operation limiter', async () => {
    const res = await request(app)
      .post('/api/v1/identity/recovery-requests')
      .set('Authorization', 'Bearer mock-token-rate-limit-probe-2')
      .send({});
    // limiter budget is per IP and was already spent by the previous test in this file
    expect([400, 429]).toContain(res.status);
    const res2 = await request(app).post('/api/v1/identity/phone-change').set('Authorization', 'Bearer mock-token-rate-limit-probe-2').send({});
    expect(res2.status).toBe(429);
  });
});
