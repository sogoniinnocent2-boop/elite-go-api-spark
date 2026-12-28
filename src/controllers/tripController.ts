import { Request, Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { db } from '../config/firebase';
import { FieldValue } from '../db/firestoreCompat';
import crypto from 'crypto';
import {
  acceptTripRequest,
  declineTripOffer,
  cancelTripTrusted,
  completeTripTrusted,
  changeTripPickup,
  requestTripEdit,
  resolveTripEditRequest,
  proposeTripFare,
  increaseTripFare,
  confirmCashTip,
  confirmCashCollection,
  consentShareSolo,
  markPassengerReady,
  createTripRequest,
  expireTripIfNeeded,
  getTripForRequester,
  getTripReceipt,
  mapApiError,
  markDriverArrived,
  confirmDriverArrivalByPassenger,
  promoteBackupDriver,
  setBackupDriverEligible,
  submitTripTip,
  verifyPickupPinTrusted,
  waitingSnapshotFromTrip
} from '../services/tripLifecycle';
import {
  adminScheduleOverview,
  driverScheduleCentre,
  passengerScheduleCentre,
} from '../services/scheduleCentreService';
import { listJourneyGuardAlerts, runJourneyGuardScan } from '../services/journeyGuardService';
import { issuePickupQr, verifyPickupQrTrusted } from '../services/pickupQr';

function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function escapeHtml(str: string): string {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export async function generateTripShareToken(req: AuthenticatedRequest, res: Response): Promise<void> {
  const passengerUid = req.uid!;
  const { tripId, contactId, rawToken, idempotencyKey } = req.body;

  const trimmedIdempotencyKey = idempotencyKey.trim();
  const tokenHash = hashToken(rawToken.trim());

  try {
    const result = await db.runTransaction(async (transaction) => {
      const existingShareQuery = await db.collection('trip_shares')
        .where('passengerUid', '==', passengerUid)
        .where('idempotencyKey', '==', trimmedIdempotencyKey)
        .limit(1)
        .get();

      if (!existingShareQuery.empty) {
        const existingDoc = existingShareQuery.docs[0];
        const d = existingDoc.data();
        if (d.tripId !== tripId || d.tokenHash !== tokenHash) {
          throw new Error('INVALID_ARGUMENT: Idempotency key conflict: payload parameters differ from original request.');
        }
        return {
          shareId: d.shareId,
          expiresAt: d.expiresAt,
          isExisting: true
        };
      }

      const tripRef = db.collection('trips').doc(tripId);
      const tripSnap = await transaction.get(tripRef);
      if (!tripSnap.exists) {
        throw new Error('NOT_FOUND: Trip not found.');
      }
      const tripData = tripSnap.data()!;
      if (tripData.passengerUid !== passengerUid) {
        throw new Error('PERMISSION_DENIED: Trip ownership mismatch.');
      }

      const shareableStatuses = ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'];
      if (!shareableStatuses.includes(tripData.status)) {
        throw new Error('FAILED_PRECONDITION: Trip is not active or eligible for sharing.');
      }

      const contactRef = db.collection('users').doc(passengerUid).collection('emergencyContacts').doc(contactId);
      const contactSnap = await transaction.get(contactRef);
      if (!contactSnap.exists) {
        throw new Error('NOT_FOUND: Emergency contact not found.');
      }
      const contactData = contactSnap.data()!;
      const contactName = contactData.name || 'Emergency Contact';

      const shareRef = db.collection('trip_shares').doc();
      const now = Date.now();
      const expiresAt = now + (4 * 3600 * 1000); // 4 hours

      const shareRecord = {
        shareId: shareRef.id,
        tripId,
        passengerUid,
        contactName,
        tokenHash,
        idempotencyKey: trimmedIdempotencyKey,
        expiresAt,
        revoked: false,
        createdAt: FieldValue.serverTimestamp()
      };

      transaction.set(shareRef, shareRecord);
      return {
        shareId: shareRef.id,
        expiresAt,
        isExisting: false
      };
    });

    res.status(200).json(result);
  } catch (error: any) {
    const msg = error.message || '';
    if (msg.startsWith('NOT_FOUND')) {
      res.status(404).json({ error: msg.replace('NOT_FOUND: ', '') });
    } else if (msg.startsWith('PERMISSION_DENIED')) {
      res.status(403).json({ error: msg.replace('PERMISSION_DENIED: ', '') });
    } else if (msg.startsWith('FAILED_PRECONDITION') || msg.startsWith('INVALID_ARGUMENT')) {
      res.status(400).json({ error: msg.replace(/^[A-Z_]+: /, '') });
    } else {
      res.status(500).json({ error: msg || 'Failed to generate trip share token.' });
    }
  }
}

export async function revokeTripShareToken(req: AuthenticatedRequest, res: Response): Promise<void> {
  const passengerUid = req.uid!;
  const { shareId } = req.params;

  const trimmedShareId = shareId ? shareId.trim() : '';
  if (!trimmedShareId) {
    res.status(400).json({ error: 'Valid shareId is required.' });
    return;
  }

  const shareRef = db.collection('trip_shares').doc(trimmedShareId);
  const shareSnap = await shareRef.get();
  if (!shareSnap.exists) {
    res.status(404).json({ error: 'Share session not found.' });
    return;
  }

  const shareData = shareSnap.data()!;
  if (shareData.passengerUid !== passengerUid) {
    res.status(403).json({ error: 'Unauthorized access to share session.' });
    return;
  }

  await shareRef.update({ revoked: true });
  res.status(200).json({ success: true });
}

export async function getPassengerTripShares(req: AuthenticatedRequest, res: Response): Promise<void> {
  const passengerUid = req.uid!;
  const { tripId } = req.query;

  let query: FirebaseFirestore.Query = db.collection('trip_shares').where('passengerUid', '==', passengerUid);
  if (tripId && typeof tripId === 'string') {
    query = query.where('tripId', '==', tripId);
  }

  const snapshot = await query.get();
  const now = Date.now();

  const shares = snapshot.docs.map(doc => {
    const d = doc.data();
    return {
      shareId: d.shareId,
      tripId: d.tripId,
      contactName: d.contactName,
      expiresAt: d.expiresAt,
      revoked: d.revoked || false,
      isExpired: d.expiresAt < now
    };
  });

  res.status(200).json({ shares });
}

export async function resolveTripShare(req: Request, res: Response): Promise<void> {
  try {
    const rawToken = (req.params.token as string) || (req.query.token as string) || (req.body && req.body.token);
    if (!rawToken || typeof rawToken !== 'string') {
      res.status(400).json({ error: 'Missing or invalid sharing token.' });
      return;
    }

    const tokenHash = hashToken(rawToken.trim());
    const sharesQuery = await db.collection('trip_shares')
      .where('tokenHash', '==', tokenHash)
      .limit(1)
      .get();

    if (sharesQuery.empty) {
      res.status(404).json({ error: 'Invalid or expired sharing link.' });
      return;
    }

    const shareDoc = sharesQuery.docs[0];
    const shareData = shareDoc.data();

    if (shareData.revoked) {
      res.status(403).json({ error: 'This sharing link has been revoked by the passenger.' });
      return;
    }

    if (shareData.expiresAt < Date.now()) {
      res.status(403).json({ error: 'This sharing link has expired.' });
      return;
    }

    const tripRef = db.collection('trips').doc(shareData.tripId);
    const tripSnap = await tripRef.get();
    if (!tripSnap.exists) {
      res.status(404).json({ error: 'Trip not found or unavailable.' });
      return;
    }

    const tripData = tripSnap.data()!;
    if (['COMPLETED', 'CANCELLED'].includes(tripData.status)) {
      res.status(403).json({ error: 'This trip has ended or been cancelled.' });
      return;
    }

    let locationStatus = 'LOCATION_UNAVAILABLE';
    let minimizedDriverLocation = null;
    const FRESHNESS_THRESHOLD_MS = 300000;

    if (tripData.driverLocation) {
      const updatedAt = tripData.driverLocation.updatedAt || 0;
      const age = Date.now() - updatedAt;
      if (age <= FRESHNESS_THRESHOLD_MS) {
        locationStatus = 'LOCATION_FRESH';
        minimizedDriverLocation = {
          latitude: tripData.driverLocation.latitude,
          longitude: tripData.driverLocation.longitude,
          updatedAt: updatedAt
        };
      } else {
        locationStatus = 'LOCATION_STALE';
        minimizedDriverLocation = { updatedAt };
      }
    }

    let driverSummary: {
      displayName: string;
      vehicle: {
        make: string | null;
        model: string | null;
        color: string | null;
        registrationNumber: string | null;
      } | null;
    } | null = null;
    if (typeof tripData.driverUid === 'string' && tripData.driverUid.trim().length > 0) {
      const drvSnap = await db.collection('users').doc(tripData.driverUid).get();
      if (drvSnap.exists) {
        const drv = drvSnap.data()!;
        const v = (drv.vehicleInfo || drv.vehicle || {}) as Record<string, unknown>;
        const rawName = String(drv.fullName || drv.displayName || 'Elite Go Driver').trim();
        const firstName = rawName.split(/\s+/)[0] || 'Elite Go Driver';
        driverSummary = {
          displayName: escapeHtml(firstName),
          vehicle:
            v && (v.make || v.model || v.registrationNumber)
              ? {
                  make: v.make ? escapeHtml(String(v.make)) : null,
                  model: v.model ? escapeHtml(String(v.model)) : null,
                  color: v.color ? escapeHtml(String(v.color)) : null,
                  registrationNumber: v.registrationNumber
                    ? escapeHtml(String(v.registrationNumber))
                    : null,
                }
              : null,
        };
      }
    }

    const waiting = waitingSnapshotFromTrip(tripData, Date.now());
    const publicTripInfo = {
      status: escapeHtml(tripData.status),
      pickupLocation: tripData.pickupLocation ? { address: escapeHtml(tripData.pickupLocation.address) } : null,
      destination: tripData.destination ? { address: escapeHtml(tripData.destination.address) } : null,
      driver: driverSummary,
      driverLocation: minimizedDriverLocation,
      locationStatus,
      contactName: escapeHtml(shareData.contactName),
      expiresAt: shareData.expiresAt,
      arrivedAt: tripData.arrivedAt ?? null,
      lastLocationUpdatedAt: minimizedDriverLocation?.updatedAt ?? null,
      waiting: {
        phase: waiting.phase,
        remainingComplimentaryMs: waiting.remainingComplimentaryMs,
        waitingStartedAt: waiting.waitingStartedAt,
        note: waiting.note ? escapeHtml(waiting.note) : null,
      },
    };

    const acceptHeader = req.headers['accept'] || '';
    if (acceptHeader.includes('text/html')) {
      const vehicleLine = publicTripInfo.driver?.vehicle
        ? [
            publicTripInfo.driver.vehicle.color,
            publicTripInfo.driver.vehicle.make,
            publicTripInfo.driver.vehicle.model,
            publicTripInfo.driver.vehicle.registrationNumber
              ? `(${publicTripInfo.driver.vehicle.registrationNumber})`
              : null,
          ]
            .filter(Boolean)
            .join(' ')
        : 'Assigned vehicle';
      const html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Elite Go — Live Trip Progress</title>
    <style>
        body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 20px; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
        .card { background: #1e293b; border-radius: 16px; padding: 24px; width: 100%; max-width: 480px; box-shadow: 0 10px 25px rgba(0,0,0,0.3); border: 1px solid #334155; }
        h1 { font-size: 20px; color: #38bdf8; margin-top: 0; margin-bottom: 8px; }
        .badge { display: inline-block; padding: 4px 12px; border-radius: 9999px; font-size: 12px; font-weight: bold; background: #0284c7; color: #fff; margin-bottom: 16px; }
        .section { margin-bottom: 16px; padding-bottom: 16px; border-bottom: 1px solid #334155; }
        .section:last-child { border-bottom: none; margin-bottom: 0; padding-bottom: 0; }
        label { font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px; text-transform: uppercase; letter-spacing: 0.05em; }
        val { font-size: 16px; color: #f1f5f9; font-weight: 500; }
        .status-fresh { color: #4ade80; }
        .status-stale { color: #facc15; }
        .status-unavail { color: #f87171; }
    </style>
</head>
<body>
    <div class="card">
        <h1>Elite Go Secure Ride Tracking</h1>
        <div class="badge">Shared with ${publicTripInfo.contactName}</div>
        <div class="section"><label>Trip Status</label><val>${publicTripInfo.status}</val></div>
        ${publicTripInfo.driver ? `<div class="section"><label>Driver &amp; Vehicle</label><val>${publicTripInfo.driver.displayName} &middot; ${vehicleLine}</val></div>` : ''}
        <div class="section"><label>Pickup Location</label><val>${publicTripInfo.pickupLocation ? publicTripInfo.pickupLocation.address : 'Not specified'}</val></div>
        <div class="section"><label>Destination</label><val>${publicTripInfo.destination ? publicTripInfo.destination.address : 'Not specified'}</val></div>
        <div class="section"><label>Driver Location Status</label><val class="${publicTripInfo.locationStatus === 'LOCATION_FRESH' ? 'status-fresh' : publicTripInfo.locationStatus === 'LOCATION_STALE' ? 'status-stale' : 'status-unavail'}">${publicTripInfo.locationStatus}</val></div>
        <div class="section"><label>Link Expiry</label><val>${new Date(publicTripInfo.expiresAt).toLocaleString()}</val></div>
    </div>
</body>
</html>`;
      res.setHeader('Content-Type', 'text/html');
      res.status(200).send(html);
    } else {
      res.status(200).json({ success: true, trip: publicTripInfo });
    }
  } catch (e: any) {
    res.status(500).json({ error: 'Internal server error resolving trip share.' });
  }
}

export async function verifyPickupPin(req: AuthenticatedRequest, res: Response): Promise<void> {
  const driverUid = req.uid!;
  const { tripId, pin } = req.body;

  try {
    const result = await verifyPickupPinTrusted(String(tripId), driverUid, String(pin));
    const { dispatchTripEvent } = await import('../services/emailDispatch');
    dispatchTripEvent(String(tripId), 'STARTED');
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

/** Passenger: obtain a fresh short-lived pickup QR credential for their active booking. */
export async function issuePickupQrCredential(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const result = await issuePickupQr(String(req.params.tripId || ''), req.uid!);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

/** Driver: verify a scanned passenger QR. Same boarding result as the 4-digit PIN. */
export async function verifyPickupQr(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const result = await verifyPickupQrTrusted(String(req.body.tripId), req.uid!, req.body.token);
    const { dispatchTripEvent } = await import('../services/emailDispatch');
    dispatchTripEvent(String(req.body.tripId), 'STARTED');
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function createTrip(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const result = await createTripRequest({
      passengerUid: req.uid!,
      pickupLocation: req.body.pickupLocation,
      destination: req.body.destination,
      stops: req.body.stops,
      fareEstimate: req.body.fareEstimate,
      fareQuoteId: req.body.fareQuoteId,
      rideCategory: req.body.rideCategory,
      distanceKm: req.body.distanceKm,
      routeIsEstimated: req.body.routeIsEstimated,
      passengerCount: req.body.passengerCount,
      tripCategory: req.body.tripCategory,
      bookingType: req.body.bookingType,
      scheduledFor: req.body.scheduledFor,
      rideProduct: req.body.rideProduct,
      seatsRequested: req.body.seatsRequested,
      departureCity: req.body.departureCity,
      destinationCity: req.body.destinationCity,
      luggageCount: req.body.luggageCount,
      luggageNotes: req.body.luggageNotes,
      quietCabin: req.body.quietCabin,
      recurringWeekly: req.body.recurringWeekly,
      specialTravelInstructions: req.body.specialTravelInstructions,
      idempotencyKey: req.body.idempotencyKey,
      paymentMethod: req.body.paymentMethod,
      paymentProvider: req.body.paymentProvider,
      paymentMethodId: req.body.paymentMethodId,
      paymentAuthorizationReference: req.body.paymentAuthorizationReference,
      promoCode: req.body.promoCode
    });
    const { dispatchBookingCreated } = await import('../services/emailDispatch');
    dispatchBookingCreated(result as Record<string, any>, req.uid!);
    res.status(result.isExisting ? 200 : 201).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function tipTrip(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await submitTripTip(
      tripId,
      req.uid!,
      Number(req.body.tipCents),
      req.body.tipMethod
    );
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function confirmTip(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await confirmCashTip(tripId, req.uid!);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function confirmCash(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await confirmCashCollection(tripId, req.uid!);
    const { dispatchTripEvent } = await import('../services/emailDispatch');
    dispatchTripEvent(tripId, 'CASH');
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function changePickup(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await changeTripPickup(tripId, req.uid!, {
      address: req.body.address,
      latitude: req.body.latitude,
      longitude: req.body.longitude,
      pickupNotes: req.body.pickupNotes
    });
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function editTrip(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await requestTripEdit(tripId, req.uid!, {
      pickupLocation: req.body.pickupLocation,
      destination: req.body.destination,
      scheduledFor: req.body.scheduledFor,
      passengerCount: req.body.passengerCount,
      rideCategory: req.body.rideCategory,
      stops: req.body.stops,
      revisedQuoteId: req.body.revisedQuoteId,
      reason: req.body.reason,
    });
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function resolveTripEdit(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const decision = String(req.body?.decision || '').toUpperCase();
    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      res.status(400).json({ error: 'decision must be APPROVE or REJECT.' });
      return;
    }
    const result = await resolveTripEditRequest(
      tripId,
      req.uid!,
      decision as 'APPROVE' | 'REJECT',
      req.body?.note
    );
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function proposeFare(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await proposeTripFare(tripId, req.uid!, Number(req.body.proposedFareZar));
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function increaseFare(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await increaseTripFare(tripId, req.uid!, Number(req.body.increasedOfferZar), {
      idempotencyKey: req.body?.idempotencyKey,
      clientOfferVersion:
        typeof req.body?.offerVersion === 'number' ? req.body.offerVersion : undefined,
    });
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function getTrip(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    if (!tripId) {
      res.status(400).json({ error: 'Valid tripId is required.' });
      return;
    }
    const result = await getTripForRequester(tripId, req.uid!);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function tripReceipt(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await getTripReceipt(tripId, req.uid!);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function acceptTrip(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || req.body.tripId || '').trim();
    if (!tripId) {
      res.status(400).json({ error: 'Valid tripId is required.' });
      return;
    }
    const result = await acceptTripRequest(tripId, req.uid!, {
      fareCents: Number.isInteger(req.body?.expectedFareCents) ? req.body.expectedFareCents : undefined,
      offerVersion: Number.isInteger(req.body?.expectedOfferVersion) ? req.body.expectedOfferVersion : undefined,
    });
    const { dispatchTripEvent } = await import('../services/emailDispatch');
    dispatchTripEvent(tripId, 'ACCEPTED');
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function consentSolo(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await consentShareSolo(tripId, req.uid!);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function passengerReady(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await markPassengerReady(tripId, req.uid!);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function setBackup(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const backupDriverUid = String(req.body?.backupDriverUid || req.uid || '').trim();
    if (backupDriverUid !== req.uid) {
      res.status(403).json({ error: 'Drivers can only offer themselves as backup.', code: 'FORBIDDEN' });
      return;
    }
    const result = await setBackupDriverEligible(tripId, backupDriverUid);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function promoteBackup(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await promoteBackupDriver(tripId, req.uid!);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function getPassengerScheduleCentre(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.status(200).json(await passengerScheduleCentre(req.uid!));
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function getDriverScheduleCentre(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.status(200).json(await driverScheduleCentre(req.uid!));
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function getAdminScheduleCommand(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.status(200).json(await adminScheduleOverview());
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function getAdminBookingLifecycleQueues(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { adminBookingLifecycleQueues } = await import('../services/bookingLifecycleAdminService');
    const limitRaw = Number(req.query?.limit);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 200;
    res.status(200).json(await adminBookingLifecycleQueues(limit));
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function postJourneyGuardScan(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.status(200).json(await runJourneyGuardScan());
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function getJourneyGuardAlerts(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.status(200).json({ alerts: await listJourneyGuardAlerts(50) });
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function declineTrip(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || req.body.tripId || '').trim();
    if (!tripId) {
      res.status(400).json({ error: 'Valid tripId is required.' });
      return;
    }
    const result = await declineTripOffer(tripId, req.uid!);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function markArrived(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const reportUnverified = req.body?.reportUnverified === true;
    const result = await markDriverArrived(tripId, req.uid!, { reportUnverified });
    const { dispatchTripEvent } = await import('../services/emailDispatch');
    dispatchTripEvent(tripId, 'ARRIVED');
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function confirmDriverArrival(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await confirmDriverArrivalByPassenger(tripId, req.uid!);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function completeTrip(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await completeTripTrusted(tripId, req.uid!);
    const { dispatchTripEvent } = await import('../services/emailDispatch');
    dispatchTripEvent(tripId, 'COMPLETED');
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function cancelTrip(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const reasonCode = typeof req.body?.reasonCode === 'string' ? req.body.reasonCode.trim() : undefined;
    const reasonNote = typeof req.body?.reasonNote === 'string' ? req.body.reasonNote.trim() : undefined;

    // Role comes from the authenticated user profile — never trust client-asserted role alone.
    const userSnap = await db.collection('users').doc(req.uid!).get();
    if (!userSnap.exists) {
      res.status(404).json({ error: 'User profile not found.' });
      return;
    }
    const profileRole = String(userSnap.data()?.role || '').toUpperCase();
    if (profileRole !== 'PASSENGER' && profileRole !== 'DRIVER') {
      res.status(403).json({ error: 'Only passengers or drivers can cancel trips.' });
      return;
    }
    const result = await cancelTripTrusted(tripId, req.uid!, profileRole as 'PASSENGER' | 'DRIVER');
    if (reasonCode || reasonNote) {
      await db.collection('trips').doc(tripId).set(
        {
          cancelReasonCode: reasonCode || null,
          cancelReasonNote: reasonNote || null,
          updatedAt: Date.now()
        },
        { merge: true }
      );
    }
    const { dispatchTripEvent } = await import('../services/emailDispatch');
    dispatchTripEvent(tripId, 'CANCELLED');
    res.status(200).json({ ...result, reasonCode: reasonCode || null });
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function expireTrip(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    const result = await expireTripIfNeeded(tripId);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

/**
 * Live waiting snapshot for passenger or assigned driver.
 * Amounts are display/estimate while ARRIVED; finalized values after PIN/cancel/complete.
 */
export async function getTripWaiting(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const tripId = String(req.params.tripId || '').trim();
    if (!tripId) {
      res.status(400).json({ error: 'Valid tripId is required.' });
      return;
    }
    const tripSnap = await db.collection('trips').doc(tripId).get();
    if (!tripSnap.exists) {
      res.status(404).json({ error: 'Trip not found.' });
      return;
    }
    const data = tripSnap.data()!;
    const uid = req.uid!;
    const isPassenger = data.passengerUid === uid;
    const isDriver = data.driverUid === uid;
    if (!isPassenger && !isDriver) {
      res.status(403).json({ error: 'Only the passenger or assigned driver can view waiting status.' });
      return;
    }
    const waiting = waitingSnapshotFromTrip(data, Date.now());
    res.status(200).json({
      success: true,
      tripId,
      status: data.status,
      arrivedAt: data.arrivedAt ?? null,
      waiting,
    });
  } catch (error: any) {
    mapApiError(error, res);
  }
}

/** Persist a trip chat message + notify the other participant. */
export async function postTripMessage(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { postTripMessage: postMsg } = await import('../services/tripMessagingService');
    const result = await postMsg({
      tripId: String(req.params.tripId || ''),
      senderUid: req.uid!,
      text: String(req.body?.text || '')
    });
    res.status(201).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function markTripMessagesRead(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { markTripMessagesRead: markRead } = await import('../services/tripMessagingService');
    const result = await markRead({
      tripId: String(req.params.tripId || ''),
      readerUid: req.uid!
    });
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function tripQuickMessages(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const {
      PASSENGER_QUICK_MESSAGES,
      DRIVER_QUICK_MESSAGES
    } = await import('../services/tripMessagingService');
    const role = String(req.query.role || '').toUpperCase();
    const messages =
      role === 'DRIVER' ? DRIVER_QUICK_MESSAGES : PASSENGER_QUICK_MESSAGES;
    res.status(200).json({ messages, role: role === 'DRIVER' ? 'DRIVER' : 'PASSENGER' });
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function reportTripChatMessage(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { reportTripMessage } = await import('../services/tripMessagingService');
    const result = await reportTripMessage({
      tripId: String(req.params.tripId || ''),
      messageId: String(req.params.messageId || ''),
      reporterUid: req.uid!,
      reason: String(req.body?.reason || '')
    });
    res.status(201).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

export async function tripChatAccess(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { getTripChatAccess } = await import('../services/tripMessagingService');
    const result = await getTripChatAccess(String(req.params.tripId || ''), req.uid!);
    res.status(200).json(result);
  } catch (error: any) {
    mapApiError(error, res);
  }
}

/** Authoritative live GPS for assigned driver during ACCEPTED / ARRIVED / IN_PROGRESS. */
export async function publishDriverLocation(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const driverUid = req.uid!;
    const { tripId } = req.params;
    const {
      publishDriverTripLocation,
      DriverTripLocationError
    } = await import('../services/driverTripLocationService');
    try {
      const result = await publishDriverTripLocation(driverUid, tripId, {
        latitude: Number(req.body?.latitude),
        longitude: Number(req.body?.longitude),
        heading: req.body?.heading != null ? Number(req.body.heading) : undefined,
        speed: req.body?.speed != null ? Number(req.body.speed) : undefined,
        accuracy: req.body?.accuracy != null ? Number(req.body.accuracy) : undefined,
        clientTimestampMs:
          req.body?.clientTimestampMs != null ? Number(req.body.clientTimestampMs) : undefined,
        sequence: req.body?.sequence != null ? Number(req.body.sequence) : undefined
      });
      res.status(200).json(result);
    } catch (err: any) {
      if (err instanceof DriverTripLocationError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  } catch (error: any) {
    mapApiError(error, res);
  }
}
