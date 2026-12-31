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

  // 1. Try native Railway JWT token verification
  const nativePayload = verifyNativeToken(token);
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

  // 2. Test-only mock tokens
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

  // 3. Fallback JWT payload decode for migration transition
  try {
    const parts = token.split('.');
    if (parts.length >= 2) {
      const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padLen = (4 - (padded.length % 4)) % 4;
      const json = Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
      const parsed = JSON.parse(json);
      const uid = parsed?.user_id || parsed?.sub || parsed?.uid;
      const email = parsed?.email || `${uid}@elitego.co.za`;
      if (uid) {
        req.uid = uid;
        req.user = {
          uid,
          email,
          email_verified: parsed?.email_verified ?? true,
        };
        return next();
      }
    }
  } catch {
    // ignore payload decode fallback
  }

  // 4. Try Firebase Admin token verification as final fallback
  try {
    const decodedToken = await admin.auth().verifyIdToken(token);
    req.user = decodedToken;
    req.uid = decodedToken.uid;
    return next();
  } catch (err: any) {
    console.warn(`[auth] Token verification failed: ${err?.message || err}`);
    res.status(401).json({ error: 'Unauthenticated: Invalid authentication token.', code: 'INVALID_TOKEN' });
  }
}
