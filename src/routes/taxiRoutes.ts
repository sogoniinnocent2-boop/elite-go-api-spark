import { Router, Response, NextFunction } from 'express';
import { AuthenticatedRequest, authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { fleetActivationLimiter } from '../middleware/rateLimiter';
import { db as firestore } from '../config/firebase';
import { createFirestoreTaxiDb } from '../taxi/firestoreDb';
import { parseTicketPayload, TaxiError } from '../taxi/domain';
import * as taxi from '../taxi/engine';
import * as passenger from '../taxi/passengerServices';
import * as journey from '../taxi/journey';
import {
  TAXI_ADMIN_CASH_ROLES,
  TAXI_ADMIN_REVIEW_ROLES,
  isAnonymousSignIn,
  roleForTaxiAccountKind,
  taxiUserProfile,
} from '../taxi/identity';

const router = Router();
const db = createFirestoreTaxiDb();
const ops = ['SUPER_ADMIN', 'OPERATIONS_ADMIN'];
const safety = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'];
const support = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_AGENT', 'SAFETY_OFFICER'];
const review = [...TAXI_ADMIN_REVIEW_ROLES];
const finance = [...TAXI_ADMIN_CASH_ROLES];

function asyncRoute(handler: (req: AuthenticatedRequest, res: Response) => Promise<void>) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    handler(req, res).catch((error) => {
      if (error instanceof TaxiError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      next(error);
    });
  };
}

router.get('/commercial', authenticate, asyncRoute(async (_req, res) => {
  res.json(await taxi.getCommercial(db));
}));

router.get('/routes', authenticate, asyncRoute(async (_req, res) => {
  res.json({ routes: await taxi.listRoutes(db) });
}));

router.get('/ranks', authenticate, asyncRoute(async (_req, res) => {
  res.json({ ranks: await taxi.listRanks(db) });
}));

router.get('/departures', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.searchDepartures(db, req.query as Record<string, any>));
}));

router.get('/vehicles/:vehicleId/verify', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.verifyVehiclePublic(db, req.params.vehicleId));
}));

router.post('/operators', authenticate, asyncRoute(async (req, res) => {
  const provider = (req.user as { firebase?: { sign_in_provider?: string } } | undefined)?.firebase?.sign_in_provider;
  if (isAnonymousSignIn(provider)) {
    throw new TaxiError(401, 'ACCOUNT_REQUIRED', 'Create an email and password before submitting a taxi application.');
  }
  const operator = await taxi.registerOperator(db, req.uid!, req.body || {});
  const userRef = firestore.collection('users').doc(req.uid!);
  const existingUser = await userRef.get();
  const existingRole = existingUser.get('role');
  if (!existingUser.exists || existingRole == null || existingRole === 'NONE') {
    await userRef.set(taxiUserProfile({
      uid: req.uid!,
      fullName: operator.fullName,
      email: operator.email,
      phone: operator.phone,
      role: roleForTaxiAccountKind(operator.accountKind),
      isTermsAccepted: true,
    }), { merge: true });
  }
  res.status(201).json(operator);
}));

router.get('/operators/me', authenticate, asyncRoute(async (req, res) => {
  res.json({ operator: await taxi.myOperator(db, req.uid!) });
}));

router.get('/workspace', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.myWorkspace(db, req.uid!));
}));

router.post('/fleets', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.registerFleet(db, req.uid!, req.body || {}));
}));

router.get('/fleet', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.fleetDashboard(db, req.uid!));
}));

router.get('/fleet/operations', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.fleetOperations(db, req.uid!));
}));

router.post('/fleet/drivers', authenticate, asyncRoute(async (req, res) => {
  const saved = await taxi.registerFleetDriver(db, req.uid!, req.body || {});
  res.status(saved.replayed ? 200 : 201).json(saved);
}));

router.post('/fleet/invitations', authenticate, asyncRoute(async (req, res) => {
  const saved = await taxi.inviteFleetDriver(db, req.uid!, req.body || {});
  res.status(saved.replayed ? 200 : 201).json(saved);
}));

router.post('/fleet/invitations/:invitationId/respond', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.respondFleetInvitation(db, req.uid!, req.params.invitationId, req.body?.accept === true));
}));

router.post('/fleet/drivers/:applicationId/consent', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.consentFleetDriver(db, req.uid!, req.params.applicationId, req.body || {}, {
    email: req.user?.email ?? null,
    emailVerified: req.user?.email_verified === true,
  }));
}));

router.get('/fleet/drivers/:applicationId', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.fleetDriverDetail(db, req.uid!, req.params.applicationId));
}));

router.post('/fleet/profile', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.updateFleetBusiness(db, req.uid!, req.body || {}));
}));

router.get('/fleet/audit', authenticate, asyncRoute(async (req, res) => {
  res.json({ audit: await taxi.fleetAudit(db, req.uid!) });
}));

router.post('/assignments/suspend', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.suspendAssignment(db, req.uid!, req.body?.vehicleId, req.body?.driverUid));
}));

router.post('/fleet/activate', fleetActivationLimiter, asyncRoute(async (req, res) => {
  const saved = await taxi.activateFleetDriver(db, req.body || {});
  if (saved.uid && saved.replayed !== true) {
    await firestore.collection('users').doc(saved.uid).set(taxiUserProfile({
      uid: saved.uid,
      fullName: saved.fullName,
      email: saved.email,
      phone: saved.phone,
      role: 'FLEET_DRIVER',
      isTermsAccepted: false,
    }), { merge: true });
  }
  res.json(saved);
}));

router.get('/shares/public/:token', asyncRoute(async (req, res) => {
  res.json(await journey.publicShare(db, req.params.token));
}));

router.post('/bookings/:bookingId/messages', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await journey.postMessage(db, req.uid!, req.params.bookingId, req.body || {}));
}));

router.get('/bookings/:bookingId/messages', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.listMessages(db, req.uid!, req.params.bookingId));
}));

router.post('/messages/:messageId/report', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.reportMessage(db, req.uid!, req.params.messageId, req.body?.reason));
}));

router.post('/bookings/:bookingId/call', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.callTarget(db, req.uid!, req.params.bookingId));
}));

router.post('/bookings/:bookingId/arrived', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.markPassengerArrived(db, req.uid!, req.params.bookingId));
}));

router.post('/departures/:departureId/at-pickup', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.markDriverArrived(db, req.uid!, req.params.departureId));
}));

router.post('/bookings/:bookingId/no-show', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.reportNoShow(db, req.uid!, req.params.bookingId, req.body || {}));
}));

router.post('/departures/:departureId/waitlist', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await journey.joinWaitlist(db, req.uid!, req.params.departureId));
}));

router.post('/bookings/:bookingId/share', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await journey.createShare(db, req.uid!, req.params.bookingId, req.body || {}));
}));

router.post('/shares/:shareId/revoke', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.revokeShare(db, req.uid!, req.params.shareId));
}));

router.post('/bookings/:bookingId/lost', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await journey.openLostItem(db, req.uid!, req.params.bookingId, req.body?.description));
}));

router.post('/break', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.setBreak(db, req.uid!, Number(req.body?.until || Date.now() + 30 * 60 * 1000)));
}));

router.post('/departures/:departureId/replace-vehicle', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.replaceVehicle(db, req.uid!, req.params.departureId, req.body?.vehicleId));
}));

router.post('/trusted-contacts', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await journey.saveTrustedContact(db, req.uid!, req.body || {}));
}));

router.get('/reliability', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.reliability(db, req.uid!));
}));

router.post('/rank-tickets', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await journey.issueRankTicket(db, req.uid!, req.body || {}));
}));

router.get('/departures/:departureId/late', authenticate, asyncRoute(async (req, res) => {
  res.json(await journey.latePassengers(db, req.uid!, req.params.departureId));
}));

router.post('/admin/bookings/:bookingId/boarding-exception', authenticate, requireRole(ops), asyncRoute(async (req, res) => {
  res.json(await journey.recordBoardingException(db, req.uid!, req.params.bookingId, req.body?.reason));
}));

router.get('/billing', authenticate, asyncRoute(async (req, res) => {
  res.json({ subscriptions: await taxi.billingFor(db, req.uid!), payments: 'SANDBOX_ONLY' });
}));

router.get('/eligibility', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.explainOnlineEligibility(db, req.uid!));
}));

router.post('/checklists', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.saveChecklist(db, req.uid!, req.body || {}));
}));

router.get('/performance', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.driverPerformance(db, req.uid!));
}));

router.post('/availability', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.setAvailability(db, req.uid!, req.body?.online === true));
}));

router.post('/vehicles', authenticate, asyncRoute(async (req, res) => {
  const vehicle = await taxi.addVehicle(db, req.uid!, req.body || {});
  res.status(vehicle.replayed ? 200 : 201).json(vehicle);
}));

router.post('/vehicles/correct-duplicates', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.holdUnlinkedDuplicates(db, req.uid!));
}));

router.get('/vehicles/duplicates', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.duplicateVehiclePlan(db, req.uid!));
}));

router.post('/vehicles/:vehicleId/documents', authenticate, asyncRoute(async (req, res) => {
  const saved = await taxi.submitVehicleDocuments(db, req.uid!, req.params.vehicleId, req.body || {});
  res.status(saved.replayed ? 200 : 201).json(saved);
}));

router.get('/vehicles/mine', authenticate, asyncRoute(async (req, res) => {
  res.json({ vehicles: await taxi.listOperatorVehicles(db, req.uid!) });
}));

router.post('/membership/accept', authenticate, asyncRoute(async (req, res) => {
  const kind = req.body?.kind === 'FLEET_VEHICLE' ? 'FLEET_VEHICLE' : 'INDEPENDENT';
  res.status(201).json(await taxi.acceptMembershipTerms(db, req.uid!, kind));
}));

router.post('/departures', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.publishDeparture(db, req.uid!, req.body || {}));
}));

router.post('/departures/:departureId/delay', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.reportDelay(db, req.uid!, req.params.departureId, req.body?.note || ''));
}));

router.post('/departures/:departureId/depart', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.markDeparted(db, req.uid!, req.params.departureId));
}));

router.post('/departures/:departureId/arrive', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.markArrived(db, req.uid!, req.params.departureId));
}));

router.post('/local-requests', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.createLocalRequest(db, req.uid!, req.body || {}));
}));

router.post('/local-requests/:bookingId/accept', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.acceptLocalRequest(db, req.uid!, req.params.bookingId));
}));

router.post('/local-requests/:bookingId/decline', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.declineLocalRequest(db, req.uid!, req.params.bookingId, req.body?.reason || ''));
}));

router.get('/inbox', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.driverInbox(db, req.uid!));
}));

router.post('/route-watches', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.watchRoute(db, req.uid!, req.body || {}));
}));

router.post('/school/learners', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.saveLearner(db, req.uid!, req.body || {}));
}));

router.get('/school/learners', authenticate, asyncRoute(async (req, res) => {
  res.json({ learners: await passenger.myLearners(db, req.uid!) });
}));

router.get('/school/offers', authenticate, asyncRoute(async (req, res) => {
  res.json({ offers: await passenger.schoolOffers(db, String(req.query.school || '')) });
}));

router.post('/school/requests', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.createSchoolRequest(db, req.uid!, req.body || {}));
}));

router.post('/school/requests/:requestId/accept', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.acceptSchoolRequest(db, req.uid!, req.params.requestId, Number(req.body?.priceCents || 0)));
}));

router.post('/school/contracts/:contractId/confirm', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.confirmSchoolContract(db, req.uid!, req.params.contractId));
}));

router.post('/school/contracts/:contractId/payment', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.confirmSchoolPayment(db, req.uid!, req.params.contractId, req.body?.reference || ''));
}));

router.post('/school/contracts/:contractId/attendance', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.recordSchoolAttendance(db, req.uid!, req.params.contractId, req.body || {}));
}));

router.post('/work/requests', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.createWorkRequest(db, req.uid!, req.body || {}));
}));

router.post('/work/requests/:requestId/accept', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.acceptWorkRequest(db, req.uid!, req.params.requestId, Number(req.body?.priceCents || 0)));
}));

router.post('/work/contracts/:contractId/confirm', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.confirmWorkContract(db, req.uid!, req.params.contractId));
}));

router.post('/work/contracts/:contractId/attendance', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.recordWorkAttendance(db, req.uid!, req.params.contractId, req.body || {}));
}));

router.get('/recurring', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.myRecurring(db, req.uid!));
}));

router.get('/admin/contracts', authenticate, requireRole(support), asyncRoute(async (_req, res) => {
  res.json(await passenger.adminContractSummaries(db));
}));

router.post('/bookings/hold', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(
    await taxi.holdDepartureSeats(
      db,
      req.uid!,
      req.body?.departureId,
      req.body?.seatNumbers || [],
      req.body?.passengers || [],
      req.body?.clientRequestId
    )
  );
}));

router.post('/bookings/:bookingId/confirm', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.confirmBooking(db, req.uid!, req.params.bookingId, req.body || {}));
}));

router.post('/bookings/:bookingId/cancel', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.cancelBooking(db, req.uid!, req.params.bookingId));
}));

router.post('/scan', authenticate, asyncRoute(async (req, res) => {
  const parsed = parseTicketPayload(String(req.body?.payload || req.body?.qrPayload || req.body?.token || ''));
  if (!parsed) {
    throw new TaxiError(400, 'BAD_TICKET', 'This QR code is not an Elite Taxi boarding ticket.');
  }
  res.json(await taxi.scanTicket(db, req.uid!, parsed.bookingId, parsed.token));
}));

router.post('/bookings/:bookingId/scan', authenticate, asyncRoute(async (req, res) => {
  const parsed = parseTicketPayload(String(req.body?.payload || req.body?.qrPayload || ''));
  const token = parsed?.token || String(req.body?.token || '');
  const bookingId = parsed?.bookingId || req.params.bookingId;
  res.json(await taxi.scanTicket(db, req.uid!, bookingId, token));
}));

router.post('/bookings/:bookingId/cash', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.reportCash(db, req.uid!, req.params.bookingId, req.body?.collected === true));
}));

router.post('/bookings/:bookingId/cash-dispute', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.disputeCash(db, req.uid!, req.params.bookingId, req.body?.reason || ''));
}));

router.post('/bookings/:bookingId/review', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.addReview(db, req.uid!, req.params.bookingId, req.body || {}));
}));

router.post('/bookings/:bookingId/share', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.shareJourney(db, req.uid!, req.params.bookingId, req.body?.contactName || ''));
}));

router.get('/bookings/:bookingId/receipt', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.receipt(db, req.uid!, req.params.bookingId));
}));

router.get('/bookings/mine', authenticate, asyncRoute(async (req, res) => {
  res.json({ bookings: await taxi.myBookings(db, req.uid!) });
}));

router.get('/shares/:shareId', asyncRoute(async (req, res) => {
  res.json(await taxi.resolveShare(db, req.params.shareId, String(req.query.token || '')));
}));

router.post('/queue/join', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.joinQueue(db, req.uid!, req.body || ({} as any)));
}));

router.post('/queue/advance', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.advanceLoading(db, req.uid!, req.body || {}));
}));

router.post('/queue/override', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.queueOverride(db, req.uid!, req.body));
}));

router.get('/queue/:rankId/:routeId/:kind', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.getLane(db, req.params.rankId, req.params.routeId, req.params.kind));
}));

router.get('/routes/:routeId/available-taxis', authenticate, asyncRoute(async (req, res) => {
  res.json({ taxis: await taxi.availableTaxis(db, req.params.routeId) });
}));

router.post('/favourites', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.saveFavourite(db, req.uid!, req.body?.routeId));
}));

router.post('/incidents', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.reportIncident(db, req.uid!, req.body || {}));
}));

router.post('/support', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.openSupport(db, req.uid!, req.body || {}));
}));

router.get('/notifications', authenticate, asyncRoute(async (req, res) => {
  res.json({ notifications: await taxi.myNotifications(db, req.uid!) });
}));

router.post('/notifications/:notificationId/retry', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.retryNotification(db, req.uid!, req.params.notificationId));
}));

router.post('/assignments', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.assignDriver(db, req.uid!, req.body?.vehicleId, req.body?.driverUid));
}));

router.post('/assignments/remove', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.unassignDriver(db, req.uid!, req.body?.vehicleId, req.body?.driverUid));
}));

router.post('/maintenance', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.recordMaintenance(db, req.uid!, req.body?.vehicleId, req.body?.note || ''));
}));

router.post('/parcels', authenticate, asyncRoute(async (_req, res) => {
  await taxi.createParcel();
  res.json({});
}));

router.post('/admin/commercial', authenticate, requireRole(ops), asyncRoute(async (req, res) => {
  res.json(await taxi.saveCommercial(db, req.uid!, req.body || {}));
}));

router.post('/admin/routes', authenticate, requireRole(ops), asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.publishRoute(db, req.uid!, req.body || {}));
}));

router.post('/admin/ranks', authenticate, requireRole(ops), asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.publishRank(db, req.uid!, req.body || {}));
}));

router.post('/admin/operators/:operatorId/review', authenticate, requireRole(review), asyncRoute(async (req, res) => {
  res.json(await taxi.reviewOperator(db, req.uid!, req.params.operatorId, req.body || {}));
}));

router.post('/admin/inspections', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.recordInspection(db, req.uid!, req.body || {}));
}));

router.post('/admin/subscriptions/:subscriptionId/record-payment', authenticate, requireRole(ops), asyncRoute(async (req, res) => {
  res.json(await taxi.recordExternalPayment(db, req.uid!, req.params.subscriptionId, req.body?.paymentReference || ''));
}));

router.get('/admin/operators', authenticate, requireRole(support), asyncRoute(async (_req, res) => {
  const rows = await taxi.listForAdmin(db, 'taxi_operators');
  res.json({
    operators: rows.map((row) => taxi.publicOperator(row)),
  });
}));

router.get('/admin/bookings', authenticate, requireRole(support), asyncRoute(async (_req, res) => {
  const rows = await taxi.listForAdmin(db, 'taxi_bookings');
  res.json({
    bookings: rows.map((row) => ({
      bookingId: row.bookingId,
      reference: row.reference || null,
      status: row.status,
      origin: row.origin,
      destination: row.destination,
      travelDate: row.travelDate,
      seatNumbers: row.seatNumbers,
      cashLabel: row.cashStatus ? taxi.cashLabel(row.cashStatus) : null,
    })),
  });
}));

router.get('/admin/cash', authenticate, requireRole(finance), asyncRoute(async (_req, res) => {
  const rows = await taxi.listForAdmin(db, 'taxi_cash_records');
  res.json({
    records: rows.map((row) => ({
      ...row,
      cashLabel: taxi.cashLabel(row.status),
      independentlyVerified: false,
    })),
  });
}));

router.get('/admin/incidents', authenticate, requireRole(safety), asyncRoute(async (_req, res) => {
  res.json({ incidents: (await taxi.listForAdmin(db, 'taxi_incidents')).map((row) => taxi.sosView(row)) });
}));

router.get('/admin/audit', authenticate, requireRole(ops), asyncRoute(async (_req, res) => {
  res.json({ audit: await taxi.listForAdmin(db, 'taxi_audit_logs') });
}));

export default router;
