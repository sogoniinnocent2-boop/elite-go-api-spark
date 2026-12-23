import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { db, admin } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import crypto from 'crypto';
import { markClaimsForDeletion, userIsUnderEnforcement } from '../services/identityRegistry';

async function executeAccountDeletionJob(uid: string, existingWorkerToken: string | null = null, existingFencingVersion: number | null = null) {
  const auditRef = db.collection('account_deletions').doc(uid);
  const auditLogRef = db.collection('account_deletion_audit_logs').doc(uid);
  const ABANDONED_JOB_LEASE_MS = 15 * 60 * 1000; // 15 minutes lease
  const workerToken = existingWorkerToken || crypto.randomBytes(16).toString('hex');

  let leaseResult: any;
  try {
    leaseResult = await db.runTransaction(async (transaction) => {
      const auditSnap = await transaction.get(auditRef);
      if (auditSnap.exists) {
        const data = auditSnap.data()!;
        if (data.status === 'COMPLETED') {
          return { action: 'ALREADY_COMPLETED' };
        }

        if (existingWorkerToken && data.workerToken === existingWorkerToken && data.fencingVersion === existingFencingVersion) {
          return {
            action: data.status === 'AUTH_PENDING' ? 'RESUME_AUTH_PENDING' : 'PROCEED_CLEANUP',
            workerToken: existingWorkerToken,
            fencingVersion: existingFencingVersion
          };
        }

        if (data.status === 'AUTH_PENDING') {
          const newVersion = (data.fencingVersion || 0) + 1;
          transaction.set(auditRef, {
            status: 'IN_PROGRESS',
            workerToken,
            fencingVersion: newVersion,
            resumedAt: FieldValue.serverTimestamp(),
            lastActiveAt: FieldValue.serverTimestamp()
          }, { merge: true });
          return { action: 'RESUME_AUTH_PENDING', workerToken, fencingVersion: newVersion };
        }

        if (data.status === 'IN_PROGRESS') {
          const activeAnchor = data.lastActiveAt || data.startedAt;
          const activeTime = activeAnchor && typeof activeAnchor.toMillis === 'function' ? activeAnchor.toMillis() : (activeAnchor || 0);
          const ageMs = Date.now() - activeTime;
          if (activeTime > 0 && ageMs < ABANDONED_JOB_LEASE_MS && data.workerToken !== existingWorkerToken) {
            throw new Error('ABORTED: A deletion request for this account is already in progress.');
          }
          const newVersion = (data.fencingVersion || 0) + 1;
          transaction.set(auditRef, {
            status: 'IN_PROGRESS',
            workerToken,
            fencingVersion: newVersion,
            takenOverAt: FieldValue.serverTimestamp(),
            lastActiveAt: FieldValue.serverTimestamp()
          }, { merge: true });
          return { action: 'PROCEED_CLEANUP', workerToken, fencingVersion: newVersion };
        }
      }

      const newVersion = 1;
      transaction.set(auditRef, {
        status: 'IN_PROGRESS',
        workerToken,
        fencingVersion: newVersion,
        startedAt: FieldValue.serverTimestamp(),
        lastActiveAt: FieldValue.serverTimestamp(),
        reason: 'Passenger requested account deletion under POPIA'
      }, { merge: true });

      return { action: 'PROCEED_CLEANUP', workerToken, fencingVersion: newVersion };
    });

    if (leaseResult.action === 'ALREADY_COMPLETED') {
      return { success: true, message: 'Account already deleted.' };
    }
  } catch (err: any) {
    if (err.message && err.message.startsWith('ABORTED')) {
      throw new Error(err.message.replace('ABORTED: ', ''));
    }
    throw err;
  }

  const activeToken = leaseResult.workerToken;
  const activeVersion = leaseResult.fencingVersion;

  try {
    if (leaseResult.action === 'PROCEED_CLEANUP' || leaseResult.action === 'RESUME_AUTH_PENDING') {
      let needsFirestoreCleanup = (leaseResult.action === 'PROCEED_CLEANUP');
      if (leaseResult.action === 'RESUME_AUTH_PENDING') {
        const checkSnap = await auditRef.get();
        if (checkSnap.exists && checkSnap.data()!.status === 'AUTH_PENDING') {
          needsFirestoreCleanup = false;
        }
      }

      if (needsFirestoreCleanup) {
        async function processPageTransactionally(queryRef: any, actionType: string, updateData: any = null) {
          let lastDoc = null;
          while (true) {
            let q = queryRef.orderBy(admin.firestore.FieldPath.documentId()).limit(400);
            if (lastDoc) q = q.startAfter(lastDoc);
            const snap = await q.get();
            if (snap.empty) break;

            await db.runTransaction(async (transaction) => {
              const auditSnap = await transaction.get(auditRef);
              if (!auditSnap.exists) {
                throw new Error('Deletion job record missing.');
              }
              const data = auditSnap.data()!;
              if (data.status === 'COMPLETED' || data.workerToken !== activeToken || data.fencingVersion !== activeVersion) {
                throw new Error('Worker lease lost or superseded by another process.');
              }

              for (const doc of snap.docs) {
                if (actionType === 'delete') {
                  transaction.delete(doc.ref);
                } else if (actionType === 'update') {
                  transaction.update(doc.ref, updateData);
                }
              }

              transaction.update(auditRef, {
                lastActiveAt: FieldValue.serverTimestamp()
              });
            });

            lastDoc = snap.docs[snap.docs.length - 1];
            if (snap.docs.length < 400) break;
          }
        }

        // Identity uniqueness SURVIVES deletion: claims are kept (pseudonymous) and enforcement states are preserved.
        const preDeleteUser = await db.collection('users').doc(uid).get();
        const wasUnderEnforcement = userIsUnderEnforcement(preDeleteUser.data());
        await markClaimsForDeletion(uid, 'DELETION_IN_PROGRESS', wasUnderEnforcement);
        await processPageTransactionally(db.collection('users').doc(uid).collection('emergencyContacts'), 'delete');
        await processPageTransactionally(db.collection('users').doc(uid).collection('savedPlaces'), 'delete');
        await processPageTransactionally(db.collection('trips').where('passengerUid', '==', uid), 'update', { passengerUid: 'DELETED_USER_ANONYMIZED' });
        await processPageTransactionally(db.collection('safety_incidents').where('passengerUid', '==', uid), 'update', { passengerUid: 'DELETED_USER_ANONYMIZED' });

        const userRef = db.collection('users').doc(uid);
        await db.runTransaction(async (transaction) => {
          const auditSnap = await transaction.get(auditRef);
          const data = auditSnap.data()!;
          if (!auditSnap.exists || data.workerToken !== activeToken || data.fencingVersion !== activeVersion) {
            throw new Error('Worker lease lost before profile deletion.');
          }
          const userSnap = await transaction.get(userRef);
          if (userSnap.exists) {
            transaction.delete(userRef);
          }
          transaction.set(auditRef, {
            status: 'AUTH_PENDING',
            cleanedAt: FieldValue.serverTimestamp(),
            lastActiveAt: FieldValue.serverTimestamp()
          }, { merge: true });
        });
        // POPIA minimisation: the raw identity record goes; only the pseudonymous claim (HMAC token) stays.
        await markClaimsForDeletion(uid, 'DELETED', wasUnderEnforcement);
        await db.collection('identity_private').doc(uid).delete();
      }
    }

    await db.runTransaction(async (transaction) => {
      const auditSnap = await transaction.get(auditRef);
      const data = auditSnap.data()!;
      if (!auditSnap.exists || data.workerToken !== activeToken || data.fencingVersion !== activeVersion) {
        throw new Error('Worker lease lost before Auth user deletion.');
      }
    });

    try {
      await admin.auth().deleteUser(uid);
    } catch (authError: any) {
      if (authError.code !== 'auth/user-not-found' && authError.code !== 'auth/user-not-found/') {
        throw authError;
      }
    }

    let auditSuccess = false;
    let retryCount = 0;
    const now = FieldValue.serverTimestamp();

    while (!auditSuccess && retryCount < 3) {
      try {
        await db.runTransaction(async (transaction) => {
          const auditSnap = await transaction.get(auditRef);
          const logSnap = await transaction.get(auditLogRef);
          const data = auditSnap.data()!;
          if (!auditSnap.exists || data.workerToken !== activeToken || data.fencingVersion !== activeVersion) {
            throw new Error('Worker lease lost during finalisation.');
          }
          if (data.status === 'COMPLETED') {
            auditSuccess = true;
            return;
          }

          transaction.set(auditRef, {
            status: 'COMPLETED',
            completedAt: now,
            lastActiveAt: now
          }, { merge: true });

          if (!logSnap.exists) {
            transaction.set(auditLogRef, {
              uidHash: crypto.createHash('sha256').update(uid).digest('hex'),
              event: 'ACCOUNT_DELETED',
              timestamp: now,
              status: 'COMPLETED'
            });
          }
        });
        auditSuccess = true;
      } catch (err) {
        retryCount++;
        if (retryCount >= 3) throw err;
        await new Promise(res => setTimeout(res, 500 * retryCount));
      }
    }

    return { success: true, message: 'Account successfully deleted.' };
  } catch (error: any) {
    await auditRef.set({
      status: 'AUTH_PENDING',
      lastError: error.message || 'Unknown error',
      failedAt: FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {});

    throw error;
  }
}

export async function requestAccountDeletion(req: AuthenticatedRequest, res: Response): Promise<void> {
  const uid = req.uid!;
  const authTime = req.user?.auth_time;
  const nowSec = Date.now() / 1000;
  const MAX_AUTH_AGE_SEC = 300; // 5 minutes

  if (
    typeof authTime !== 'number' ||
    isNaN(authTime) ||
    authTime <= 0 ||
    authTime > nowSec ||
    (nowSec - authTime) > MAX_AUTH_AGE_SEC
  ) {
    res.status(400).json({ error: 'Recent authentication required (within the last 5 minutes). Please re-authenticate before deleting your account.' });
    return;
  }

  try {
    const result = await executeAccountDeletionJob(uid);
    res.status(200).json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to process account deletion.' });
  }
}
