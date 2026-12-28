import { db } from '../config/firebase';
import { FieldValue } from '../db/firestoreCompat';

export async function logAdminAction(adminUid: string, action: string, targetCollection: string, targetId: string, details: any) {
  try {
    const auditLogRef = db.collection('admin_audit_logs').doc();
    await auditLogRef.set({
      logId: auditLogRef.id,
      adminUid,
      action,
      targetCollection,
      targetId,
      timestamp: FieldValue.serverTimestamp(),
      outcome: 'SUCCESS',
      details
    });
  } catch (err) {
    console.error('Failed to write admin audit log:', err);
  }
}
