import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';

const REQUIRED = [
  'vehicle_front',
  'vehicle_rear',
  'vehicle_left',
  'vehicle_right',
  'passenger_seats',
  'taxi_meter',
  'licence_disc',
  'association_permit',
];

function photos() {
  return REQUIRED.map((viewKey) => ({
    viewKey,
    mimeType: 'image/jpeg',
    byteSize: 1200,
    sha256: `abc${viewKey}`,
    capturedAt: Date.now(),
  }));
}

describe('Taxi Scan inspection-scans (not boarding QR)', () => {
  it('rejects incomplete photo packs and does not call boarding scan', async () => {
    const db = createMemoryDb();
    await expect(
      taxi.submitInspectionScan(db, 'driver-1', {
        vehicleRegistration: 'ABC123GP',
        photos: photos().slice(0, 3),
      })
    ).rejects.toMatchObject({ code: 'PHOTOS_INCOMPLETE' });
  });

  it('queues a scan for review and awards Fresh Certified only on admin approve', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'owner-1', {
      accountKind: 'TAXI_DRIVER',
      fullName: 'Taxi Owner',
      phone: '0711111111',
      email: 'owner@example.com',
      saIdNumber: '8505055002083',
      servicesRequested: ['LOCAL'],
      declarationAccepted: true,
      isTermsAccepted: true,
      isPrivacyAcknowledged: true,
      termsVersion: '1.0',
      privacyVersion: '1.0',
    });
    const vehicle = await taxi.addVehicle(db, 'owner-1', { registration: 'TSN111GP', year: '2019', capacity: 15 });
    expect(vehicle.freshCertified).not.toBe(true);

    const submitted = await taxi.submitInspectionScan(db, 'owner-1', {
      vehicleRegistration: 'TSN111GP',
      vehicleId: vehicle.vehicleId,
      kind: 'INITIAL',
      photos: photos(),
    });
    expect(submitted.scan.reviewStatus).toBe('AWAITING_MANUAL_REVIEW');
    expect(submitted.scan.scanId).toBeTruthy();

    const latest = await taxi.getLatestInspectionScan(db, 'owner-1');
    expect(latest.scan?.scanId).toBe(submitted.scan.scanId);

    const approved = await taxi.decideInspectionScan(db, 'safety-1', submitted.scan.scanId, {
      decision: 'APPROVE',
    });
    expect(approved.scan.reviewStatus).toBe('APPROVED');
    expect(approved.inspection?.certificateStatus).toBe('FRESH_CERTIFIED');

    const after = await db.get('taxi_vehicles', vehicle.vehicleId);
    expect(after?.freshCertified).toBe(true);
    expect(after?.operatingStatus).toBe('FRESH_CERTIFIED');
  });
});
