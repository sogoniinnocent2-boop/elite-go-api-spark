import { Router, Response } from 'express';
import { AuthenticatedRequest, authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { identityRevealLimiter, sensitiveOperationLimiter } from '../middleware/rateLimiter';
import {
  IDENTITY_REVEAL_ROLES,
  IdentityError,
  adminIdentityView,
  getOwnIdentity,
  recordOwnIdentity,
  revealIdentity,
  validateOrThrow,
} from '../services/identityService';
import {
  IDENTITY_REVIEW_ROLES,
  IDENTITY_SENIOR_ROLES,
  IdentityRegistryError,
  backfillIdentityClaims,
  changeVerifiedPhone,
  claimsForUid,
  decideCase,
  listCases,
  listClaims,
  myCases,
  normalisePhoneE164,
  openRecoveryCase,
  purposeToCategory,
  releaseOrRestoreClaim,
  setClaimEnforcement,
} from '../services/identityRegistry';
import { welcomeAfterIdentity } from '../services/welcomeEmailService';

export const IDENTITY_VIEW_ROLES = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'];

/**
 * Phone evidence for registration. "Verified" ONLY when the Firebase-verified token carries a phone number
 * (provider-checked OTP). A phone typed into a form is never treated as verified.
 */
export function phoneEvidence(req: AuthenticatedRequest, bodyPhone?: unknown) {
  const tokenPhone = normalisePhoneE164((req.user as any)?.phone_number);
  const typed = normalisePhoneE164(bodyPhone);
  if (tokenPhone && (!typed || typed === tokenPhone)) return { raw: tokenPhone, verified: true };
  return { raw: typed ?? tokenPhone ?? null, verified: false };
}

function handle(fn: (req: AuthenticatedRequest, res: Response) => Promise<void>) {
  return (req: AuthenticatedRequest, res: Response) => {
    fn(req, res).catch((error) => {
      if (error instanceof IdentityRegistryError) {
        res.status(error.status).json({ error: error.message, code: error.code, nextStep: error.nextStep });
        return;
      }
      if (error instanceof IdentityError) {
        res.status(error.status).json({ error: error.message, code: error.code, fieldErrors: error.fieldErrors });
        return;
      }
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    });
  };
}

/** Mounted at /api/v1/identity */
export const identityRouter = Router();

identityRouter.post('/', authenticate, sensitiveOperationLimiter, handle(async (req, res) => {
  const result = await recordOwnIdentity(req.uid!, req.body ?? {}, { phone: phoneEvidence(req, req.body?.phone) });
  res.status(result.replayed ? 200 : 201).json(result);
  if (!result.replayed) void welcomeAfterIdentity(req.uid!, req.body?.purpose);
}));

identityRouter.get('/me', authenticate, handle(async (req, res) => {
  res.json(await getOwnIdentity(req.uid!));
}));

/** The caller's own service registrations (never anyone else's, never any identity values). */
identityRouter.get('/registrations', authenticate, handle(async (req, res) => {
  const claims = await claimsForUid(req.uid!);
  res.json({
    registrations: claims
      .filter((c) => c.state !== 'RELEASED')
      .map((c) => ({ category: c.category, state: c.state, since: c.createdAt })),
  });
}));

/**
 * Account recovery / identity dispute. Opens a case for human review. It never reveals whether an earlier
 * account exists and never returns another person's data.
 */
identityRouter.post('/recovery-requests', authenticate, sensitiveOperationLimiter, handle(async (req, res) => {
  const body = req.body ?? {};
  const purpose = String(body.purpose || '').toUpperCase();
  const category = purposeToCategory(purpose);
  if (!category) throw new IdentityError(400, 'IDENTITY_INVALID', 'Choose whether this is for Passenger, Driver or Taxi Driver.');
  const identity = validateOrThrow(body, purpose as any);
  const type = ['DISPUTE', 'PHONE_RECOVERY'].includes(String(body.type)) ? (String(body.type) as 'DISPUTE' | 'PHONE_RECOVERY') : 'RECOVERY';
  const result = await openRecoveryCase({
    uid: req.uid!,
    type,
    category,
    identity,
    phone: phoneEvidence(req, body.phone),
    explanation: body.explanation,
  });
  res.status(201).json(result);
}));

identityRouter.get('/recovery-requests', authenticate, handle(async (req, res) => {
  res.json({ cases: await myCases(req.uid!) });
}));

/**
 * Phone change. The NEW number must be verified by the identity provider on THIS sign-in (token carries it);
 * it can never be a number linked to a different person. Other sessions are revoked afterwards.
 */
identityRouter.post('/phone-change', authenticate, sensitiveOperationLimiter, handle(async (req, res) => {
  const claims = (await claimsForUid(req.uid!)).filter((c) => c.state === 'ACTIVE');
  if (!claims.length) {
    throw new IdentityRegistryError(409, 'NO_REGISTRATION', 'Complete your registration before changing your phone number.', 'NONE');
  }
  const evidence = phoneEvidence(req, req.body?.phone);
  const result = await changeVerifiedPhone({
    uid: req.uid!,
    newPhone: { raw: String(evidence.raw || ''), verified: evidence.verified },
    personId: String(claims[0].personId),
  });
  res.json(result);
}));

/** Mounted at /api/v1/admin/identity */
export const adminIdentityRouter = Router();

adminIdentityRouter.get('/:uid', authenticate, requireRole(IDENTITY_VIEW_ROLES), handle(async (req, res) => {
  res.json(await adminIdentityView(String(req.params.uid), req.uid));
}));

adminIdentityRouter.post(
  '/:key/reveal',
  authenticate,
  requireRole([...IDENTITY_REVEAL_ROLES]),
  identityRevealLimiter,
  handle(async (req, res) => {
    res.json(await revealIdentity(req.uid!, String(req.params.key), req.body?.reason));
  })
);

/**
 * Mounted at /api/v1/admin/identity-registry. Identity review is a SEPARATE permission from ordinary
 * account support: only SUPER_ADMIN and SAFETY_OFFICER. Views are masked and every access is audited.
 */
export const adminIdentityRegistryRouter = Router();
const reviewers = [...IDENTITY_REVIEW_ROLES];
const seniors = [...IDENTITY_SENIOR_ROLES];

adminIdentityRegistryRouter.get('/claims', authenticate, requireRole(reviewers), handle(async (req, res) => {
  const q = req.query as Record<string, string>;
  const claims = await listClaims(req.uid!, { state: q.state, category: q.category, ownerUid: q.ownerUid, after: q.after });
  res.json({ claims, nextAfter: claims.nextAfter });
}));

adminIdentityRegistryRouter.post('/claims/:claimRef/enforce', authenticate, requireRole(reviewers), handle(async (req, res) => {
  const state = String(req.body?.state || '');
  if (!['SUSPENDED', 'UNDER_INVESTIGATION', 'RESTRICTED_FROM_REREGISTRATION', 'TEMPORARILY_DISABLED'].includes(state)) {
    throw new IdentityRegistryError(400, 'BAD_STATE', 'Choose a valid enforcement state.');
  }
  res.json(await setClaimEnforcement(req.uid!, String(req.params.claimRef), state as any, req.body?.reason));
}));

adminIdentityRegistryRouter.post('/claims/:claimRef/release', authenticate, requireRole(seniors), handle(async (req, res) => {
  const action = req.body?.action === 'RESTORE_ACTIVE' ? 'RESTORE_ACTIVE' : 'RELEASE';
  res.json(await releaseOrRestoreClaim(req.uid!, String(req.params.claimRef), action, req.body?.reason));
}));

adminIdentityRegistryRouter.get('/cases', authenticate, requireRole(reviewers), handle(async (req, res) => {
  res.json({ cases: await listCases(req.uid!, req.query.status ? String(req.query.status) : undefined) });
}));

adminIdentityRegistryRouter.post('/cases/:caseId/decision', authenticate, requireRole(reviewers), handle(async (req, res) => {
  const decision = String(req.body?.decision || '');
  if (!['APPROVE_RECOVERY', 'REJECT', 'REQUEST_INFO'].includes(decision)) {
    throw new IdentityRegistryError(400, 'BAD_DECISION', 'Choose a valid decision.');
  }
  res.json(await decideCase(req.uid!, String(req.params.caseId), decision as any, req.body?.reason));
}));

/** Dry-run by default. Never merges accounts. */
adminIdentityRegistryRouter.post('/backfill', authenticate, requireRole(seniors), identityRevealLimiter, handle(async (req, res) => {
  res.json(
    await backfillIdentityClaims({
      dryRun: req.body?.dryRun !== false,
      pageSize: Number(req.body?.pageSize) || 200,
      startAfter: req.body?.startAfter ? String(req.body.startAfter) : null,
    })
  );
}));
