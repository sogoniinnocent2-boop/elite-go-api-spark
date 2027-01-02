import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import crypto from 'crypto';
import {
  authenticateNativeAccount,
  createNativeAccount,
  hashPassword,
  signAccessToken,
  verifyNativeToken,
} from '../services/nativeAuthService';
import {
  sendVerificationCode,
  verifyVerificationCode,
} from '../services/emailVerificationService';
import { sendEmailWithRetry } from '../services/emailService';
import { renderBrandedEmailHtml } from '../documents/emailLayout';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { db } from '../config/firebase';

export const authRouter = Router();

const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: 'Too many authentication attempts. Please try again later.', code: 'RATE_LIMITED' },
});

// POST /api/v1/auth/register
authRouter.post('/register', authRateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '').trim();
    const role = String(req.body?.role || req.body?.accountType || 'PASSENGER').trim().toUpperCase();
    const firstName = String(req.body?.firstName || '').trim();
    const surname = String(req.body?.surname || '').trim();
    const phone = String(req.body?.phone || '').trim();

    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'A valid email address is required.', code: 'INVALID_EMAIL' });
      return;
    }
    if (!password || password.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters long.', code: 'WEAK_PASSWORD' });
      return;
    }

    const account = await createNativeAccount({
      email,
      password,
      role,
      firstName,
      surname,
      phone,
    });

    const tokens = await authenticateNativeAccount(email, password);

    // Automatically send 6-digit verification code & branded welcome email via RegisterDomain SMTP
    try {
      const { sendWelcomeEmail } = await import('../services/welcomeEmailService');
      void sendVerificationCode(account.uid, req as any);
      const audience = role === 'FLEET_OWNER' ? 'FLEET_OWNER' : role === 'TAXI_DRIVER' ? 'TAXI_DRIVER' : role === 'DRIVER' ? 'DRIVER' : 'PASSENGER';
      void sendWelcomeEmail(account.uid, audience);
    } catch (err) {
      console.warn('[authRouter] sendVerificationCode/sendWelcomeEmail warning:', err);
    }

    res.status(201).json({
      success: true,
      uid: account.uid,
      email: account.email,
      role: account.role,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      emailVerified: false,
      emailVerificationStatus: 'PENDING',
      message: 'Account registered successfully. Check your email for your 6-digit verification code.',
    });
  } catch (err: any) {
    const status = typeof err?.status === 'number' ? err.status : 500;
    res.status(status).json({
      error: err?.message || 'Registration failed.',
      code: err?.code || 'REGISTRATION_FAILED',
    });
  }
});

// POST /api/v1/auth/login
authRouter.post('/login', authRateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '').trim();

    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'A valid email address is required.', code: 'INVALID_EMAIL' });
      return;
    }

    const authResult = await authenticateNativeAccount(email, password);
    res.json({
      success: true,
      ...authResult,
    });
  } catch (err: any) {
    const status = typeof err?.status === 'number' ? err.status : 401;
    res.status(status).json({
      error: err?.message || 'Invalid email or password.',
      code: err?.code || 'INVALID_CREDENTIALS',
    });
  }
});

// POST /api/v1/auth/refresh
authRouter.post('/refresh', async (req: Request, res: Response): Promise<void> => {
  try {
    const refreshToken = String(req.body?.refreshToken || '').trim();
    if (!refreshToken) {
      res.status(400).json({ error: 'refreshToken is required.', code: 'REFRESH_TOKEN_REQUIRED' });
      return;
    }

    const decoded = verifyNativeToken(refreshToken);
    if (!decoded || !decoded.uid || decoded.type !== 'REFRESH') {
      res.status(401).json({ error: 'Invalid or expired refresh token.', code: 'INVALID_REFRESH_TOKEN' });
      return;
    }

    const accessToken = signAccessToken({
      uid: decoded.uid,
      email: decoded.email,
      role: decoded.role || 'PASSENGER',
      emailVerified: decoded.email_verified === true,
    });

    res.json({
      accessToken,
      expiresIn: 3600,
    });
  } catch (err: any) {
    res.status(401).json({ error: 'Could not refresh session token.', code: 'REFRESH_FAILED' });
  }
});

// POST /api/v1/auth/verify-code
authRouter.post('/verify-code', authenticate, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const code = String(req.body?.code || '').trim();
    const result = await verifyVerificationCode(req.uid!, code, req);
    res.json(result);
  } catch (err: any) {
    const status = typeof err?.status === 'number' ? err.status : 400;
    res.status(status).json({
      error: err?.message || 'Verification failed.',
      code: err?.code || 'VERIFICATION_FAILED',
    });
  }
});

// POST /api/v1/auth/resend-code
authRouter.post('/resend-code', authenticate, authRateLimiter, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const result = await sendVerificationCode(req.uid!, req);
    res.json(result);
  } catch (err: any) {
    const status = typeof err?.status === 'number' ? err.status : 400;
    res.status(status).json({
      error: err?.message || 'Could not resend verification code.',
      code: err?.code || 'RESEND_FAILED',
    });
  }
});

// POST /api/v1/auth/password-reset/request
authRouter.post('/password-reset/request', authRateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Valid email required.', code: 'INVALID_EMAIL' });
      return;
    }

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const now = Date.now();
    const expiresAt = now + 15 * 60 * 1000;

    await db.collection('email_password_resets').doc(email).set({
      code,
      email,
      attempts: 0,
      createdAt: now,
      expiresAt,
    });

    const htmlBody = renderBrandedEmailHtml({
      category: 'SECURITY',
      heading: 'Password Reset Request',
      preheader: `Your Elite Go password reset code is ${code}`,
      bodyText:
        `You have requested to reset your Elite Go password. Use the 6-digit code below to set a new password:\n\n` +
        `RESET CODE: ${code}\n\n` +
        `This code is valid for 15 minutes. If you did not request a password reset, please secure your account or contact support@elitego.co.za.`,
    });

    void sendEmailWithRetry({
      to: email,
      subject: `Elite Go Password Reset Code: ${code}`,
      textBody: `Your Elite Go password reset code is ${code}. It expires in 15 minutes.`,
      htmlBody,
      idempotencyKey: `pwd-reset:${email}:${now}`,
      category: 'SECURITY',
    });

    res.json({
      success: true,
      message: 'Password reset code sent to your email address.',
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Password reset request failed.', code: 'RESET_REQUEST_FAILED' });
  }
});

// POST /api/v1/auth/password-reset/confirm
authRouter.post('/password-reset/confirm', authRateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const newPassword = String(req.body?.newPassword || '').trim();

    if (!email || !code || !newPassword || newPassword.length < 8) {
      res.status(400).json({ error: 'Valid email, 6-digit code, and new password (min 8 chars) required.', code: 'INVALID_INPUT' });
      return;
    }

    const ref = db.collection('email_password_resets').doc(email);
    const snap = await ref.get();
    if (!snap.exists) {
      res.status(400).json({ error: 'Password reset code expired or invalid.', code: 'CODE_EXPIRED' });
      return;
    }

    const data = snap.data() || {};
    if (Date.now() > Number(data.expiresAt || 0) || String(data.code || '') !== code) {
      res.status(400).json({ error: 'Invalid or expired reset code.', code: 'INVALID_CODE' });
      return;
    }

    const uid = `usr_${crypto.createHash('sha256').update(email).digest('hex').slice(0, 24)}`;
    const passwordHash = await hashPassword(newPassword);

    await db.collection('native_user_accounts').doc(uid).set({ passwordHash, updatedAt: Date.now() }, { merge: true });
    await ref.delete();

    res.json({
      success: true,
      message: 'Password reset successfully. You can now sign in with your new password.',
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Password reset failed.', code: 'RESET_CONFIRM_FAILED' });
  }
});
