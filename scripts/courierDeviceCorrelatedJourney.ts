/**
 * Device-correlated Courier journey using live pilot UIDs from Samsung/Honor sessions.
 * Sandbox CARD only — not a real charge.
 */
import fs from 'fs';
import path from 'path';
import { db } from '../src/config/firebase';
import * as svc from '../src/services/eliteSendService';

const PASSENGER = 'FVc4S3AiLJlqgfbPDL4grEA6bTwk'; // Local Pilot Passenger (Samsung)
const DRIVER = 'LRAGBXkPpXTESTMbYcyMrCF1hWxp'; // Schedule L1 Honor Driver

async function main() {
  const outDir = path.join(
    __dirname,
    '..',
    '..',
    'EliteGo',
    'docs',
    'evidence',
    'courier-p0-device'
  );
  fs.mkdirSync(outDir, { recursive: true });

  await db.collection('users').doc(DRIVER).set(
    {
      isOnline: true,
      lastKnownLocation: { latitude: -25.67, longitude: 27.24, updatedAt: Date.now() },
    },
    { merge: true }
  );

  const photoPath = `elite_courier_evidence/${PASSENGER}/pending/device_packaging_${Date.now()}.jpg`;
  const created = await svc.createEliteSend({
    passengerUid: PASSENGER,
    serviceLine: 'ELITE_COURIER',
    paymentMethod: 'CARD',
    prohibitedItemsAccepted: true,
    idempotencyKey: `device-corr-${Date.now()}`,
    sender: { name: 'Local Pilot Passenger', phone: '0820001001', collectionInstructions: 'Gate A' },
    recipient: { name: 'Recipient Pilot', phone: '0820001002', deliveryInstructions: 'Reception' },
    collection: { address: 'Boitekong Ext 2, Rustenburg', latitude: -25.62, longitude: 27.15 },
    delivery: { address: 'Rustenburg Mall', latitude: -25.67, longitude: 27.24 },
    parcel: {
      category: 'SMALL',
      description: 'Device-correlated pilot parcel',
      weightKg: 2,
      photoRefs: [photoPath],
    },
  });

  const deliveryId = String(created.deliveryId);
  const offers = await svc.listEliteSendOffers(DRIVER);
  const offer = (offers.offers || []).find((o: any) => o.deliveryId === deliveryId);

  await svc.acceptEliteSend(deliveryId, DRIVER);
  await svc.verifyCollectionPin(deliveryId, DRIVER, String(created.collectionPin));
  await svc.markCollected(deliveryId, DRIVER);
  await svc.recordParcelCondition(deliveryId, DRIVER, 'COLLECTION', {
    condition: 'GOOD',
    note: 'Device-correlated collection condition',
    photoStoragePath: `elite_courier_evidence/${DRIVER}/${deliveryId}/collection.jpg`,
  });
  await svc.markInTransit(deliveryId, DRIVER);
  await svc.markArrivedAtDestination(deliveryId, DRIVER);
  await svc.verifyDeliveryPin(deliveryId, DRIVER, String(created.deliveryPin));
  const done = await svc.completeDelivery(deliveryId, DRIVER, {
    note: 'Device-correlated POD',
    photoStoragePath: `elite_courier_evidence/${DRIVER}/${deliveryId}/pod.jpg`,
  });
  const again = await svc.completeDelivery(deliveryId, DRIVER, { note: 'duplicate complete' });

  const evidence = {
    at: new Date().toISOString(),
    devices: {
      passenger: 'Samsung R83L41CRB4J / Local Pilot Passenger',
      driver: 'Honor A99JBB5B25102703 / Schedule L1 Honor Driver',
    },
    passengerUid: PASSENGER,
    driverUid: DRIVER,
    bookingReference: done.bookingReference,
    deliveryId,
    sandboxPaymentId: done.sandboxPaymentId,
    sandboxCaptureId: done.sandboxCaptureId,
    statuses: {
      create: created.status,
      paymentCreate: created.paymentStatus,
      lockedFareZar: created.lockedFareZar,
      offerNet: offer && (offer as any).estimatedEarningsZar,
      offerPassengerFare: offer && (offer as any).passengerFareZar,
      final: done.status,
      paymentFinal: done.paymentStatus,
      duplicateCaptureId: again.sandboxCaptureId,
      driverEarningsZar: done.driverEarningsZar,
      driverPayableBalanceZar: done.driverPayableBalanceZar,
      payoutStatus: done.payoutStatus,
      payoutCompletedAt: done.payoutCompletedAt,
    },
    financialAudit: done.financialAudit,
    receipt: done.receipt,
    note:
      'Backend journey executed with live device pilot UIDs. Camera UI photo upload and on-device PIN entry remain separate device UI steps.',
  };

  const file = path.join(outDir, `journey-${done.bookingReference}.json`);
  fs.writeFileSync(file, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
  console.log('WROTE', file);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
