/** The compliance sweep must reach EVERY driver with a registered vehicle, not just the first page. */
import { db } from '../src/config/firebase';
import { runVehicleComplianceTick } from '../src/services/vehicleComplianceService';

jest.setTimeout(600_000);

describe('vehicle compliance sweep covers every driver', () => {
  it('visits more than 500 drivers in one tick', async () => {
    const run = `vc${Date.now().toString(36)}`;
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 520; i++) {
      writes.push(db.collection('users').doc(`${run}-d${i}`).set({ role: 'DRIVER', fullName: `Sweep ${i}`, vehicleInfo: { registrationNumber: `SW${run}${i}`.toUpperCase() } }));
    }
    await Promise.all(writes);
    const summary = await runVehicleComplianceTick(Date.now());
    expect(summary.drivers).toBeGreaterThanOrEqual(520);
    expect(summary.errors).toBe(0);
  });
});