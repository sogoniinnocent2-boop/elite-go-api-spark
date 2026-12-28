import { Request, Response, NextFunction } from 'express';
import { admin } from '../config/firebase';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { isPostgresBackend } from '../db/backendMode';

export interface AuthenticatedRequest extends Request {
  user?: DecodedIdToken;
  uid?: string;
}

// Lookups and session cleanup only. None of these create bookings, trips or payments.
const FIXTURE_WRITES = new Set([
  '/api/v1/data/get',
  '/api/v1/data/query',
  '/api/v1/auth/sessions/revoke-all',
  '/api/v1/auth/otp/logout',
  '/api/v1/maps/places/search',
  '/api/v1/maps/geocode/search',
  '/api/v1/maps/geocode/reverse',
  '/api/v1/maps/geocode/lookup',
  '/api/v1/maps/route/driving',
  '/api/v1/passenger/fare-quote',
  '/api/v1/growth/passenger/promo-preview',
]);

function fixtureRequestAllowed(req: Request): boolean {
  const path = req.originalUrl.split('?')[0];
  // Test accounts never open other people's identity evidence.
  if (/\/admin\/.*\/file\/?$/.test(path) || path.includes('/identity-challenges/')) return false;
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return true;
  return FIXTURE_WRITES.has(path) || (req.method === 'DELETE' && path.startsWith('/api/v1/auth/sessions/'));
}

export async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthenticated: Missing or invalid Authorization header.' });
    return;
  }

  const token = authHeader.split('Bearer ')[1];
  try {
    // If running tests or emulator with special test tokens
    if (process.env.NODE_ENV === 'test' && token.startsWith('mock-token-')) {
      const uid = token.replace('mock-token-', '');
      req.user = {
        uid,
        email: `${uid}@example.com`,
        auth_time: Math.floor(Date.now() / 1000),
        // Test-only default: existing suites simulate a verified mailbox. Unverified cases set x-mock-email-unverified.
        email_verified: req.headers['x-mock-email-unverified'] !== '1',
      } as DecodedIdToken;
      req.uid = uid;
      return next();
    }

    const decodedToken = await admin.auth().verifyIdToken(token);
    if ((decodedToken as any).staging_test_account === true && !fixtureRequestAllowed(req)) {
      res.status(403).json({
        error: 'Staging test accounts can explore dashboards only. Bookings, trips, payments and changes are disabled.',
        code: 'STAGING_TEST_READ_ONLY',
      });
      return;
    }
    req.user = decodedToken;
    req.uid = decodedToken.uid;
    next();
  } catch (error: any) {
    if (isPostgresBackend()) {
      const code = String(error?.code || '');
      if (code === 'auth/id-token-expired') {
        res.status(401).json({ error: 'Your session needs to be refreshed.', code: 'TOKEN_EXPIRED' });
      } else if (code === 'auth/id-token-revoked' || code === 'auth/user-disabled') {
        res.status(401).json({ error: 'Your session has ended. Please sign in again.', code: 'SESSION_REVOKED' });
      } else if (code.startsWith('auth/')) {
        res.status(401).json({ error: 'Unauthenticated: Invalid access token.', code: 'INVALID_ID_TOKEN' });
      } else {
        console.error('[auth] Session verification failed:', error?.message || 'unknown');
        res.status(503).json({ error: 'Sign-in could not be checked right now. Try again.', code: 'AUTH_UNAVAILABLE' });
      }
      return;
    }
    const message = error?.message || '';
    const expectedProject =
      process.env.FIREBASE_PROJECT_ID || 'szengo-3c533';

    // Decode JWT payload without verification so wrong-project tokens are
    // reported clearly even when signature/format verification fails first.
    let tokenAud: string | undefined;
    try {
      const parts = token.split('.');
      if (parts.length >= 2) {
        const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padLen = (4 - (padded.length % 4)) % 4;
        const json = Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
        tokenAud = JSON.parse(json)?.aud;
      }
    } catch {
      // ignore malformed payload decode
    }

    const wrongProject =
      (typeof tokenAud === 'string' && tokenAud.length > 0 && tokenAud !== expectedProject) ||
      /incorrect "aud" \(audience\) claim/i.test(message) ||
      /Firebase ID token has incorrect "aud"/i.test(message);

    // Do not echo Firebase verifier strings or raw token audience to clients (info leakage).
    // Emulator/pilot diagnostics stay in server logs only.
    if (wrongProject) {
      console.warn(
        `[auth] Wrong-project ID token rejected: tokenAud=${tokenAud || 'unknown'} expected=${expectedProject} detail=${message}`
      );
      res.status(401).json({
        error:
          'Unauthenticated: Wrong-project ID token rejected. ' +
          'Ensure Auth, Android, Admin, and API use the same Firebase project ID.',
        code: 'WRONG_PROJECT_TOKEN',
      });
      return;
    }
    const code = String(error?.code || '');
    if (
      code === 'auth/id-token-revoked' ||
      code === 'auth/user-disabled' ||
      code === 'auth/user-not-found'
    ) {
      console.warn(`[auth] Session ended: ${code}`);
      res.status(401).json({
        error: 'Your session has ended. Please sign in again.',
        code: 'SESSION_REVOKED',
      });
      return;
    }
    console.warn(`[auth] Invalid ID token: ${message}`);
    res.status(401).json({ error: 'Unauthenticated: Invalid ID token.', code: 'INVALID_ID_TOKEN' });
    return;
  }
}
