import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './auth';
import { db } from '../config/firebase';

export function isRoleAllowed(role: string | undefined | null, allowedRoles: string[]): boolean {
  if (!role || typeof role !== 'string') return false;
  // Founder / super-admin inherit ops-level taxi admin capability.
  return allowedRoles.includes(role) || role === 'SUPER_ADMIN' || role === 'FOUNDER';
}

export function requireRole(allowedRoles: string[]) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user || !req.uid) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const uid = req.uid;
      const adminUserSnap = await db.collection('admin_users').doc(uid).get();

      if (!adminUserSnap.exists) {
        res.status(403).json({ error: 'Permission denied: Administrator profile record not found.' });
        return;
      }

      const adminData = adminUserSnap.data() || {};
      if (adminData.isActive !== true || adminData.status !== 'ACTIVE') {
        res.status(403).json({ error: 'Permission denied: Administrator account is not active.' });
        return;
      }

      // Role must come from admin_users — never fall back to JWT claims alone.
      const role = adminData.role;
      if (!role || typeof role !== 'string') {
        res.status(403).json({ error: 'Permission denied: Administrator role is missing or invalid.' });
        return;
      }

      if (!isRoleAllowed(role, allowedRoles)) {
        res.status(403).json({ error: `Permission denied: Administrator role '${role}' is not authorized for this operation.` });
        return;
      }

      next();
    } catch (error: any) {
      const msg = String(error?.message || error || '');
      if (/RESOURCE_EXHAUSTED|Quota exceeded|FIRESTORE_QUOTA/i.test(msg)) {
        console.error('[authorization] Firestore quota during role lookup');
        res.status(503).json({
          error: 'Firestore quota exceeded during authorization. Retry after quota resets.',
          code: 'FIRESTORE_QUOTA_EXCEEDED',
          paid: false,
        });
        return;
      }
      console.error('[authorization] Internal error:', error?.message || error);
      res.status(500).json({ error: 'Internal authorization error.', code: 'AUTHORIZATION_INTERNAL' });
    }
  };
}
