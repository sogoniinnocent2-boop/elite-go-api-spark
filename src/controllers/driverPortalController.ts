import { Request, Response } from 'express';
import { FieldValue, type Query } from '../db/firestoreCompat';
import { db } from '../config/firebase';
import { AuthenticatedRequest } from '../middleware/auth';
import { assertActiveAdmin, assertIsDriver } from '../middleware/roles';
import {
  getDriverPreferences,
  updateDriverPreferences,
  updateDriverHeartbeatLocation,
  getMatchedOffers,
  getPublicPassengerCardForTrip,
  getEarningsDashboard,
  getOrCreateReferralProfile,
  listReferralAttributions,
  attributeReferral,
  getReferralRewardRules,
  upsertReferralRewardRule,
  listActiveCampaigns,
  createCampaign,
  getDriverPerformance,
  getDemandSummary,
  getDriverGoals,
  setDriverGoals,
  listAnnouncements,
  markAnnouncementRead,
  createAnnouncement,
  createDriverSupportCase,
  listDriverSupportCases,
  SUPPORTED_TRIP_CATEGORIES,
  ALLOWED_PICKUP_RADII_KM,
} from '../services/driverPortalService';
import {
  confirmDriverDocumentUpload,
  adminReviewDriverDocument,
  listPendingDocumentReviews,
  authorisedAdminMarkReferralRewarded,
  evaluateReferralEligibility,
} from '../services/driverPortalIntegrity';
import {
  checkEliteDriverOnlineEligibility,
  forceOfflineIfIneligible,
} from '../services/driverOnlineEligibility';
import { assertDriverOtpSession } from '../services/driverOtpService';

function uid(req: Request): string | null {
  return (req as any).user?.uid ?? (req as any).uid ?? null;
}

async function assertDriver(driverUid: string): Promise<boolean> {
  return assertIsDriver(driverUid);
}

async function assertAdmin(adminUid: string): Promise<boolean> {
  return assertActiveAdmin(adminUid, [
    'SUPER_ADMIN',
    'OPERATIONS_ADMIN',
    'SUPPORT_ADMIN',
    'FINANCE_ADMIN',
  ]);
}

export async function getPreferences(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const preferences = await getDriverPreferences(driverUid);
    res.json({
      preferences,
      supportedTripCategories: SUPPORTED_TRIP_CATEGORIES,
      allowedPickupRadiiKm: ALLOWED_PICKUP_RADII_KM,
      radiusExplanation: 'Pickup radius is the maximum distance from your location to the passenger pickup point — not the trip length.',
    });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function putPreferences(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const preferences = await updateDriverPreferences(driverUid, req.body ?? {});
    res.json({ preferences });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

/** Throttle expensive eligibility re-checks on location-only heartbeats (quota safety). */
const eligibilityRecheckAt = new Map<string, number>();
const ELIGIBILITY_RECHECK_MS = 120_000;

export async function postHeartbeat(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const {
    latitude,
    longitude,
    isOnline,
    locationUpdatedAt,
    accuracyMeters,
    headingDegrees,
    speedMps,
    matchingLatitude,
    matchingLongitude,
  } = req.body ?? {};
  try {
    let locationWritten = false;
    if (typeof latitude === 'number' && typeof longitude === 'number') {
      const matchingOpts: { matchingLatitude?: number | null; matchingLongitude?: number | null } =
        matchingLatitude === null && matchingLongitude === null
          ? { matchingLatitude: null, matchingLongitude: null }
          : typeof matchingLatitude === 'number' && typeof matchingLongitude === 'number'
            ? { matchingLatitude, matchingLongitude }
            : {};
      await updateDriverHeartbeatLocation(driverUid, latitude, longitude, {
        locationUpdatedAt:
          typeof locationUpdatedAt === 'number' ? locationUpdatedAt : undefined,
        accuracyMeters: typeof accuracyMeters === 'number' ? accuracyMeters : undefined,
        headingDegrees: typeof headingDegrees === 'number' ? headingDegrees : undefined,
        speedMps: typeof speedMps === 'number' ? speedMps : undefined,
        ...matchingOpts,
      });
      locationWritten = true;
    }
    const userSnap = await db.collection('users').doc(driverUid).get();
    const user = userSnap.data() ?? {};

    if (typeof isOnline === 'boolean') {
      const transitioningOnline = isOnline === true && user.isOnline !== true;
      const stayingOnline = isOnline === true && user.isOnline === true;
      if (isOnline === true) {
        // OTP + full eligibility on go-online; while already online, re-check at most every 2 minutes.
        const dueForRecheck =
          transitioningOnline ||
          Date.now() - (eligibilityRecheckAt.get(driverUid) ?? 0) >= ELIGIBILITY_RECHECK_MS;
        if (dueForRecheck) {
          try {
            const { loadTrustedEmailState } = await import('../services/emailVerificationService');
            const { emailVerificationSatisfied } = await import('../services/emailVerificationPolicy');
            // Pass the authenticated request so test mock tokens resolve the same trusted email
            // state as other protected routes. Production still reads the auth store.
            const emailState = await loadTrustedEmailState(driverUid, req as AuthenticatedRequest);
            if (!emailVerificationSatisfied(emailState)) {
              res.status(403).json({
                error:
                  'Verify your email address before going online. Email verification cannot be skipped, and Elite Go will not treat an unverified mailbox as verified.',
                code: 'EMAIL_UNVERIFIED',
                emailVerificationStatus: 'PENDING',
              });
              return;
            }
          } catch (emailErr: any) {
            res.status(503).json({
              error: 'Email verification status could not be confirmed. Please try again.',
              code: 'EMAIL_VERIFICATION_UNAVAILABLE',
            });
            return;
          }
          try {
            await assertDriverOtpSession(driverUid);
          } catch (otpErr: any) {
            if (otpErr?.code === 'OTP_REQUIRED') {
              res.status(403).json({
                error: otpErr.message || 'Driver OTP verification is required before going online.',
                code: 'OTP_REQUIRED',
              });
              return;
            }
            throw otpErr;
          }
          const eligibility = await checkEliteDriverOnlineEligibility(driverUid, user);
          eligibilityRecheckAt.set(driverUid, Date.now());
          if (!eligibility.eligible) {
            await forceOfflineIfIneligible(driverUid, eligibility, {
              ...user,
              isOnline: stayingOnline || transitioningOnline,
            });
            res.status(403).json({
              error: eligibility.reasons[0]?.message || 'You cannot go online yet.',
              code: 'ONLINE_NOT_ELIGIBLE',
              reasons: eligibility.reasons,
              ...(stayingOnline ? { forcedOffline: true } : {}),
            });
            return;
          }
        }
      }
      // Location heartbeat already stamps lastHeartbeat; avoid a second write when already online with GPS.
      if (!(locationWritten && stayingOnline)) {
        await db.collection('users').doc(driverUid).set(
          { isOnline, lastHeartbeat: Date.now() },
          { merge: true }
        );
      }
      if (isOnline === true) {
        void import('../services/identityChallengeService')
          .then((m) =>
            m.maybeIssueIdentityChallenge({
              driverUid,
              trigger: 'INTERVAL',
              deviceFingerprint: req.body?.deviceFingerprint ? String(req.body.deviceFingerprint) : null,
            })
          )
          .catch(() => null);
      }
      // Only record ONLINE/OFFLINE transitions — HEARTBEAT events were 1 read + 2 writes every 20s.
      if (user.isOnline !== isOnline) {
        try {
          const { recordWorkSessionEvent } = await import('../services/driverExperienceService');
          await recordWorkSessionEvent(driverUid, isOnline ? 'ONLINE' : 'OFFLINE');
        } catch {
          /* non-blocking work-session accrual */
        }
      }
    } else if (user.isOnline === true) {
      // Location-only heartbeat: re-check eligibility at most every 2 minutes (was every heartbeat).
      const lastCheck = eligibilityRecheckAt.get(driverUid) ?? 0;
      if (Date.now() - lastCheck >= ELIGIBILITY_RECHECK_MS) {
        const eligibility = await checkEliteDriverOnlineEligibility(driverUid, user);
        eligibilityRecheckAt.set(driverUid, Date.now());
        if (!eligibility.eligible) {
          await forceOfflineIfIneligible(driverUid, eligibility, user);
          res.status(403).json({
            error: eligibility.reasons[0]?.message || 'You cannot stay online.',
            code: 'ONLINE_NOT_ELIGIBLE',
            reasons: eligibility.reasons,
            forcedOffline: true,
          });
          return;
        }
      }
      // Intentionally skip HEARTBEAT workSessionEvents (high write amplification on Spark free tier).
    }
    res.json({ ok: true, locationWritten });
  } catch (e: any) {
    const msg = String(e?.message || e || '');
    if (/RESOURCE_EXHAUSTED|Quota exceeded/i.test(msg)) {
      res.setHeader('Retry-After', '300');
      res.status(503).json({
        error: 'Firestore quota exceeded. Reduce polling and retry after reset.',
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        retryAfterSeconds: 300,
      });
      return;
    }
    res.status(400).json({ error: e.message });
  }
}

export async function getOnlineEligibility(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await checkEliteDriverOnlineEligibility(driverUid));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function postDailySafetyDeclaration(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const body = req.body ?? {};
  const parseBool = (v: unknown) => v === true || v === 'true';
  try {
    const { submitDailySafetyDeclaration } = await import('../services/dailySafetyDeclarationService');
    const result = await submitDailySafetyDeclaration(driverUid, {
      tyresSafe: parseBool(body.tyresSafe),
      brakesWorking: parseBool(body.brakesWorking),
      lightsWorking: parseBool(body.lightsWorking),
      seatbeltsWorking: parseBool(body.seatbeltsWorking),
      noDangerousDamage: parseBool(body.noDangerousDamage),
      noMechanicalWarning: parseBool(body.noMechanicalWarning),
    });
    res.status(200).json(result);
  } catch (e: any) {
    res.status(e.status || 400).json({ error: e.message, code: e.code });
  }
}

/** GET /driver/trips/:tripId/earnings — ZAR-only earnings snapshot for the assigned driver. */
export async function getTripEarnings(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const { getDriverTripEarnings } = await import('../services/payments/driverEarningsSnapshot');
    res.status(200).json(await getDriverTripEarnings(driverUid, String(req.params.tripId || '').trim()));
  } catch (e: any) {
    res.status(e.status || 400).json({ error: String(e.message || '').replace(/^[A-Z_]+: /, ''), code: e.code || 'EARNINGS_ERROR' });
  }
}

export async function getTripPassengerCard(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const tripId = String(req.params.tripId || '').trim();
  if (!tripId) {
    res.status(400).json({ error: 'tripId is required.', code: 'MISSING_TRIP_ID' });
    return;
  }
  try {
    const card = await getPublicPassengerCardForTrip(driverUid, tripId);
    res.status(200).json(card);
  } catch (e: any) {
    res.status(e.status || 400).json({
      error: e.message || 'Could not load passenger card.',
      code: e.code || 'PASSENGER_CARD_ERROR',
    });
  }
}

export async function getOffers(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const { getWorkSessionSummary, enrichOfferBreakdown } = await import('../services/driverExperienceService');
    const work = await getWorkSessionSummary(driverUid);
    if (!work.canReceiveNewOffers) {
      const preferences = await getDriverPreferences(driverUid);
      res.json({
        offers: [],
        preferences,
        matchingNote: work.blockingReason || 'New offers paused by work/rest policy.',
        workSession: work,
      });
      return;
    }
    const result = await getMatchedOffers(driverUid);
    const offers = result.offers.map((o) => ({
      ...o,
      ...enrichOfferBreakdown(o),
    }));

    // Optional server-controlled auto-accept (best single match only)
    let autoAccept: { attempted: boolean; accepted: boolean; tripId?: string; reason?: string } = {
      attempted: false,
      accepted: false,
    };
    try {
      const {
        evaluateAutoAcceptOffer,
        recordAutoAcceptDecision,
        getAutoAcceptSettings,
      } = await import('../services/driverExcellenceService');
      const settings = await getAutoAcceptSettings(driverUid);
      if (settings.enabled && !settings.paused && offers.length > 0) {
        const top = offers[0];
        const decision = await evaluateAutoAcceptOffer(driverUid, {
          tripId: top.tripId,
          tripCategory: top.tripCategory,
          pickupDistanceKm: top.pickupDistanceKm,
          estimatedDriverNetCents: top.fareBreakdown?.estimatedDriverNetCents ?? null,
        });
        autoAccept = { attempted: true, accepted: false, tripId: top.tripId, reason: decision.reason };
        await recordAutoAcceptDecision(driverUid, top.tripId, decision.accept, decision.reason);
        if (decision.accept) {
          const { acceptTripRequest } = await import('../services/tripLifecycle');
          await acceptTripRequest(top.tripId, driverUid);
          autoAccept.accepted = true;
        }
      }
    } catch (e: any) {
      autoAccept = {
        attempted: true,
        accepted: false,
        reason: e.message || 'AUTO_ACCEPT_ERROR',
      };
    }

    res.json({ ...result, offers: autoAccept.accepted ? [] : offers, workSession: work, autoAccept });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getEarnings(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getEarningsDashboard(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getReferral(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const profile = await getOrCreateReferralProfile(driverUid);
    const attributions = await listReferralAttributions(driverUid);
    const rules = await getReferralRewardRules();
    res.json({
      profile,
      attributions,
      activeRules: rules,
      note: 'Rewards are never paid automatically without an authorised rule and verified eligibility.',
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postAttributeReferral(req: Request, res: Response) {
  const newUserUid = uid(req);
  if (!newUserUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const { referralCode } = req.body ?? {};
  if (!referralCode) { res.status(400).json({ error: 'referralCode required' }); return; }
  try {
    const user = (await db.collection('users').doc(newUserUid).get()).data();
    const result = await attributeReferral({
      referralCode,
      newUserUid,
      newUserRole: user?.role ?? 'UNKNOWN',
    });
    res.json(result);
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getCampaigns(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ campaigns: await listActiveCampaigns(driverUid) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getPerformance(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getDriverPerformance(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getDemand(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getDemandSummary());
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getGoals(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getDriverGoals(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function putGoals(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ goal: await setDriverGoals(driverUid, req.body ?? {}) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getAnnouncements(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ announcements: await listAnnouncements(driverUid) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postAnnouncementRead(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const { announcementId } = req.params;
  try {
    await markAnnouncementRead(driverUid, announcementId);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function postSupportCase(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const body = { ...(req.body ?? {}) };
    if (!body.idempotencyKey && req.header('Idempotency-Key')) {
      body.idempotencyKey = req.header('Idempotency-Key');
    }
    const created = await createDriverSupportCase(driverUid, body);
    res.status(201).json({ case: created });
  } catch (e: any) {
    res.status(e.status || 400).json({ error: e.message, code: e.code });
  }
}

export async function getSafetyReportCategories(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const { listSafetyReportCategoriesPayload } = await import('../safety/safetyReportCategories');
    res.json(listSafetyReportCategoriesPayload());
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getSupportCases(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ cases: await listDriverSupportCases(driverUid) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getTripHistory(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const q = typeof req.query.q === 'string' ? req.query.q.toLowerCase() : '';
  const limitN = Math.min(Number(req.query.limit) || 40, 100);
  try {
    let query: Query = db.collection('trips').where('driverUid', '==', driverUid);
    if (status === 'COMPLETED' || status === 'CANCELLED') {
      query = query.where('status', '==', status);
    }
    const snap = await query.orderBy('updatedAt', 'desc').limit(limitN).get();
    let trips: Array<{
      tripId: string;
      status: unknown;
      pickupAddress: string;
      destinationAddress: string;
      fareEstimate: unknown;
      finalFareCents: unknown;
      commissionAmountCents: number | null;
      driverNetCents: number | null;
      paymentMethod: unknown;
      completedAt: unknown;
      cancelledAt: unknown;
      createdAt: unknown;
      receipt: unknown;
    }> = snap.docs.map((d) => {
      const t = d.data();
      return {
        tripId: d.id,
        status: t.status,
        pickupAddress: t.pickupLocation?.address ?? '',
        destinationAddress: t.destination?.address ?? '',
        fareEstimate: t.fareEstimate ?? null,
        finalFareCents: t.finalFareCents ?? null,
        commissionAmountCents: null,
        driverNetCents: null,
        paymentMethod: t.paymentMethod ?? null,
        completedAt: t.completedAt ?? null,
        cancelledAt: t.cancelledAt ?? null,
        createdAt: t.createdAt ?? null,
        receipt: t.receipt ?? null,
      };
    });
    const { driverFiguresForTrips } = await import('../services/companyTripFinancials');
    const figures = await driverFiguresForTrips(driverUid, trips.map((t) => t.tripId));
    const { driverEarningsForTrips } = await import('../services/payments/driverEarningsSnapshot');
    const earnings = await driverEarningsForTrips(driverUid, snap.docs.map((d) => ({ tripId: d.id, trip: d.data() })));
    trips = trips.map((t) => {
      const fig = figures.get(t.tripId);
      const withFigures = fig ? { ...t, ...fig } : t;
      return { ...withFigures, earnings: earnings.get(t.tripId) ?? null };
    });
    if (q) {
      trips = trips.filter(
        (t) =>
          t.pickupAddress.toLowerCase().includes(q) ||
          t.destinationAddress.toLowerCase().includes(q) ||
          t.tripId.toLowerCase().includes(q)
      );
    }
    res.json({ trips });
  } catch (e: any) {
    // Fallback without composite index (driverUid + status + updatedAt).
    // Must still attach `earnings` — the Android wallet filters on that field.
    try {
      const snap = await db.collection('trips').where('driverUid', '==', driverUid).limit(Math.max(limitN * 3, 80)).get();
      let docs = snap.docs;
      if (status === 'COMPLETED' || status === 'CANCELLED') {
        docs = docs.filter((d) => d.data().status === status);
      }
      docs = [...docs]
        .sort(
          (a, b) =>
            Number(b.data().updatedAt || b.data().completedAt || 0) -
            Number(a.data().updatedAt || a.data().completedAt || 0)
        )
        .slice(0, limitN);
      let trips: Array<Record<string, unknown>> = docs.map((d) => {
        const t = d.data();
        return {
          tripId: d.id,
          status: t.status,
          pickupAddress: t.pickupLocation?.address ?? '',
          destinationAddress: t.destination?.address ?? '',
          fareEstimate: t.fareEstimate ?? null,
          finalFareCents: t.finalFareCents ?? null,
          commissionAmountCents: null,
          driverNetCents: null,
          paymentMethod: t.paymentMethod ?? null,
          completedAt: t.completedAt ?? null,
          cancelledAt: t.cancelledAt ?? null,
          createdAt: t.createdAt ?? null,
          receipt: t.receipt ?? null,
        };
      });
      const { driverFiguresForTrips } = await import('../services/companyTripFinancials');
      const figures = await driverFiguresForTrips(
        driverUid,
        trips.map((t) => String(t.tripId))
      );
      const { driverEarningsForTrips } = await import('../services/payments/driverEarningsSnapshot');
      const earnings = await driverEarningsForTrips(
        driverUid,
        docs.map((d) => ({ tripId: d.id, trip: d.data() }))
      );
      trips = trips.map((t) => {
        const fig = figures.get(String(t.tripId));
        const withFigures = fig ? { ...t, ...fig } : t;
        return { ...withFigures, earnings: earnings.get(String(t.tripId)) ?? null };
      });
      if (q) {
        trips = trips.filter(
          (t) =>
            String(t.pickupAddress || '')
              .toLowerCase()
              .includes(q) ||
            String(t.destinationAddress || '')
              .toLowerCase()
              .includes(q) ||
            String(t.tripId || '')
              .toLowerCase()
              .includes(q)
        );
      }
      res.json({ trips });
    } catch (err: any) {
      res.status(500).json({ error: err.message || e.message });
    }
  }
}

export async function getVehicleDocuments(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const snap = await db.collection('users').doc(driverUid).get();
    if (!snap.exists) { res.status(404).json({ error: 'Not found' }); return; }
    const u = snap.data()!;
    const licence = u.licenceInfo ?? null;
    const vehicle = u.vehicleInfo ?? null;
    const review = u.documentReview ?? null;
    // Never return raw storage paths or public URLs — presence + review status only
    res.json({
      verificationStatus: u.verificationStatus ?? 'PENDING',
      accountStatus: u.accountStatus ?? u.status ?? 'ACTIVE',
      vehicle: vehicle
        ? {
            make: vehicle.make ?? null,
            model: vehicle.model ?? null,
            registrationNumber: vehicle.registrationNumber ?? null,
            year: vehicle.year ?? null,
            color: vehicle.color ?? null,
          }
        : null,
      licence: licence
        ? {
            licenceNumber: licence.licenceNumber ?? null,
            expiryDate: licence.expiryDate ?? null,
            prdpNumber: licence.prdpNumber ?? null,
            prdpExpiryDate: licence.prdpExpiryDate ?? null,
            hasLicenceDocument: !!licence.licenceDocumentPath,
            hasPrdpDocument: !!licence.prdpDocumentPath,
          }
        : null,
      documentReview: review
        ? {
            overallStatus: review.overallStatus ?? null,
            licence: review.licence
              ? { status: review.licence.status, uploadedAt: review.licence.uploadedAt }
              : null,
            prdp: review.prdp
              ? { status: review.prdp.status, uploadedAt: review.prdp.uploadedAt }
              : null,
            vehicle: review.vehicle
              ? { status: review.vehicle.status, uploadedAt: review.vehicle.uploadedAt }
              : null,
          }
        : null,
      reminders: buildExpiryReminders(licence),
      privacyNote:
        'Private document files are never exposed via this API. Upload does not approve matching eligibility.',
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postConfirmDocument(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const result = await confirmDriverDocumentUpload({
      driverUid,
      documentType: req.body?.documentType,
      storagePath: req.body?.storagePath,
      mimeType: req.body?.mimeType,
      byteSize: Number(req.body?.byteSize),
    });
    res.status(201).json(result);
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function adminListDocumentReviews(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  try {
    res.json({ reviews: await listPendingDocumentReviews() });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

const DOCUMENT_REVIEWER_ROLES = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'];

function resolveAdminDocumentPath(driver: Record<string, any>, doc?: string, path?: string): string | null {
  if (doc === 'licence') return String(driver.licenceInfo?.licenceDocumentPath || '') || null;
  if (doc === 'prdp') return String(driver.licenceInfo?.prdpDocumentPath || '') || null;
  if (doc === 'vehicle') {
    return (
      String(driver.vehicleInfo?.licenceDiscPath || driver.documentReview?.vehicle?.storagePath || '') || null
    );
  }
  const requested = String(path || '').trim();
  return requested || null;
}

export async function adminGetDocumentFile(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertActiveAdmin(adminUid, DOCUMENT_REVIEWER_ROLES))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  const driverUid = String(req.params.driverUid || '');
  try {
    const snap = await db.collection('users').doc(driverUid).get();
    if (!snap.exists) {
      res.status(404).json({ error: 'Driver not found.' });
      return;
    }
    const driver = snap.data() || {};
    const storagePath = resolveAdminDocumentPath(
      driver,
      req.query?.doc != null ? String(req.query.doc) : undefined,
      req.query?.path != null ? String(req.query.path) : undefined
    );
    const { isAllowedDriverDocumentPath } = await import('../services/registrationPolicy');
    if (!storagePath || !isAllowedDriverDocumentPath(driverUid, storagePath)) {
      res.status(400).json({ error: 'Document path is not allowed.' });
      return;
    }
    const { readDriverDocumentMedia } = await import('../services/driverDocumentMediaStore');
    const railway = await readDriverDocumentMedia(storagePath);
    if (railway) {
      const { logAdminAction } = await import('../audit/auditLogger');
      await logAdminAction(adminUid, 'DRIVER_DOCUMENT_FILE_VIEW', 'users', driverUid, {
        storagePath,
      });
      res.setHeader('Content-Type', railway.contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).send(railway.bytes);
      return;
    }
    try {
      const { admin } = await import('../config/firebase');
      const projectId = process.env.FIREBASE_PROJECT_ID;
      const bucketName = process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.appspot.com`;
      const file = admin.storage().bucket(bucketName).file(storagePath);
      const [exists] = await file.exists();
      if (!exists) {
        res.status(404).json({ error: 'Document file missing.' });
        return;
      }
      const [meta] = await file.getMetadata().catch(() => [null]);
      const [bytes] = await file.download();
      const { logAdminAction } = await import('../audit/auditLogger');
      await logAdminAction(adminUid, 'DRIVER_DOCUMENT_FILE_VIEW', 'users', driverUid, {
        storagePath,
      });
      res.setHeader(
        'Content-Type',
        (meta && typeof (meta as any).contentType === 'string' && (meta as any).contentType) ||
          'application/octet-stream'
      );
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).send(bytes);
    } catch {
      res.status(404).json({ error: 'Document file missing.' });
    }
  } catch (e: any) {
    res.status(500).json({ error: e.message || 'Could not load document.' });
  }
}

export async function adminPostDocumentReview(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertActiveAdmin(adminUid, DOCUMENT_REVIEWER_ROLES))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  const driverUid = req.params.driverUid;
  try {
    const result = await adminReviewDriverDocument({
      adminUid,
      driverUid,
      documentType: req.body?.documentType ?? 'ALL',
      decision: req.body?.decision,
      notes: req.body?.notes ?? req.body?.reason,
    });
    const approved = String(req.body?.decision || '').toUpperCase() === 'APPROVED';
    const reason = String(req.body?.notes ?? req.body?.reason ?? '').trim();
    const { dispatchDriverDocumentDecision } = await import('../services/emailDispatch');
    dispatchDriverDocumentDecision(driverUid, approved, String(req.body?.documentType ?? 'ALL'), reason);
    res.json(result);
  } catch (e: any) {
    const msg = String(e?.message ?? 'Document review failed.');
    const status = msg.startsWith('NOT_FOUND') ? 404 : msg.startsWith('FAILED_PRECONDITION') ? 409 : 400;
    res.status(status).json({ error: msg.replace(/^[A-Z_]+: /, ''), code: msg.match(/^([A-Z_]+): /)?.[1] ?? 'INVALID_ARGUMENT' });
  }
}

export async function adminPatchDriverDispatchEligibility(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertActiveAdmin(adminUid, ['SUPER_ADMIN', 'OPERATIONS_ADMIN']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  const { parseEligibilityPatch } = await import('../services/dispatchEligibility');
  let parsed: ReturnType<typeof parseEligibilityPatch>;
  try {
    parsed = parseEligibilityPatch(req.body ?? {});
  } catch (e: any) {
    res.status(400).json({ error: e.message, code: 'INVALID_ARGUMENT' });
    return;
  }
  const driverRef = db.collection('users').doc(req.params.driverUid);
  const snap = await driverRef.get();
  if (!snap.exists || snap.data()?.role !== 'DRIVER') {
    res.status(404).json({ error: 'Driver not found', code: 'NOT_FOUND' });
    return;
  }
  const before = snap.data() ?? {};
  await driverRef.set({ ...parsed.patch, dispatchEligibilityUpdatedAt: Date.now(), dispatchEligibilityUpdatedBy: adminUid }, { merge: true });
  await db.collection('admin_audit_logs').add({
    action: 'DRIVER_DISPATCH_ELIGIBILITY_UPDATED',
    adminUid,
    driverUid: req.params.driverUid,
    before: {
      femaleOnlyEligible: before.femaleOnlyEligible ?? null,
      vehicleSeatCapacity: before.vehicleSeatCapacity ?? null,
    },
    after: parsed.patch,
    reason: parsed.reason,
    timestamp: FieldValue.serverTimestamp(),
  });
  res.json({ driverUid: req.params.driverUid, ...parsed.patch });
}

export async function adminMarkReferralRewarded(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  try {
    const result = await authorisedAdminMarkReferralRewarded({
      adminUid,
      attributionId: req.body?.attributionId,
      providerReference: req.body?.providerReference,
    });
    res.json(result);
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function postEvaluateReferral(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await evaluateReferralEligibility(driverUid));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

function buildExpiryReminders(licence: any): string[] {
  if (!licence) return ['Add licence and PrDP details to stay compliant.'];
  const reminders: string[] = [];
  const now = Date.now();
  for (const [label, raw] of [
    ['Driver licence', licence.expiryDate],
    ['PrDP', licence.prdpExpiryDate],
  ] as const) {
    if (!raw || typeof raw !== 'string') continue;
    const ts = Date.parse(raw);
    if (!Number.isFinite(ts)) continue;
    const days = Math.ceil((ts - now) / 86400000);
    if (days < 0) reminders.push(`${label} appears expired — update documents.`);
    else if (days <= 30) reminders.push(`${label} expires in ${days} day(s).`);
  }
  return reminders;
}

// ── Admin ─────────────────────────────────────────────────────────────────────

export async function adminCreateCampaign(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  try {
    res.status(201).json({ campaign: await createCampaign(adminUid, req.body) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function adminCreateAnnouncement(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  try {
    res.status(201).json({ announcement: await createAnnouncement(adminUid, req.body) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function adminUpsertReferralRule(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  try {
    res.status(201).json({ rule: await upsertReferralRewardRule(adminUid, req.body) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function adminListCampaigns(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  const snap = await db.collection('driverCampaigns').orderBy('createdAt', 'desc').limit(100).get();
  res.json({ campaigns: snap.docs.map((d) => d.data()) });
}

export async function adminListAnnouncements(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  const snap = await db.collection('driverAnnouncements').orderBy('createdAt', 'desc').limit(100).get();
  res.json({ announcements: snap.docs.map((d) => d.data()) });
}

/** Trip-scoped call to passenger — masked preferred, else direct dial. */
export async function postDriverPassengerRating(req: Request, res: Response) {
  try {
    const driverUid = (req as any).uid as string;
    const { submitDriverPassengerRating } = await import('../services/driverPassengerRatingService');
    const result = await submitDriverPassengerRating(driverUid, {
      tripId: String(req.body?.tripId || ''),
      rating: Number(req.body?.rating),
      feedback: req.body?.feedback,
      improvements: req.body?.improvements,
      comment: req.body?.comment,
      otherFeedback: req.body?.otherFeedback
    });
    res.status(201).json(result);
  } catch (e: any) {
    const status = typeof e?.status === 'number' ? e.status : 400;
    res.status(status).json({ error: e?.message || 'Failed to submit rating.' });
  }
}

export async function postTripCall(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const { createDriverTripCallSession } = await import('../services/passengerPortalService');
    const result = await createDriverTripCallSession(driverUid, String(req.body?.tripId || ''));
    res.status(200).json(result);
  } catch (e: any) {
    const status = typeof e?.status === 'number' ? e.status : 400;
    res.status(status).json({ error: String(e?.message || 'Call unavailable') });
  }
}
