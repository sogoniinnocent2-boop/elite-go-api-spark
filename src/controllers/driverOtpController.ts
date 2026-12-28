import { Response } from 'express';
import { createHash } from 'crypto';
import { AuthenticatedRequest } from '../middleware/auth';
import {
  endOwnDriverOtpSession,
  getDriverOtpStatus,
  listOtpSecurityEvents,
  revokeDriverOtpSession,
  startDriverOtpChallenge,
  verifyDriverOtpChallenge,
  type OtpChannel,
} from '../services/driverOtpService';
import { otpDeliveryReadiness } from '../taxi/deliveryProviders';
import { classifyDeliveryStatus, deliveryWasConfirmed } from '../services/registrationPolicy';

function sendErr(res: Response, error: any) {
  const status = typeof error?.status === 'number' ? error.status : 500;
  res.status(status).json({
    error: error?.message || 'Driver OTP error.',
    code: error?.code || undefined,
  });
}

function clientMeta(req: AuthenticatedRequest) {
  const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId.slice(0, 128) : undefined;
  const deviceLabel =
    typeof req.body?.deviceLabel === 'string' ? req.body.deviceLabel.slice(0, 128) : undefined;
  const ip = req.ip || '';
  const ipHash = ip ? createHash('sha256').update(ip).digest('hex').slice(0, 24) : undefined;
  return { deviceId, deviceLabel, ipHash };
}

export async function otpStatusHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.uid || '';
    res.json(await getDriverOtpStatus(uid));
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function otpStartHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.uid || '';
    const channelRaw = String(req.body?.channel || '').toUpperCase();
    const channel =
      channelRaw === 'EMAIL' || channelRaw === 'SMS' ? (channelRaw as OtpChannel) : undefined;
    const meta = clientMeta(req);
    const result = await startDriverOtpChallenge({
      uid,
      channel,
      ...meta,
    });
    const deliveryClassification = classifyDeliveryStatus({
      status: result.deliveryStatus,
      provider: result.deliveryProvider,
    });
    res.status(201).json({
      ...result,
      deliveryClassification,
      delivered: deliveryWasConfirmed(deliveryClassification),
      deliveryMessage:
        deliveryClassification === 'SENT'
          ? 'Inbox delivery was confirmed by provider evidence.'
          : deliveryClassification === 'SMTP_ACCEPTED'
            ? 'The mail server accepted the message. SMTP acceptance is not proof of inbox delivery.'
          : deliveryClassification === 'QUEUED'
            ? 'The OTP was queued, not confirmed as delivered.'
            : deliveryClassification === 'DRY_RUN'
              ? 'The OTP was not delivered. This environment is in dry-run.'
              : deliveryClassification === 'FAILED'
                ? 'The OTP delivery failed.'
                : 'The OTP provider is unavailable. Do not wait for a code.',
    });
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function otpVerifyHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.uid || '';
    const challengeId = String(req.body?.challengeId || '');
    const code = String(req.body?.code || '');
    if (!challengeId) {
      res.status(400).json({ error: 'challengeId is required.', code: 'CHALLENGE_ID_REQUIRED' });
      return;
    }
    const meta = clientMeta(req);
    const result = await verifyDriverOtpChallenge({
      uid,
      challengeId,
      code,
      ...meta,
    });
    res.json(result);
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function otpLogoutHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await endOwnDriverOtpSession(req.uid || ''));
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function otpResendHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  // Resend = start a new challenge (supersedes prior pending).
  return otpStartHandler(req, res);
}

export async function adminOtpEventsHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.query.uid ? String(req.query.uid) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    res.json(await listOtpSecurityEvents({ uid, limit }));
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function adminOtpRevokeHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const adminUid = req.uid || '';
    const targetUid = String(req.params.uid || '');
    const reason = String(req.body?.reason || '');
    res.json(await revokeDriverOtpSession({ adminUid, targetUid, reason }));
  } catch (error: any) {
    sendErr(res, error);
  }
}

/** Admin OTP delivery readiness — never exposes OTP values or credentials. */
export async function adminOtpReadinessHandler(_req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(otpDeliveryReadiness());
  } catch (error: any) {
    sendErr(res, error);
  }
}
