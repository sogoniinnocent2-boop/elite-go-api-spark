import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import {
  createIdentityChallengeAppeal,
  decideIdentityChallenge,
  getDriverIdentityChallengeState,
  getIdentityChallengeEvidenceForAdmin,
  listIdentityChallengeAppeals,
  listIdentityChallenges,
  maybeIssueIdentityChallenge,
  submitIdentityChallengeSelfie,
  IDENTITY_CHALLENGES,
  type IdentityChallengeTrigger,
} from '../services/identityChallengeService';
import { db } from '../config/firebase';
import {
  readIdentityShieldMediaByToken,
  storeIdentityShieldSelfie,
} from '../services/identityShieldMediaStore';

function sendErr(res: Response, error: any) {
  const status = error?.status || 500;
  res.status(status).json({
    error: error?.message || 'Identity Shield challenge error.',
    code: error?.code || undefined,
  });
}

const TRIGGERS: IdentityChallengeTrigger[] = [
  'RANDOM_ONLINE',
  'DEVICE_CHANGE',
  'SUSPICIOUS_ACTIVITY',
  'INTERVAL',
  'PRE_TRIP',
  'REPEATED_FAILURES',
];

export async function identityChallengeStatusHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const driverUid = req.uid || '';
    const state = await getDriverIdentityChallengeState(driverUid);
    res.json({
      challenge: state.challenge,
      hasActiveTrip: state.hasActiveTrip,
      blockReason: state.blockReason,
      restriction: state.restriction,
      cancelActiveTrip: false,
    });
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function identityChallengeMaybeIssueHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const driverUid = req.uid || '';
    const rawTrigger = String(req.body?.trigger || 'INTERVAL').toUpperCase();
    const trigger = (TRIGGERS.includes(rawTrigger as IdentityChallengeTrigger)
      ? rawTrigger
      : 'INTERVAL') as IdentityChallengeTrigger;
    const result = await maybeIssueIdentityChallenge({
      driverUid,
      trigger,
      deviceFingerprint: req.body?.deviceFingerprint ? String(req.body.deviceFingerprint) : null,
    });
    res.json(result);
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function identityChallengeSelfieUploadHandler(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const driverUid = req.uid || '';
    const challengeId = String(req.params.challengeId || '');
    if (!challengeId) {
      res.status(400).json({ error: 'challengeId is required.', code: 'CHALLENGE_REQUIRED' });
      return;
    }
    const snap = await db.collection(IDENTITY_CHALLENGES).doc(challengeId).get();
    if (!snap.exists) {
      res.status(404).json({ error: 'Challenge not found.', code: 'NOT_FOUND' });
      return;
    }
    const row = snap.data() || {};
    if (String(row.driverUid || '') !== driverUid) {
      res.status(403).json({ error: 'Challenge does not belong to this driver.', code: 'FORBIDDEN' });
      return;
    }
    const status = String(row.status || '');
    if (!['PENDING', 'RETRY_REQUIRED', 'FAILED'].includes(status)) {
      res.status(409).json({
        error: `Challenge is not open for selfie upload (status=${status}).`,
        code: 'NOT_OPEN',
      });
      return;
    }
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const stored = await storeIdentityShieldSelfie({
      driverUid,
      challengeId,
      bytes,
      contentTypeHint: req.headers['content-type'] ? String(req.headers['content-type']) : null,
    });
    res.status(201).json(stored);
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function identityShieldMediaHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const media = await readIdentityShieldMediaByToken(String(req.params.token || ''));
    if (!media) {
      res.status(404).json({ error: 'Evidence link is invalid or expired.' });
      return;
    }
    res.setHeader('Content-Type', media.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).send(media.bytes);
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function identityChallengeSubmitHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const driverUid = req.uid || '';
    const challengeId = String(req.params.challengeId || '');
    const row = await submitIdentityChallengeSelfie({
      driverUid,
      challengeId,
      selfiePath: String(req.body?.selfiePath || ''),
      captureSource: req.body?.captureSource != null ? String(req.body.captureSource) : null,
    });
    res.json({ challenge: row });
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function identityChallengeAppealHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const driverUid = req.uid || '';
    const fromParams = req.params.challengeId ? String(req.params.challengeId) : '';
    const fromBody = req.body?.challengeId ? String(req.body.challengeId) : '';
    const row = await createIdentityChallengeAppeal({
      driverUid,
      challengeId: fromParams || fromBody || undefined,
      message: String(req.body?.message || ''),
    });
    res.status(201).json(row);
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function adminListIdentityChallengesHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(
      await listIdentityChallenges({
        status: req.query.status ? String(req.query.status) : undefined,
        driverUid: req.query.driverUid ? String(req.query.driverUid) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 80,
      })
    );
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function adminDecideIdentityChallengeHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const adminUid = req.uid || '';
    const challengeId = String(req.params.challengeId || '');
    const decision = String(req.body?.decision || '').toUpperCase();
    const allowed = ['VERIFIED', 'FAILED', 'RETRY_REQUIRED', 'REVIEW_REQUIRED'];
    if (!allowed.includes(decision)) {
      res.status(400).json({ error: `decision must be one of ${allowed.join(', ')}` });
      return;
    }
    const result = await decideIdentityChallenge({
      adminUid,
      challengeId,
      decision: decision as any,
      reason: String(req.body?.reason || ''),
    });
    res.json(result);
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function adminListIdentityChallengeAppealsHandler(
  _req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    res.json(await listIdentityChallengeAppeals(50));
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function adminIdentityChallengeEvidenceHandler(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const adminUid = req.uid || '';
    const challengeId = String(req.params.challengeId || '');
    const ttlRaw = req.query.ttlSeconds != null ? Number(req.query.ttlSeconds) : undefined;
    const result = await getIdentityChallengeEvidenceForAdmin({
      adminUid,
      challengeId,
      ttlSeconds: Number.isFinite(ttlRaw) ? ttlRaw : undefined,
    });
    res.json(result);
  } catch (error: any) {
    sendErr(res, error);
  }
}
