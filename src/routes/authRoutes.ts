import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import {
  AuthError,
  changePassword,
  consumeResetToken,
  consumeVerificationToken,
  createAccount,
  createVerificationToken,
  findUserByUid,
  listSessions,
  login,
  logoutByRefreshToken,
  publicUser,
  refreshSession,
  revokeAllSessions,
  revokeSessionFamily,
  SessionContext,
  startSession,
  webBaseUrl,
} from '../auth/authService';

const router = Router();

const limiter = (windowMs: number, max: number) =>
  rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    message: { error: 'Too many requests. Please wait and try again.', code: 'RATE_LIMITED' },
  });

const loginLimiter = limiter(15 * 60_000, 60);
const registerLimiter = limiter(60 * 60_000, 20);
const refreshLimiter = limiter(60_000, 60);

function ctx(req: Request): SessionContext {
  const device = req.body?.deviceName;
  return {
    deviceName: typeof device === 'string' ? device : undefined,
    userAgent: req.headers['user-agent'],
    ip: req.ip,
  };
}

const handle =
  (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    fn(req as AuthenticatedRequest, res).catch((err) => {
      if (err instanceof AuthError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      next(err);
    });
  };

const sid = (req: AuthenticatedRequest) => String((req.user as any)?.sid || '');

router.post(
  '/register',
  registerLimiter,
  handle(async (req, res) => {
    const { email, password, displayName } = req.body || {};
    if (typeof password !== 'string') throw new AuthError(400, 'auth/invalid-password', 'Enter a password.');
    const user = await createAccount({
      email,
      password,
      displayName: typeof displayName === 'string' ? displayName.trim() : undefined,
    });
    res.status(201).json(await startSession(user, ctx(req)));
  })
);

router.post(
  '/login',
  loginLimiter,
  handle(async (req, res) => {
    res.json(await login(req.body?.email, req.body?.password, ctx(req)));
  })
);

router.post(
  '/refresh',
  refreshLimiter,
  handle(async (req, res) => {
    res.json(await refreshSession(req.body?.refreshToken, ctx(req)));
  })
);

router.post(
  '/logout',
  refreshLimiter,
  handle(async (req, res) => {
    await logoutByRefreshToken(req.body?.refreshToken);
    res.json({ ok: true });
  })
);

router.get(
  '/me',
  authenticate,
  handle(async (req, res) => {
    const user = await findUserByUid(req.uid!);
    if (!user) throw new AuthError(404, 'auth/user-not-found', 'Account not found.');
    res.json({ user: await publicUser(user), claims: user.custom_claims || {} });
  })
);

router.get(
  '/sessions',
  authenticate,
  handle(async (req, res) => {
    res.json({ sessions: await listSessions(req.uid!, sid(req)) });
  })
);

router.delete(
  '/sessions/:id',
  authenticate,
  handle(async (req, res) => {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id) || !(await revokeSessionFamily(req.uid!, id, 'USER_REVOKED'))) {
      throw new AuthError(404, 'SESSION_NOT_FOUND', 'Session not found.');
    }
    res.json({ ok: true });
  })
);

router.post(
  '/sessions/revoke-all',
  authenticate,
  handle(async (req, res) => {
    const user = await findUserByUid(req.uid!);
    if (user) await revokeAllSessions(user.id, 'USER_REVOKED_ALL');
    res.json({ ok: true });
  })
);

router.post(
  '/password/forgot',
  loginLimiter,
  handle(async (req, res) => {
    const { requestPasswordReset } = await import('../services/passwordResetService');
    try {
      res.json(await requestPasswordReset(req.body?.email));
    } catch (err: any) {
      if (err?.status) throw new AuthError(err.status, err.code || 'REQUEST_FAILED', err.message);
      throw err;
    }
  })
);

router.post(
  '/password/reset',
  loginLimiter,
  handle(async (req, res) => {
    await consumeResetToken(req.body?.token, req.body?.password);
    res.json({ ok: true, message: 'Your password has been changed. Sign in with the new password.' });
  })
);

router.post(
  '/password/change',
  authenticate,
  loginLimiter,
  handle(async (req, res) => {
    await changePassword(req.uid!, req.body?.currentPassword, req.body?.newPassword);
    const user = await findUserByUid(req.uid!);
    res.json(await startSession(user!, ctx(req)));
  })
);

router.post(
  '/email/verify/send',
  authenticate,
  registerLimiter,
  handle(async (req, res) => {
    const user = await findUserByUid(req.uid!);
    if (!user) throw new AuthError(404, 'auth/user-not-found', 'Account not found.');
    if (user.email_verified) {
      res.json({ accepted: false, deliveryStatus: 'ALREADY_VERIFIED' });
      return;
    }
    const { emailDeliveryAvailableNow } = await import('../services/emailVerificationService');
    if (!emailDeliveryAvailableNow()) {
      res.json({ accepted: false, deliveryStatus: 'UNAVAILABLE', message: 'Verification email cannot be sent right now.' });
      return;
    }
    const { enqueueEmailEvent } = await import('../services/emailEventService');
    const link = `${webBaseUrl()}/verify-email?token=${encodeURIComponent(await createVerificationToken(user))}`;
    await enqueueEmailEvent({
      type: 'EMAIL_OTP',
      to: user.email,
      uid: user.uid,
      relatedId: user.uid,
      idempotencyKey: `email-verify:${user.uid}:${Math.floor(Date.now() / 60_000)}`,
      intro: 'Confirm your Elite Go email address.',
      bodyText: `Open this link to verify your email:\n${link}`,
      bodyHtml: `<p><a href="${link}">Verify email</a></p>`,
      ctaLabel: 'Verify email',
      ctaUrl: link,
      sensitive: true,
      skipPrefs: true,
    });
    res.json({ accepted: true, deliveryStatus: 'QUEUED' });
  })
);

router.post(
  '/email/verify',
  loginLimiter,
  handle(async (req, res) => {
    await consumeVerificationToken(req.body?.token);
    res.json({ ok: true });
  })
);

/** Rolls back a just-created sign-in whose profile registration failed. */
router.post(
  '/register/abandon',
  authenticate,
  registerLimiter,
  handle(async (req, res) => {
    const user = await findUserByUid(req.uid!);
    if (!user) throw new AuthError(404, 'auth/user-not-found', 'Account not found.');
    const { getDocumentStore } = await import('../db/documentStore');
    const store = getDocumentStore();
    const owned = await Promise.all(
      ['users', 'taxi_operators', 'taxi_fleets', 'admin_users'].map((c) => store.doc(`${c}/${user.uid}`).get())
    );
    const fresh = Date.now() - new Date(user.created_at).getTime() < 30 * 60_000;
    if (!fresh || user.firebase_uid || user.staging_test_account || Object.keys(user.custom_claims || {}).length || owned.some((s) => s.exists)) {
      throw new AuthError(409, 'ACCOUNT_IN_USE', 'This account is already in use.');
    }
    await store.recursiveDelete(store.doc(`identity_private/${user.uid}`));
    const { identityAdmin } = await import('../auth/authService');
    await identityAdmin.deleteUser(user.uid);
    res.json({ ok: true });
  })
);

export default router;
