import { Request, Response, NextFunction } from 'express';
import { admin } from '../config/firebase';

export interface AuthenticatedRequest extends Request {
  user?: admin.auth.DecodedIdToken;
  uid?: string;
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
        auth_time: Math.floor(Date.now() / 1000)
      } as admin.auth.DecodedIdToken;
      req.uid = uid;
      return next();
    }

    const decodedToken = await admin.auth().verifyIdToken(token);
    req.user = decodedToken;
    req.uid = decodedToken.uid;
    next();
  } catch (error: any) {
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

    if (wrongProject) {
      res.status(401).json({
        error:
          'Unauthenticated: Wrong-project ID token rejected. ' +
          `Token audience '${tokenAud || 'unknown'}' does not match API FIREBASE_PROJECT_ID ` +
          `(expected ${expectedProject}). ` +
          'Ensure Auth emulator, Admin Dashboard, Android, and API all use the same local project ID. ' +
          message
      });
      return;
    }
    res.status(401).json({ error: `Unauthenticated: Invalid ID token. ${message}` });
    return;
  }
}
