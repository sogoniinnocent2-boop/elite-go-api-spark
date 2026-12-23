/**
 * Mission 9: POST /taxi/bookings/:bookingId/share must be registered exactly once.
 * A second handler (taxi.shareJourney) was dead code under Express route order.
 * Android uses journey.createShare fields `link` + `note`.
 */
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import app from '../src/app';

describe('Taxi booking share route registration', () => {
  it('registers POST /bookings/:bookingId/share exactly once in taxiRoutes.ts', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/routes/taxiRoutes.ts'), 'utf8');
    const matches = src.match(/router\.post\(\s*['"`]\/bookings\/:bookingId\/share['"`]/g) || [];
    expect(matches.length).toBe(1);
    expect(src).toContain('journey.createShare');
    // Dead second mount must stay gone.
    expect(src.includes('taxi.shareJourney(db, req.uid!')).toBe(false);
  });

  it('route is mounted (unauthenticated → 401)', async () => {
    const res = await request(app).post('/api/v1/taxi/bookings/x/share').send({ contactName: 'Trusted' });
    expect(res.status).toBe(401);
  });
});
