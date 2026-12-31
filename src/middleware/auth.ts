import { Request, Response, NextFunction } from 'express';
import { verifyNativeToken } from '../services/nativeAuthService';
import { admin } from '../config/firebase';

export interface AuthenticatedRequest extends Request {
  user?: any;
  uid?: string;
}

export async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthenticated: Missing or invalid Authorization header.' });
    return;
  }

  const token = authHeader.split('Bearer ')[1]?.trim();
  if (!token) {
    res.status(401).json({ error: 'Unauthenticated: Missing token.' });
    return;
  }

  // 1. Enforce strict cryptographic HMAC SHA-256 verification (issuer: https://api.elitego.co.za, audience: elitego-production)
  const nativePayload = verifyNativeToken(token, 'ACCESS');
  if (nativePayload && nativePayload.uid) {
    req.uid = nativePayload.uid;
    req.user = {
      uid: nativePayload.uid,
      email: nativePayload.email,
      role: nativePayload.role,
      email_verified: nativePayload.email_verified ?? false,
    };
    return next();
  }

  // 2. Test-only mock tokens (NODE_ENV=test only)
  if (process.env.NODE_ENV === 'test' && token.startsWith('mock-token-')) {
    const uid = token.replace('mock-token-', '');
    req.user = {
      uid,
      email: `${uid}@example.com`,
      auth_time: Math.floor(Date.now() / 1000),
      email_verified: req.headers['x-mock-email-unverified'] !== '1',
      ...(typeof req.headers['x-mock-phone'] === 'string' ? { phone_number: req.headers['x-mock-phone'] } : {})
    };
    req.uid = uid;
    return next();
  }

  // 3. Fallback verification for legacy transition tokens via Firebase Admin (strictly signature verified)
  try {
    const decodedToken = await admin.auth().verifyIdToken(token);
    req.user = decodedToken;
    req.uid = decodedToken.uid;
    return next();
  } catch (err: any) {
    console.warn(`[auth] Cryptographic token verification failed: ${err?.message || err}`);
    res.status(401).json({ error: 'Unauthenticated: Cryptographic token verification failed.', code: 'INVALID_TOKEN' });
  }
}
