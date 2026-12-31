import { Router, Response, NextFunction } from 'express';
import { AuthenticatedRequest, authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { fleetActivationLimiter, taxiComplaintLimiter, taxiInviteLimiter } from '../middleware/rateLimiter';
import { db as firestore } from '../config/firebase';
import { createFirestoreTaxiDb } from '../taxi/firestoreDb';
import { parseTicketPayload, TaxiError } from '../taxi/domain';
import * as taxi from '../taxi/engine';
import * as fleetAdmin from '../taxi/adminFleetDesk';
import * as associations from '../taxi/associations';
import * as passenger from '../taxi/passengerServices';
import * as schoolSafe from '../taxi/schoolSafeguarding';
import * as journey from '../taxi/journey';
import {
  TAXI_ADMIN_CASH_ROLES,
  TAXI_ADMIN_REVIEW_ROLES,
  isAnonymousSignIn,
  roleForTaxiAccountKind,
  taxiUserProfile,
} from '../taxi/identity';
import { taxiNotificationProviders } from '../taxi/notify';
import { isFirestoreQuotaError } from '../platform/firestoreQuotaGuard';
import { getMembershipArchitecturePublic } from '../taxi/membershipBillingArchitecture';
import { initiateMembershipPaystackCheckout, verifyMembershipPaystackPayment } from '../taxi/membershipPaystack';
import { IdentityRegistryError, claimServiceRegistration } from '../services/identityRegistry';
import { phoneEvidence } from './identityRoutes';
import { welcomeAfterTaxiApplication } from '../services/welcomeEmailService';

const router = Router();
const db = createFirestoreTaxiDb();
const ops = ['SUPER_ADMIN', 'OPERATIONS_ADMIN'];
const safety = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'];
const support = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_AGENT', 'SAFETY_OFFICER'];
const review = [...TAXI_ADMIN_REVIEW_ROLES];
const finance = [...TAXI_ADMIN_CASH_ROLES];
/** View taxi passengers / complaints: ops + support. Suspend/reinstate: ops only (not SUPPORT_AGENT alone). */
const passengerView = [...support];
const passengerSuspend = [...ops];

function asyncRoute(handler: (req: AuthenticatedRequest, res: Response) => Promise<void>) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    handler(req, res).catch((error) => {
      if (error instanceof TaxiError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      if (isFirestoreQuotaError(error)) {
        res.setHeader('Retry-After', '300');
        res.status(503).json({
          error: 'The service is temporarily unavailable. Nothing was paid or booked by this request. Please try again later.',
          code: 'FIRESTORE_QUOTA_EXCEEDED',
          retryAfterSeconds: 300,
        });
        return;
      }
      next(error);
    });
  };
}

async function getActiveLegalConfig(): Promise<taxi.ActiveLegalConfig> {
  const defaults: taxi.ActiveLegalConfig = {
    activeTermsVersion: '1.0',
    activePrivacyNoticeVersion: '1.0',
    termsUrl: 'https://legal.elitego.app/terms',
    privacyNoticeUrl: 'https://legal.elitego.app/privacy',
  };
  try {
    const snap = await firestore.collection('config').doc('legal').get();
    if (!snap.exists) return defaults;
    const data = snap.data() || {};
    return {
      activeTermsVersion: String(data.activeTermsVersion || defaults.activeTermsVersion).trim() || defaults.activeTermsVersion,
      activePrivacyNoticeVersion: String(data.activePrivacyNoticeVersion || defaults.activePrivacyNoticeVersion).trim() || defaults.activePrivacyNoticeVersion,
      termsUrl: String(data.termsUrl || defaults.termsUrl).trim() || defaults.termsUrl,
      privacyNoticeUrl: String(data.privacyNoticeUrl || defaults.privacyNoticeUrl).trim() || defaults.privacyNoticeUrl,
    };
  } catch {
    return defaults;
  }
}

router.get('/legal-config', authenticate, asyncRoute(async (_req, res) => {
  res.json(await getActiveLegalConfig());
}));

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
  // One registration per verified identity for the Taxi Driver service; survives account deletion.
  // (Fleet owners are businesses and are handled by their own journey.)
  if (req.body?.accountKind !== 'FLEET_OWNER' && String(req.body?.saIdNumber || req.body?.passportNumber || '').trim()) {
    const { identity } = taxi.operatorIdentity(req.body || {}, undefined, 'TAXI_DRIVER');
    try {
      await claimServiceRegistration({
        uid: req.uid!,
        category: 'TAXI_DRIVER',
        identity,
        phone: phoneEvidence(req, req.body?.phone),
        source: 'POST /taxi/operators',
      });
    } catch (error) {
      if (error instanceof IdentityRegistryError) throw new TaxiError(error.status, error.code, error.message);
      throw error;
    }
  }
  const legalConfig = await getActiveLegalConfig();
  const operator = await taxi.registerOperator(db, req.uid!, req.body || {}, legalConfig);
  const userRef = firestore.collection('users').doc(req.uid!);
  const existingUser = await userRef.get();
  const existingRole = String(existingUser.get('role') || 'NONE');
  const taxiRole = roleForTaxiAccountKind(operator.accountKind);
  // Explicit taxi/fleet application sets the primary app role so the correct dashboard opens.
  // PASSENGER and Elite DRIVER may convert after an intentional taxi journey. Never overwrite
  // SUPER_ADMIN / OPERATIONS_ADMIN / other staff roles. Same taxi role remains idempotent.
  const staffRoles = new Set(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FINANCE_ADMIN', 'SAFETY_OFFICER']);
  const maySetTaxiRole =
    !existingUser.exists ||
    existingRole === 'NONE' ||
    existingRole === 'PASSENGER' ||
    existingRole === 'DRIVER' ||
    existingRole === taxiRole ||
    (existingRole === 'FLEET_DRIVER' && taxiRole === 'FLEET_DRIVER');
  const accepted = operator.isTermsAccepted === true && operator.isPrivacyAcknowledged === true;
  if (maySetTaxiRole && !staffRoles.has(existingRole)) {
    await userRef.set(taxiUserProfile({
      uid: req.uid!,
      fullName: operator.fullName,
      email: operator.email,
      phone: operator.phone,
      role: taxiRole,
      isTermsAccepted: accepted,
      termsConsent: accepted
        ? { version: String(operator.termsVersion || legalConfig.activeTermsVersion), acceptedAt: Number(operator.acceptedAt || Date.now()) }
        : null,
      privacyAcknowledgement: accepted
        ? { version: String(operator.privacyVersion || legalConfig.activePrivacyNoticeVersion), acknowledgedAt: Number(operator.acceptedAt || Date.now()) }
        : null,
    }), { merge: true });
    try {
      const { syncTrustedEmailStatusToProfile, sendVerificationCode, loadTrustedEmailState } = await import('../services/emailVerificationService');
      const { sendWelcomeEmail } = await import('../services/welcomeEmailService');
      await syncTrustedEmailStatusToProfile(req.uid!, req);
      const emailState = await loadTrustedEmailState(req.uid!, req);
      if (!emailState.emailVerified) {
        void sendVerificationCode(req.uid!, req);
      }
      const audience = String(operator.accountKind || '').toUpperCase() === 'FLEET_OWNER' ? 'FLEET_OWNER' : 'TAXI_DRIVER';
      void sendWelcomeEmail(req.uid!, audience);
    } catch {
      /* best-effort automatic email send */
    }
  }
  res.status(201).json(operator);
}));

router.get('/operators/me', authenticate, asyncRoute(async (req, res) => {
  res.json({ operator: await taxi.myOperator(db, req.uid!) });
}));

router.get('/operators/me/consent-history', authenticate, asyncRoute(async (req, res) => {
  res.json({ consentHistory: await taxi.listOperatorConsentHistory(db, req.uid!) });
}));

router.post('/operators/documents', authenticate, asyncRoute(async (req, res) => {
  const { verifyStoredOperatorDocument } = await import('../services/adminDocumentFile');
  const saved = await taxi.submitOperatorDocuments(db, req.uid!, req.body || {}, {
    verifyUploadedObject: verifyStoredOperatorDocument,
  });
  res.status(saved.replayed ? 200 : 201).json(saved);
}));

/**
 * Owner-only server-streamed preview of a Taxi / Fleet operator's own compliance document.
 * No public URL is ever returned; path comes strictly from the operator's own record.
 */
router.get('/operators/me/documents/:kind/file', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { readOwnOperatorDocumentFile } = await import('../services/adminDocumentFile');
    const file = await readOwnOperatorDocumentFile({
      requesterUid: req.uid!,
      kind: req.params.kind,
      operator: await db.get(taxi.COL.operators, req.uid!),
    });
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', String(file.bytes.length));
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', `${file.inline ? 'inline' : 'attachment'}; filename="${file.fileName.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    res.status(200).send(file.bytes);
  } catch (e: any) {
    const status = typeof e?.status === 'number' ? e.status : 500;
    res.status(status).json({ error: status === 500 ? 'Could not read the document.' : e.message, code: e?.code ?? 'ERROR' });
  }
});

router.get('/workspace', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.myWorkspace(db, req.uid!));
}));

router.post('/fleets', authenticate, asyncRoute(async (req, res) => {
  const legalConfig = await getActiveLegalConfig();
  res.status(201).json(await taxi.registerFleet(db, req.uid!, req.body || {}, undefined, legalConfig));
}));

router.get('/fleet', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.fleetDashboard(db, req.uid!));
}));

router.get('/fleet/vehicles/compliance', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.fleetVehicleCompliance(db, req.uid!));
}));

router.get('/fleet/operations', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.fleetOperations(db, req.uid!));
}));

router.post('/fleet/drivers', authenticate, asyncRoute(async (req, res) => {
  const saved = await taxi.registerFleetDriver(db, req.uid!, req.body || {});
  res.status(saved.replayed ? 200 : 201).json(saved);
}));

router.post('/fleet/invitations', authenticate, taxiInviteLimiter, asyncRoute(async (req, res) => {
  const saved = await taxi.inviteFleetDriver(db, req.uid!, req.body || {});
  res.status(saved.replayed ? 200 : 201).json(saved);
}));

router.get('/fleet/invitations/mine', authenticate, asyncRoute(async (req, res) => {
  res.json({ invitations: await taxi.listPendingFleetInvitations(db, req.uid!) });
}));

router.post('/fleet/invitations/claim', authenticate, taxiInviteLimiter, asyncRoute(async (req, res) => {
  res.json(
    await taxi.claimFleetInvitationByToken(
      db,
      req.uid!,
      String(req.body?.token || ''),
      req.body?.accept !== false
    )
  );
}));

router.post('/fleet/invitations/:invitationId/respond', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.respondFleetInvitation(db, req.uid!, req.params.invitationId, req.body?.accept === true));
}));

router.post('/associations', authenticate, asyncRoute(async (req, res) => {
  const saved = await associations.registerAssociation(db, req.uid!, req.body || {});
  res.status(saved.replayed ? 200 : 201).json(saved);
}));

router.get('/associations', authenticate, asyncRoute(async (req, res) => {
  res.json({ associations: await associations.listAssociations(db) });
}));

router.get('/associations/mine', authenticate, asyncRoute(async (req, res) => {
  res.json(await associations.associationDashboard(db, req.uid!));
}));

router.post('/associations/memberships', authenticate, asyncRoute(async (req, res) => {
  const saved = await associations.applyAssociationMembership(db, req.uid!, req.body || {});
  res.status(saved.replayed ? 200 : 201).json(saved);
}));

router.get('/associations/memberships/mine', authenticate, asyncRoute(async (req, res) => {
  res.json({ memberships: await associations.listMyAssociationMemberships(db, req.uid!) });
}));

router.post('/associations/memberships/:membershipId/review', authenticate, asyncRoute(async (req, res) => {
  res.json(
    await associations.reviewAssociationMembership(db, req.uid!, req.params.membershipId, req.body || {})
  );
}));

router.post('/associations/memberships/:membershipId/credential', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await associations.issueMembershipCredential(db, req.uid!, req.params.membershipId));
}));

router.post('/associations/credentials/verify', authenticate, asyncRoute(async (req, res) => {
  res.json(await associations.verifyMembershipCredential(db, req.uid!, String(req.body?.token || '')));
}));

router.post('/pilot/self-review', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.pilotSelfReviewOperator(db, req.uid!));
}));

router.post('/pilot/vehicle-inspection', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.pilotRecordVehicleInspection(db, req.uid!, req.body || {}));
}));

router.post('/pilot/ensure-local-route', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.pilotEnsureLocalRoute(db, req.uid!, req.body || {}));
}));

router.post('/pilot/ensure-ld-route', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.pilotEnsureLdRoute(db, req.uid!, req.body || {}));
}));

router.post('/pilot/approve-services', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.pilotApproveServices(db, req.uid!, req.body || {}));
}));

/** EMULATOR only — seed taxi-ops-pilot + taxi-support-pilot Auth + admin_users. No production use. */
router.post('/pilot/ensure-ops-admin', asyncRoute(async (_req, res) => {
  res.json(await taxi.pilotEnsureOpsAdmin());
}));

router.post('/fleet/drivers/:applicationId/consent', authenticate, asyncRoute(async (req, res) => {
  const legalConfig = await getActiveLegalConfig();
  const saved = await taxi.consentFleetDriver(
    db,
    req.uid!,
    req.params.applicationId,
    req.body || {},
    {
      email: req.user?.email ?? null,
      emailVerified: (await (await import('../services/emailVerificationService')).loadTrustedEmailState(req.uid!, req)).emailVerified,
    },
    legalConfig
  );
  if (saved.operator && saved.operator.isTermsAccepted === true && saved.operator.isPrivacyAcknowledged === true) {
    const acceptedAt = Number(saved.operator.acceptedAt || Date.now());
    await firestore.collection('users').doc(req.uid!).set(
      {
        isTermsAccepted: true,
        termsConsent: {
          version: String(saved.operator.termsVersion || legalConfig.activeTermsVersion),
          acceptedAt,
        },
        privacyAcknowledgement: {
          version: String(saved.operator.privacyVersion || legalConfig.activePrivacyNoticeVersion),
          acknowledgedAt: acceptedAt,
        },
      },
      { merge: true }
    );
  }
  res.json(saved);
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
  const history = await taxi.listMembershipPayments(db, req.uid!);
  res.json({
    subscriptions: await taxi.billingFor(db, req.uid!),
    payments: 'SANDBOX_ONLY',
    provider: history.provider,
    paymentHistory: history.payments,
    note: history.note,
  });
}));

router.get('/membership/architecture', authenticate, asyncRoute(async (_req, res) => {
  res.json(getMembershipArchitecturePublic());
}));

router.post('/membership/payments/initiate', authenticate, asyncRoute(async (req, res) => {
  // Paystack must be asked for: the Android app sends no rail and completes the in-app sandbox checkout.
  if (String(req.body?.rail || '').toUpperCase() === 'PAYSTACK') {
    const checkout = await initiateMembershipPaystackCheckout(db, req.uid!, String(req.user?.email || ''), req.body || {});
    res.status(checkout.replayed ? 200 : 201).json(checkout);
    return;
  }
  res.status(201).json(await taxi.initiateMembershipSandboxCheckout(db, req.uid!, req.body || {}));
}));

router.post('/membership/payments/verify', authenticate, asyncRoute(async (req, res) => {
  res.json(await verifyMembershipPaystackPayment(db, req.uid!, String(req.body?.reference || '')));
}));

router.post('/membership/payments/:paymentId/confirm-sandbox', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.confirmMembershipSandboxCheckout(db, req.uid!, req.params.paymentId, req.body || {}));
}));

router.post('/membership/payments/:paymentId/cancel', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.cancelMembershipSandboxCheckout(db, req.uid!, req.params.paymentId, req.body?.reason));
}));

router.get('/membership/payments', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.listMembershipPayments(db, req.uid!));
}));

router.get('/membership/payments/:paymentId/receipt', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.membershipPaymentReceipt(db, req.uid!, req.params.paymentId));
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
  if (req.body?.online === true) {
    const { loadTrustedEmailState } = await import('../services/emailVerificationService');
    const emailState = await loadTrustedEmailState(req.uid!, req);
    if (!emailState.emailVerified) {
      throw new TaxiError(
        403,
        'EMAIL_UNVERIFIED',
        'Verify your email address before going online. Elite Go will not treat an unverified mailbox as verified.'
      );
    }
  }
  res.json(await taxi.setAvailability(db, req.uid!, req.body?.online === true));
}));

/** Model-year floors from `config/vehiclePolicy` (defaults Driver 2006 / Taxi 2010). Falls back to defaults on read failure. */
async function vehicleFloors(): Promise<taxi.VehicleFloorOptions> {
  const { resolveVehicleYearFloors } = await import('../services/vehiclePolicy');
  const floors = await resolveVehicleYearFloors();
  return { minDriverYear: floors.driver, minTaxiYear: floors.taxi };
}

router.post('/vehicles', authenticate, asyncRoute(async (req, res) => {
  const vehicle = await taxi.addVehicle(db, req.uid!, req.body || {}, await vehicleFloors());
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

router.post('/vehicles/:vehicleId/remove', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.removeVehicle(db, req.uid!, req.params.vehicleId));
}));

router.get('/vehicles/mine', authenticate, asyncRoute(async (req, res) => {
  res.json({ vehicles: await taxi.listOperatorVehicles(db, req.uid!) });
}));

router.get('/membership/disclosure', authenticate, asyncRoute(async (req, res) => {
  const kind = req.query?.kind === 'FLEET_VEHICLE' ? 'FLEET_VEHICLE' : 'INDEPENDENT';
  res.json(await taxi.membershipDisclosure(db, req.uid!, kind));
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

router.get('/school/requests', authenticate, asyncRoute(async (req, res) => {
  res.json({ requests: await passenger.mySchoolRequests(db, req.uid!) });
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
  res.json(await passenger.confirmSchoolPayment(db, req.uid!, req.params.contractId, req.body || {}));
}));

router.post('/school/contracts/:contractId/attendance', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.recordSchoolAttendance(db, req.uid!, req.params.contractId, req.body || {}));
}));

router.get('/school/contracts/:contractId/attendance', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.schoolContractHistory(db, req.uid!, req.params.contractId));
}));

router.post('/school/contracts/:contractId/absence', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.reportSchoolAbsence(db, req.uid!, req.params.contractId, req.body || {}));
}));

router.post('/school/contracts/:contractId/daily-pin', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await schoolSafe.issueSchoolDailyPin(db, req.uid!, req.params.contractId, req.body || {}));
}));

router.post('/school/contracts/:contractId/exceptions', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await schoolSafe.reportSchoolException(db, req.uid!, req.params.contractId, req.body || {}));
}));

router.get('/school/contracts/:contractId/exceptions', authenticate, asyncRoute(async (req, res) => {
  res.json({ exceptions: await schoolSafe.listSchoolExceptions(db, req.uid!, req.params.contractId, false) });
}));

router.post('/school/learners/:learnerId/emergency-contacts', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await schoolSafe.saveLearnerEmergencyContact(db, req.uid!, req.params.learnerId, req.body || {}));
}));

router.get('/school/learners/:learnerId/emergency-contacts', authenticate, asyncRoute(async (req, res) => {
  res.json({ contacts: await schoolSafe.listLearnerEmergencyContacts(db, req.uid!, req.params.learnerId, false) });
}));

router.post('/school/learners/:learnerId/consent/revoke', authenticate, asyncRoute(async (req, res) => {
  res.json(await schoolSafe.revokeSchoolConsent(db, req.uid!, req.params.learnerId, String(req.body?.reason || '')));
}));

router.post('/school/incidents', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await schoolSafe.reportSchoolIncident(db, req.uid!, req.body || {}));
}));

router.get('/school/incidents/:incidentId', authenticate, asyncRoute(async (req, res) => {
  res.json(await schoolSafe.getSchoolIncident(db, req.uid!, req.params.incidentId, false));
}));

router.post('/school/contracts/:contractId/payment/corrections', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await schoolSafe.requestSchoolPaymentCorrection(db, req.uid!, req.params.contractId, req.body || {}));
}));

router.get('/school/contracts/:contractId/payment/history', authenticate, asyncRoute(async (req, res) => {
  res.json(await schoolSafe.paymentCorrectionHistory(db, req.uid!, req.params.contractId, false));
}));

router.get('/school/manifest', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.schoolDailyManifest(db, req.uid!, String(req.query.date || '')));
}));

router.get('/school/calendars', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.relevantSchoolCalendars(db, req.uid!));
}));

router.post('/work/employers', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.saveEmployer(db, req.uid!, req.body || {}));
}));

router.post('/work/employers/:employerId/consent/revoke', authenticate, asyncRoute(async (req, res) => {
  res.json(await schoolSafe.revokeWorkConsent(db, req.uid!, req.params.employerId, String(req.body?.reason || '')));
}));

router.get('/work/employers', authenticate, asyncRoute(async (req, res) => {
  res.json({ employers: await passenger.myEmployers(db, req.uid!) });
}));

router.post('/work/employees/invitations', authenticate, taxiInviteLimiter, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.inviteWorkEmployee(db, req.uid!, req.body || {}));
}));

router.get('/work/employees/invitations', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.listWorkEmployeeInvitations(db, req.uid!, req.query.employerId ? String(req.query.employerId) : undefined));
}));

router.post('/work/employees/invitations/:id/resend', authenticate, taxiInviteLimiter, asyncRoute(async (req, res) => {
  res.json(await passenger.resendWorkEmployeeInvitation(db, req.uid!, req.params.id));
}));

router.post('/work/employees/invitations/:id/revoke', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.revokeWorkEmployeeInvitation(db, req.uid!, req.params.id));
}));

router.post('/work/employees/invitations/claim', authenticate, taxiInviteLimiter, asyncRoute(async (req, res) => {
  res.json(await passenger.claimWorkEmployeeInvitation(db, req.uid!, req.body || {}));
}));

router.get('/work/employees/mine', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.myWorkEmployments(db, req.uid!));
}));

router.get('/work/employees', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.listWorkEmployees(db, req.uid!, req.query.employerId ? String(req.query.employerId) : undefined));
}));

router.patch('/work/employees/:employeeId', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.patchWorkEmployee(db, req.uid!, req.params.employeeId, req.body || {}));
}));

router.post('/work/employees/:employeeId/deactivate', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.deactivateWorkEmployee(db, req.uid!, req.params.employeeId));
}));

router.get('/work/requests', authenticate, asyncRoute(async (req, res) => {
  res.json({ requests: await passenger.myWorkRequests(db, req.uid!) });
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

/** Honest provider connectivity — SMS OTP BLOCKED without TWILIO; push EMULATOR_SKIP on emulator. Real device push needs non-emulator API. */
router.get('/notification-providers', authenticate, asyncRoute(async (_req, res) => {
  res.json(taxiNotificationProviders());
}));

router.get('/providers', authenticate, asyncRoute(async (_req, res) => {
  res.json(taxiNotificationProviders());
}));

router.post('/complaints', authenticate, taxiComplaintLimiter, asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.createComplaint(db, req.uid!, req.body || {}));
}));

router.get('/complaints/mine', authenticate, asyncRoute(async (req, res) => {
  res.json(await passenger.myComplaints(db, req.uid!));
}));

router.get('/admin/contracts', authenticate, requireRole(support), asyncRoute(async (_req, res) => {
  res.json(await passenger.adminContractSummaries(db));
}));

router.post('/admin/school/incidents/:incidentId', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.json(await schoolSafe.adminHandleSchoolIncident(db, req.uid!, req.params.incidentId, req.body || {}));
}));

router.post('/admin/school/exceptions/:exceptionId', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.json(await schoolSafe.adminHandleSchoolException(db, req.uid!, req.params.exceptionId, req.body || {}));
}));

router.get('/admin/school/contracts/:contractId/exceptions', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.json({ exceptions: await schoolSafe.listSchoolExceptions(db, req.uid!, req.params.contractId, true) });
}));

router.get('/admin/school/learners/:learnerId/emergency-contacts', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.json({ contacts: await schoolSafe.listLearnerEmergencyContacts(db, req.uid!, req.params.learnerId, true) });
}));

router.post('/admin/school/payment-corrections/:correctionId', authenticate, requireRole(ops), asyncRoute(async (req, res) => {
  res.json(await schoolSafe.approveSchoolPaymentCorrection(db, req.uid!, req.params.correctionId, req.body || {}));
}));

router.get('/admin/school/contracts/:contractId/payment/history', authenticate, requireRole(support), asyncRoute(async (req, res) => {
  res.json(await schoolSafe.paymentCorrectionHistory(db, req.uid!, req.params.contractId, true));
}));

router.get('/admin/passengers', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(
    await passenger.listAdminPassengers(db, {
      q: req.query.q ? String(req.query.q) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      cursor: req.query.cursor ? String(req.query.cursor) : undefined,
    })
  );
}));

router.get('/admin/passengers/:uid', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(await passenger.getAdminPassenger(db, req.params.uid));
}));

router.post('/admin/passengers/:uid/suspend', authenticate, requireRole(passengerSuspend), asyncRoute(async (req, res) => {
  res.json(await passenger.suspendAdminPassenger(db, req.uid!, req.params.uid, String(req.body?.reason || '')));
}));

router.post('/admin/passengers/:uid/reinstate', authenticate, requireRole(passengerSuspend), asyncRoute(async (req, res) => {
  res.json(await passenger.reinstateAdminPassenger(db, req.uid!, req.params.uid, String(req.body?.reason || '')));
}));

router.get('/admin/passengers/:uid/bookings', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(await passenger.adminPassengerBookings(db, req.params.uid));
}));

router.get('/admin/passengers/:uid/audit', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(await passenger.adminPassengerAudit(db, req.params.uid));
}));

router.get('/admin/complaints', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(
    await passenger.listAdminComplaints(db, {
      status: req.query.status ? String(req.query.status) : undefined,
      q: req.query.q ? String(req.query.q) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    })
  );
}));

router.get('/admin/complaints/:id', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(await passenger.getAdminComplaint(db, req.params.id));
}));

router.post('/admin/complaints/:id/assign', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(await passenger.assignComplaint(db, req.uid!, req.params.id, String(req.body?.assigneeUid || '')));
}));

router.post('/admin/complaints/:id/status', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(await passenger.setComplaintStatus(db, req.uid!, req.params.id, String(req.body?.status || '')));
}));

router.post('/admin/complaints/:id/note', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(await passenger.addComplaintNote(db, req.uid!, req.params.id, String(req.body?.note || req.body?.text || '')));
}));

router.post('/admin/complaints/:id/resolve', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(await passenger.resolveComplaint(db, req.uid!, req.params.id, req.body?.resolution ? String(req.body.resolution) : undefined));
}));

router.post('/admin/complaints/:id/reopen', authenticate, requireRole(passengerView), asyncRoute(async (req, res) => {
  res.json(await passenger.reopenComplaint(db, req.uid!, req.params.id, req.body?.reason ? String(req.body.reason) : undefined));
}));

router.post('/admin/school-calendars', authenticate, requireRole(ops), asyncRoute(async (req, res) => {
  res.status(201).json(await passenger.adminCreateSchoolCalendar(db, req.uid!, req.body || {}));
}));

router.get('/admin/school-calendars', authenticate, requireRole(passengerView), asyncRoute(async (_req, res) => {
  res.json(await passenger.adminListSchoolCalendars(db));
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

router.post('/bookings/:bookingId/accept', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.acceptHeldBooking(db, req.uid!, req.params.bookingId));
}));

router.post('/bookings/:bookingId/decline', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.declineHeldBooking(db, req.uid!, req.params.bookingId, req.body?.reason || ''));
}));

router.post('/bookings/:bookingId/cancel', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.cancelBooking(db, req.uid!, req.params.bookingId, req.body || {}));
}));

/** Taxi Scan inspection pack (not boarding QR). */
router.post('/inspection-scans', authenticate, asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.submitInspectionScan(db, req.uid!, req.body || {}));
}));

router.get('/inspection-scans/latest', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.getLatestInspectionScan(db, req.uid!));
}));

/** Backward-compatible alias used by older clients looking for /taxi/scan/latest. */
router.get('/scan/latest', authenticate, asyncRoute(async (req, res) => {
  res.json(await taxi.getLatestInspectionScan(db, req.uid!));
}));

router.post('/admin/inspection-scans/:scanId/decide', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.json(await taxi.decideInspectionScan(db, req.uid!, req.params.scanId, req.body || {}));
}));

router.post('/scan', authenticate, asyncRoute(async (req, res) => {
  const parsed = parseTicketPayload(String(req.body?.payload || req.body?.qrPayload || req.body?.token || ''));
  if (!parsed) {
    throw new TaxiError(400, 'BAD_TICKET', 'This QR code is not an Elite Taxi boarding ticket. Use POST /taxi/inspection-scans for vehicle inspections.');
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

// NOTE (Mission 9): a second POST /bookings/:bookingId/share that called taxi.shareJourney
// was removed — Express never reached it. The live handler above is journey.createShare
// (Android uses response fields `link` + `note`). taxi.shareJourney remains available for
// direct calls / tests but is not mounted.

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

router.get('/admin/operators/:operatorId/consent-history', authenticate, requireRole(support), asyncRoute(async (req, res) => {
  const consentHistory = await taxi.listOperatorConsentHistory(db, req.params.operatorId);
  const { logAdminAction } = await import('../audit/auditLogger');
  await logAdminAction(req.uid!, 'OPERATOR_CONSENT_HISTORY_VIEWED', 'taxi_operators', req.params.operatorId, {
    count: consentHistory.length,
    adminRole: (req as any).userRole ?? null,
  });
  res.json({ consentHistory });
}));

/**
 * Audited preview of a Taxi / Fleet operator compliance document file (identity, drivingLicence, prdp, operatingLicence, association, businessRegistration).
 * Bytes are streamed through the API (no public/signed URL); path comes strictly from the operator record.
 */
router.get('/admin/operators/:operatorId/documents/:kind/file', authenticate, requireRole(review), async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { readOperatorDocumentFile } = await import('../services/adminDocumentFile');
    const file = await readOperatorDocumentFile({
      adminUid: req.uid!,
      adminRole: (req as any).userRole,
      operatorId: req.params.operatorId,
      kind: req.params.kind,
      operator: await db.get(taxi.COL.operators, req.params.operatorId),
      reason: typeof req.query.reason === 'string' ? req.query.reason : undefined,
    });
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', String(file.bytes.length));
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', `${file.inline ? 'inline' : 'attachment'}; filename="${file.fileName.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    res.status(200).send(file.bytes);
  } catch (e: any) {
    const status = typeof e?.status === 'number' ? e.status : 500;
    res.status(status).json({ error: status === 500 ? 'Could not read the document.' : e.message, code: e?.code ?? 'ERROR' });
  }
});

router.post('/admin/inspections', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.status(201).json(await taxi.recordInspection(db, req.uid!, req.body || {}));
}));

router.post('/admin/subscriptions/:subscriptionId/record-payment', authenticate, requireRole(ops), asyncRoute(async (req, res) => {
  res.json(await taxi.recordExternalPayment(db, req.uid!, req.params.subscriptionId, req.body?.paymentReference || ''));
}));

router.get('/admin/operators', authenticate, requireRole(support), asyncRoute(async (_req, res) => {
  const rows = await taxi.listForAdmin(db, 'taxi_operators');
  const kinds = ['identity', 'drivingLicence', 'prdp', 'operatingLicence', 'association', 'businessRegistration'] as const;
  res.json({
    operators: rows.map((row) => {
      const pub = taxi.publicOperator(row);
      const { documentStoragePaths: _stripped, documentMeta: rawMeta, ...safePub } = pub;
      const documentFiles = Object.fromEntries(
        kinds.map((k) => [
          k,
          typeof row.documentStoragePaths?.[k] === 'string' && row.documentStoragePaths[k].trim() !== '',
        ])
      );
      const documentVersions = Object.fromEntries(
        kinds
          .filter((k) => rawMeta?.[k] && typeof rawMeta[k] === 'object')
          .map((k) => [
            k,
            {
              uploadedAt: rawMeta[k].uploadedAt ?? null,
              replacementCount: Number(rawMeta[k].replacementCount || 0),
              contentType: rawMeta[k].contentType ?? null,
              sizeBytes: rawMeta[k].sizeBytes ?? null,
            },
          ])
      );
      return {
        ...safePub,
        documentFiles,
        documentVersions,
        consentSummary: {
          isTermsAccepted: row.isTermsAccepted === true,
          isPrivacyAcknowledged: row.isPrivacyAcknowledged === true,
          termsVersion: row.termsVersion || null,
          privacyVersion: row.privacyVersion || null,
          acceptedAt: row.acceptedAt || null,
          consentRecordCount: Array.isArray(row.consentRecordIds) ? row.consentRecordIds.length : 0,
        },
      };
    }),
  });
}));

/** Ops-wide fleet / vehicle / taxi-driver desk (does not invent status). */
router.get('/admin/fleets', authenticate, requireRole(support), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminListFleets(db, {
    q: req.query.q ? String(req.query.q) : undefined,
    applicationStatus: req.query.applicationStatus ? String(req.query.applicationStatus) : undefined,
    status: req.query.status ? String(req.query.status) : undefined,
  }));
}));
router.get('/admin/fleets/:ownerUid', authenticate, requireRole(support), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminGetFleet(db, req.params.ownerUid));
}));
router.get('/admin/taxi-drivers', authenticate, requireRole(support), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminListTaxiDrivers(db, {
    q: req.query.q ? String(req.query.q) : undefined,
    accountKind: req.query.accountKind ? String(req.query.accountKind) : undefined,
    fleetId: req.query.fleetId ? String(req.query.fleetId) : undefined,
    status: req.query.status ? String(req.query.status) : undefined,
  }));
}));
router.get('/admin/taxi-drivers/:operatorId', authenticate, requireRole(support), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminGetTaxiDriver(db, req.params.operatorId));
}));
router.get('/admin/vehicles', authenticate, requireRole(support), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminListVehicles(db, {
    fleetId: req.query.fleetId ? String(req.query.fleetId) : undefined,
    ownerUid: req.query.ownerUid ? String(req.query.ownerUid) : undefined,
    operatingStatus: req.query.operatingStatus ? String(req.query.operatingStatus) : undefined,
    freshCertified: req.query.freshCertified ? String(req.query.freshCertified) : undefined,
  }));
}));
router.get('/admin/vehicles/:vehicleId', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminGetVehicle(db, req.params.vehicleId));
}));
router.post('/admin/vehicles/:vehicleId/eligibility-review', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.json(await taxi.resolveVehicleEligibilityReview(db, req.uid!, req.params.vehicleId, req.body || {}, await vehicleFloors()));
}));
router.post('/admin/vehicles/:vehicleId/documents/review', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminReviewVehicleDocuments(db, req.uid!, req.params.vehicleId, req.body || {}));
}));
/**
 * Audited preview of a vehicle compliance document file (licence disc, roadworthy, ownership, operating authority).
 * Bytes are streamed through the API (no signed URL); the path comes from the vehicle record, never from the client.
 */
router.get('/admin/vehicles/:vehicleId/documents/:kind/file', authenticate, requireRole(safety), async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { readVehicleDocumentFile } = await import('../services/adminDocumentFile');
    const file = await readVehicleDocumentFile({
      adminUid: req.uid!,
      vehicleId: req.params.vehicleId,
      kind: req.params.kind,
      vehicle: await db.get(taxi.COL.vehicles, req.params.vehicleId),
      reason: typeof req.query.reason === 'string' ? req.query.reason : undefined,
    });
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', String(file.bytes.length));
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', `${file.inline ? 'inline' : 'attachment'}; filename="${file.fileName.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    res.status(200).send(file.bytes);
  } catch (e: any) {
    const status = typeof e?.status === 'number' ? e.status : 500;
    res.status(status).json({ error: status === 500 ? 'Could not read the document.' : e.message, code: e?.code ?? 'ERROR' });
  }
});
router.get('/admin/assignments', authenticate, requireRole(support), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminListAssignments(db, {
    fleetId: req.query.fleetId ? String(req.query.fleetId) : undefined,
    ownerUid: req.query.ownerUid ? String(req.query.ownerUid) : undefined,
    driverUid: req.query.driverUid ? String(req.query.driverUid) : undefined,
    vehicleId: req.query.vehicleId ? String(req.query.vehicleId) : undefined,
    status: req.query.status ? String(req.query.status) : undefined,
  }));
}));
router.get('/admin/inspection-scans', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminListInspectionScans(db, {
    reviewStatus: req.query.reviewStatus ? String(req.query.reviewStatus) : undefined,
    status: req.query.status ? String(req.query.status) : undefined,
  }));
}));
router.get('/admin/inspections', authenticate, requireRole(safety), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminListInspections(db, {
    vehicleId: req.query.vehicleId ? String(req.query.vehicleId) : undefined,
  }));
}));
// Registered before any `/admin/subscriptions/:id...` route. Read-only; statuses are derived, amounts server-calculated.
router.get('/admin/subscriptions/desk-report', authenticate, requireRole(ops), asyncRoute(async (_req, res) => {
  res.json(await taxi.adminSubscriptionDeskReport(db));
}));
router.get('/admin/subscriptions', authenticate, requireRole(ops), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminListSubscriptions(db, {
    ownerUid: req.query.ownerUid ? String(req.query.ownerUid) : undefined,
    kind: req.query.kind ? String(req.query.kind) : undefined,
  }));
}));
router.get('/admin/fleet-ops-report', authenticate, requireRole(ops), asyncRoute(async (_req, res) => {
  res.json(await fleetAdmin.adminFleetOpsReport(db));
}));
router.post('/admin/operators/:operatorId/reinstate', authenticate, requireRole(review), asyncRoute(async (req, res) => {
  res.json(await fleetAdmin.adminReinstateOperator(db, req.uid!, req.params.operatorId, req.body || {}));
}));

router.get('/admin/bookings', authenticate, requireRole(support), asyncRoute(async (_req, res) => {
  const rows = await taxi.listForAdmin(db, 'taxi_bookings');
  res.json({
    bookings: rows.map((row) => ({
      bookingId: row.bookingId,
      reference: row.reference || null,
      status: row.status,
      serviceType: row.serviceType || null,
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

router.get('/admin/audit', authenticate, requireRole(ops), asyncRoute(async (req, res) => {
  const hasFilter = Boolean(req.query.actorUid || req.query.fleetId || req.query.vehicleId);
  if (hasFilter) {
    res.json(await fleetAdmin.adminFilterAudit(db, {
      actorUid: req.query.actorUid ? String(req.query.actorUid) : undefined,
      fleetId: req.query.fleetId ? String(req.query.fleetId) : undefined,
      vehicleId: req.query.vehicleId ? String(req.query.vehicleId) : undefined,
    }));
    return;
  }
  res.json({ audit: await taxi.listForAdmin(db, 'taxi_audit_logs') });
}));

export default router;
