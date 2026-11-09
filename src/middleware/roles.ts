import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './auth';
import { db } from '../config/firebase';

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
  const snap = await db.collection('users').doc(driverUid).get();
  return snap.exists && snap.data()?.role === 'DRIVER';
}

export async function assertIsPassenger(uid: string): Promise<boolean> {
  const snap = await db.collection('users').doc(uid).get();
  return snap.exists && snap.data()?.role === 'PASSENGER';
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
      res.status(500).json({ error: `Driver authorization error: ${error.message || ''}` });
    }
  };
}

/** Authenticated callers must be an active (non-suspended) PASSENGER. */
export function requirePassenger() {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const uid = req.uid || req.user?.uid;
      if (!uid) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await assertActivePassenger(uid);
      next();
    } catch (error: any) {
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
