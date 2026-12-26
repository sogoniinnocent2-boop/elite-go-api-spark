/**
 * Fire-and-forget email dispatch after a successful business transaction.
 * Email failure never rolls back registration, booking, payment, or approval.
 */
import { db } from '../config/firebase';
import { enqueueAdminEmailEvent, enqueueEmailEvent, publicAppUrl } from './emailEventService';

function fire(task: Promise<unknown>): void {
  void task.catch((err) => {
    console.error('[email-dispatch]', (err as Error)?.message || 'unknown');
  });
}

async function tripDoc(tripId: string): Promise<Record<string, any> | null> {
  const snap = await db.collection('trips').doc(tripId).get();
  return snap.exists ? snap.data() || {} : null;
}

function tripLabel(trip: Record<string, any> | null, tripId: string): string {
  const ref = String(trip?.bookingReference || tripId);
  const pickup = String(trip?.pickupLocation?.address || 'pickup');
  const dest = String(trip?.destination?.address || 'destination');
  return `Booking ${ref}: ${pickup} → ${dest}`;
}

export function dispatchRegistrationEmails(input: {
  uid: string;
  accountType: string;
  replayed: boolean;
  emailVerified: boolean;
}): void {
  if (input.replayed) return;
  const driver = input.accountType === 'ELITE_DRIVER';
  fire(
    import('./welcomeEmailService').then(({ sendWelcomeEmail }) =>
      sendWelcomeEmail(input.uid, driver ? 'DRIVER' : 'PASSENGER').then(() => undefined)
    )
  );
  if (driver) {
    fire(
      enqueueEmailEvent({
        type: 'DRIVER_WELCOME',
        uid: input.uid,
        relatedId: input.uid,
        idempotencyKey: `driver-registration-received:${input.uid}`,
        intro: 'Elite Go received your driver registration. You cannot go online until every required review is approved.',
      })
    );
    fire(
      enqueueAdminEmailEvent({
        type: 'ADMIN_NEW_DRIVER',
        relatedId: input.uid,
        idempotencyKey: `admin-new-driver:${input.uid}`,
        intro: 'A new Elite Driver registration was submitted and is waiting for review.',
        bodyText: `Driver account: ${input.uid}`,
      })
    );
  }
  if (!input.emailVerified) {
    fire(
      import('./emailOtpService').then(({ startEmailVerificationOtp }) =>
        startEmailVerificationOtp(input.uid).then(() => undefined)
      )
    );
  }
}

export function dispatchDriverDocumentsSubmitted(uid: string): void {
  fire(
    enqueueEmailEvent({
      type: 'DRIVER_DOCUMENT_SUBMITTED',
      uid,
      relatedId: uid,
      idempotencyKey: `driver-docs:${uid}:${Math.floor(Date.now() / 60000)}`,
      intro: 'Elite Go received your driver document submission. Review is pending.',
      ctaLabel: 'View documents',
      ctaUrl: publicAppUrl('/driver/documents'),
    })
  );
}

export function dispatchDriverDecision(uid: string, approved: boolean, reason?: string): void {
  fire(
    enqueueEmailEvent({
      type: approved ? 'DRIVER_APPROVED' : 'DRIVER_REJECTED',
      uid,
      relatedId: uid,
      idempotencyKey: `driver-${approved ? 'approved' : 'rejected'}:${uid}:${approved ? 'ok' : String(reason || '').slice(0, 40)}`,
      intro: approved
        ? 'Your Elite Go driver account is approved. You may go online when all other gates remain valid.'
        : `Your Elite Go driver application was not approved. Reason: ${reason || 'See the driver app for details.'}`,
    })
  );
}

export function dispatchDriverAccountStatus(uid: string, status: string, reason: string): void {
  if (status === 'SUSPENDED' || status === 'DISABLED' || status === 'RESTRICTED') {
    fire(
      enqueueEmailEvent({
        type: 'ACCOUNT_SECURITY',
        uid,
        relatedId: uid,
        idempotencyKey: `driver-status:${uid}:${status}:${Date.now()}`,
        intro: `Your Elite Go driver account status is now ${status}. Reason: ${reason}`,
      })
    );
  }
}

export function dispatchBookingCreated(result: Record<string, any>, passengerUid: string): void {
  if (result.isExisting) return;
  const tripId = String(result.tripId || '');
  if (!tripId) return;
  const scheduled = String(result.bookingType || '').toUpperCase() === 'SCHEDULED' || result.status === 'SCHEDULED';
  const product = String(result.rideProduct || result.tripCategory || '').toUpperCase();
  const type =
    product.includes('CITY') ? 'CITY_TO_CITY' : product.includes('SHARE') ? 'SHARE_RIDE' : scheduled ? 'SCHEDULED_RIDE' : 'BOOKING_CONFIRMATION';
  fire(
    enqueueEmailEvent({
      type,
      uid: passengerUid,
      relatedId: tripId,
      idempotencyKey: `booking-created:${tripId}`,
      intro: `Your Elite Go booking is confirmed. ${tripLabel(result, tripId)}. Payment is cash unless another method was authorised by the server.`,
      bodyText: 'This confirmation is not proof of payment. Cash is collected on the trip.',
      ctaLabel: 'View booking',
      ctaUrl: publicAppUrl('/passenger/activity'),
    })
  );
}

export function dispatchTripEvent(
  tripId: string,
  kind: 'ACCEPTED' | 'ARRIVED' | 'STARTED' | 'COMPLETED' | 'CANCELLED' | 'CASH'
): void {
  fire(
    (async () => {
      const trip = await tripDoc(tripId);
      if (!trip) return;
      const passengerUid = String(trip.passengerUid || '');
      const driverUid = String(trip.driverUid || '');
      const label = tripLabel(trip, tripId);
      if (kind === 'ACCEPTED') {
        await enqueueEmailEvent({
          type: 'DRIVER_ASSIGNED',
          uid: passengerUid,
          relatedId: tripId,
          idempotencyKey: `driver-assigned:${tripId}`,
          intro: `A driver accepted your Elite Go booking. ${label}.`,
        });
        await enqueueEmailEvent({
          type: 'DRIVER_BOOKING_ACCEPTED',
          uid: driverUid,
          relatedId: tripId,
          idempotencyKey: `driver-booking-accepted:${tripId}`,
          intro: `You accepted an Elite Go booking. ${label}.`,
        });
      }
      if (kind === 'ARRIVED') {
        await enqueueEmailEvent({
          type: 'DRIVER_APPROACHING',
          uid: passengerUid,
          relatedId: tripId,
          idempotencyKey: `driver-arrived:${tripId}`,
          intro: `Your driver has arrived or is at the pickup. ${label}.`,
        });
      }
      if (kind === 'STARTED') {
        await enqueueEmailEvent({
          type: 'TRIP_STARTED',
          uid: passengerUid,
          relatedId: tripId,
          idempotencyKey: `trip-started:${tripId}`,
          intro: `Your Elite Go trip has started. ${label}.`,
        });
      }
      if (kind === 'COMPLETED') {
        await enqueueEmailEvent({
          type: 'TRIP_COMPLETED',
          uid: passengerUid,
          relatedId: tripId,
          idempotencyKey: `trip-completed:${tripId}`,
          intro: `Your Elite Go trip is complete. ${label}.`,
        });
        await enqueueEmailEvent({
          type: 'TRIP_COMPLETED',
          uid: driverUid,
          relatedId: tripId,
          idempotencyKey: `driver-trip-completed:${tripId}`,
          intro: `The Elite Go trip is complete. ${label}.`,
        });
      }
      if (kind === 'CANCELLED') {
        await enqueueEmailEvent({
          type: 'BOOKING_CANCELLED',
          uid: passengerUid,
          relatedId: tripId,
          idempotencyKey: `booking-cancelled:${tripId}`,
          intro: `Your Elite Go booking was cancelled. ${label}.`,
        });
        if (driverUid) {
          await enqueueEmailEvent({
            type: 'BOOKING_CANCELLED',
            uid: driverUid,
            relatedId: tripId,
            idempotencyKey: `driver-booking-cancelled:${tripId}`,
            intro: `An Elite Go booking was cancelled. ${label}.`,
          });
        }
      }
      if (kind === 'CASH') {
        const fare = trip.finalFare ?? trip.fareEstimate ?? trip.cashCollected ?? null;
        await enqueueEmailEvent({
          type: 'TRIP_RECEIPT_CASH',
          uid: passengerUid,
          relatedId: tripId,
          idempotencyKey: `cash-receipt:${tripId}`,
          intro: `Cash collected for Elite Go trip ${trip.bookingReference || tripId}.`,
          bodyText:
            `Cash collected: ${fare == null ? 'as recorded on the trip' : `R${fare}`}. ` +
            'This email records cash collected. It is not proof of a digital payment.',
          footnote: 'Passenger rides currently use cash. This receipt is not a card or electronic payment confirmation.',
        });
      }
    })()
  );
}

export function dispatchSupportOrSafety(input: {
  uid: string;
  caseId: string;
  safety: boolean;
  reference?: string;
}): void {
  fire(
    enqueueEmailEvent({
      type: input.safety ? 'SAFETY_ACK' : 'SUPPORT_ACK',
      uid: input.uid,
      relatedId: input.caseId,
      idempotencyKey: `${input.safety ? 'safety' : 'support'}-ack:${input.caseId}`,
      intro: input.safety
        ? `Elite Go received your safety report${input.reference ? ` (${input.reference})` : ''}. This is not an emergency dispatch. If you are in danger, call 10111 or 112.`
        : `Elite Go received your support enquiry${input.reference ? ` (${input.reference})` : ''}.`,
    })
  );
  if (input.safety) {
    fire(
      enqueueAdminEmailEvent({
        type: 'ADMIN_SAFETY',
        relatedId: input.caseId,
        idempotencyKey: `admin-safety:${input.caseId}`,
        intro: 'A safety report was submitted and needs authorised review.',
        bodyText: `Case: ${input.caseId}`,
      })
    );
  }
}

export function dispatchTaxiOrFleetRegistration(kind: 'TAXI' | 'FLEET', uid: string, relatedId: string): void {
  fire(
    enqueueEmailEvent({
      type: kind === 'TAXI' ? 'TAXI_REGISTRATION' : 'FLEET_REGISTRATION',
      uid,
      relatedId,
      idempotencyKey: `${kind.toLowerCase()}-registration:${relatedId}`,
      intro:
        kind === 'TAXI'
          ? 'Elite Go received your taxi registration. Review is pending.'
          : 'Elite Go received your fleet registration. Review is pending.',
    })
  );
  fire(
    enqueueAdminEmailEvent({
      type: kind === 'TAXI' ? 'ADMIN_NEW_TAXI' : 'ADMIN_NEW_FLEET',
      relatedId,
      idempotencyKey: `admin-new-${kind.toLowerCase()}:${relatedId}`,
      intro: `A new ${kind === 'TAXI' ? 'taxi' : 'fleet'} registration was submitted.`,
      bodyText: `Account: ${uid}`,
    })
  );
}

export function dispatchEliteSendCreated(uid: string, result: Record<string, any>): void {
  const id = String(result.sendId || result.id || result.orderId || '');
  if (!id) return;
  fire(
    enqueueEmailEvent({
      type: 'ELITE_SEND',
      uid,
      relatedId: id,
      idempotencyKey: `elite-send:${id}`,
      intro: 'Your Elite Send parcel booking is confirmed.',
      bodyText: `Reference: ${id}. This confirmation is not proof of payment.`,
    })
  );
}
