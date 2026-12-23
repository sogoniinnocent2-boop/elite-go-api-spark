import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './auth';
import { db } from '../config/firebase';

export function isRoleAllowed(role: string | undefined | null, allowedRoles: string[]): boolean {
  if (!role || typeof role !== 'string') return false;
  if (role === 'SUPER_ADMIN' || allowedRoles.includes(role)) return true;
  // Founder oversight covers every staff gate, but not the ones reserved for SUPER_ADMIN alone.
  return role === 'FOUNDER' && allowedRoles.some((allowed) => allowed !== 'SUPER_ADMIN');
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
      if (
        String(error?.code ?? '') === '8' ||
        /RESOURCE_EXHAUSTED|Quota exceeded/i.test(String(error?.message || error || ''))
      ) {
        console.error('[authorization] Firestore quota exhausted during role lookup');
        res.setHeader('Retry-After', '300');
        res.status(503).json({
          error: 'Administrator access could not be checked: Firestore quota exceeded. Please retry later.',
          code: 'FIRESTORE_QUOTA_EXCEEDED',
          retryAfterSeconds: 300,
        });
        return;
      }
      console.error('[authorization] Internal error:', error?.message || error);
      res.status(500).json({ error: 'Internal authorization error.', code: 'AUTHORIZATION_INTERNAL' });
    }
  };
}
