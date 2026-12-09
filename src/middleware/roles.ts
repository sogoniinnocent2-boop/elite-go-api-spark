import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './auth';
import { db } from '../config/firebase';
import { getCachedRole, pruneRoleCache, setCachedRole } from './roleCache';
import {
  firestoreQuotaPauseRemainingMs,
  isFirestoreQuotaPaused,
  noteFirestoreQuotaExhausted,
} from '../platform/firestoreQuotaGuard';

function isQuotaExhausted(error: unknown): boolean {
  const msg = String((error as any)?.message || error || '');
  const code = String((error as any)?.code || '');
  return (
    code === '8' ||
    code === 'RESOURCE_EXHAUSTED' ||
    /RESOURCE_EXHAUSTED|Quota exceeded/i.test(msg)
  );
}

function sendQuotaError(res: Response, context: string): void {
  const remainingMs = firestoreQuotaPauseRemainingMs();
  const retryAfterSeconds = Math.max(60, Math.ceil((remainingMs || 5 * 60_000) / 1000));
  res.setHeader('Retry-After', String(retryAfterSeconds));
  res.status(503).json({
    error: `${context}: Firestore quota exceeded. Retry after the daily free-tier reset (approx. Pacific midnight) or reduce polling. This is not a payment success.`,
    code: 'FIRESTORE_QUOTA_EXCEEDED',
    retryAfterSeconds,
    paid: false,
    collectedLive: false,
    note: 'Do not invent wallet credit or trip paid state while Firestore Spark quota is exhausted.',
  });
}

/**
 * True when uid has an active admin_users record (optionally role-scoped).
 * SUPER_ADMIN always passes when the record is active.
 */
export async function assertActiveAdmin(
  adminUid: string,
  allowedRoles?: string[]
): Promise<boolean> {
  const snap = await db.collection('admin_users').doc(adminUid).get();
  if (!snap.exists) return false;
  const data = snap.data() || {};
  if (data.isActive !== true || data.status !== 'ACTIVE') return false;
  const role = data.role;
  if (!role || typeof role !== 'string') return false;
  if (role === 'SUPER_ADMIN') return true;
  if (!allowedRoles || allowedRoles.length === 0) return true;
  return allowedRoles.includes(role);
}

export async function assertIsDriver(driverUid: string): Promise<boolean> {
  const cached = getCachedRole(driverUid);
  if (cached === 'DRIVER') return true;
  if (cached && cached !== 'DRIVER') return false;
  const snap = await db.collection('users').doc(driverUid).get();
  const role = snap.exists ? String(snap.data()?.role || '') : '';
  if (role) {
    setCachedRole(driverUid, role);
    pruneRoleCache();
  }
  return role === 'DRIVER';
}

export async function assertIsPassenger(uid: string): Promise<boolean> {
  const cached = getCachedRole(uid);
  if (cached === 'PASSENGER') return true;
  if (cached && cached !== 'PASSENGER') return false;
  const snap = await db.collection('users').doc(uid).get();
  const role = snap.exists ? String(snap.data()?.role || '') : '';
  if (role) {
    setCachedRole(uid, role);
    pruneRoleCache();
  }
  return role === 'PASSENGER';
}

/**
 * Loads passenger user doc and rejects non-passengers and suspended accounts.
 * Returns the user data for callers that need profile fields.
 */
export async function assertActivePassenger(
  uid: string
): Promise<FirebaseFirestore.DocumentData> {
  const snap = await db.collection('users').doc(uid).get();
  if (!snap.exists) {
    throw Object.assign(new Error('NOT_FOUND: Passenger profile not found.'), { status: 404 });
  }
  const user = snap.data()!;
  if (user.role !== 'PASSENGER') {
    throw Object.assign(new Error('PERMISSION_DENIED: PASSENGER role required.'), { status: 403 });
  }
  setCachedRole(uid, 'PASSENGER');
  const suspended =
    user.accountStatus === 'SUSPENDED' ||
    user.status === 'SUSPENDED' ||
    user.passengerStatus === 'SUSPENDED';
  if (suspended) {
    throw Object.assign(new Error('PERMISSION_DENIED: Passenger account is suspended.'), {
      status: 403
    });
  }
  return user;
}

/** Authenticated callers must be role DRIVER in users/{uid}. */
export function requireDriver() {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      // Avoid further Firestore burns while Spark free-tier circuit is open.
      if (isFirestoreQuotaPaused()) {
        sendQuotaError(res, 'Driver authorization');
        return;
      }
      const driverUid = req.uid || req.user?.uid;
      if (!driverUid) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      if (!(await assertIsDriver(driverUid))) {
        res.status(403).json({ error: 'Forbidden: DRIVER role required.' });
        return;
      }
      next();
    } catch (error: any) {
      if (isQuotaExhausted(error)) {
        noteFirestoreQuotaExhausted(error);
        sendQuotaError(res, 'Driver authorization');
        return;
      }
      res.status(500).json({ error: `Driver authorization error: ${error.message || ''}` });
    }
  };
}

/** Authenticated callers must be an active (non-suspended) PASSENGER. */
export function requirePassenger() {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      // Short-circuit while paused — top-up/verify must not look like payment success.
      if (isFirestoreQuotaPaused()) {
        sendQuotaError(res, 'Passenger authorization');
        return;
      }
      const uid = req.uid || req.user?.uid;
      if (!uid) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await assertActivePassenger(uid);
      next();
    } catch (error: any) {
      if (isQuotaExhausted(error)) {
        noteFirestoreQuotaExhausted(error);
        sendQuotaError(res, 'Passenger authorization');
        return;
      }
      const status = typeof error?.status === 'number' ? error.status : 403;
      const message = String(error?.message || 'Forbidden: PASSENGER role required.');
      if (message.startsWith('NOT_FOUND:')) {
        res.status(404).json({ error: message.replace(/^NOT_FOUND:\s*/, '') });
        return;
      }
      res.status(status).json({
        error: message.replace(/^PERMISSION_DENIED:\s*/, '').replace(/^NOT_FOUND:\s*/, '')
      });
    }
  };
}
