import crypto from 'crypto';
import { FieldValue } from '../db/firestoreCompat';
import { db, admin } from '../config/firebase';
import { executeAccountDeletionJob } from '../controllers/userController';

export type AccountDeletionRecoveryOptions = {
  enabled?: boolean;
  dryRun?: boolean;
  allowlistUids?: string[];
};

export type AccountDeletionRecoveryResult = {
  status: 'DISABLED' | 'DRY_RUN' | 'ACTIVE';
  totalCandidates: number;
  eligibleCandidateHashes: string[];
  recoveredCount: number;
  failureCount: number;
  dryRun: boolean;
};

const ABANDONED_JOB_LEASE_MS = 15 * 60 * 1000;

function recoveryEnabled(override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  return process.env.RECOVERY_WORKER_ENABLED !== 'false';
}

function recoveryDryRun(override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  return process.env.RECOVERY_WORKER_DRY_RUN === 'true';
}

/**
 * Railway replacement for the retired Cloud Function processOrphanedAccountDeletions.
 * Re-runs the real deletion job. It never marks a job COMPLETED without Auth/Firestore cleanup.
 */
export async function runOrphanedAccountDeletionsRecovery(
  overrideOptions: AccountDeletionRecoveryOptions | null = null
): Promise<AccountDeletionRecoveryResult> {
  const cutoffTimestamp = admin.firestore.Timestamp.fromMillis(Date.now() - ABANDONED_JOB_LEASE_MS);

  const authPendingSnap = await db.collection('account_deletions').where('status', '==', 'AUTH_PENDING').get();
  const inProgressSnap = await db
    .collection('account_deletions')
    .where('status', '==', 'IN_PROGRESS')
    .where('lastActiveAt', '<=', cutoffTimestamp)
    .get();

  const candidates = new Map<string, FirebaseFirestore.DocumentData>();
  authPendingSnap.docs.forEach((d) => candidates.set(d.id, d.data()));
  inProgressSnap.docs.forEach((d) => candidates.set(d.id, d.data()));

  let candidateEntries = Array.from(candidates.entries());
  const envAllowlist = process.env.RECOVERY_ALLOWLIST_UIDS
    ? process.env.RECOVERY_ALLOWLIST_UIDS.split(',').map((u) => u.trim()).filter(Boolean)
    : null;
  const allowlistUids = Array.isArray(overrideOptions?.allowlistUids)
    ? overrideOptions!.allowlistUids
    : envAllowlist;
  if (allowlistUids && allowlistUids.length > 0) {
    const allowSet = new Set(allowlistUids);
    candidateEntries = candidateEntries.filter(([uid]) => allowSet.has(uid));
  }

  const eligibleCandidateHashes = candidateEntries.map(([uid]) =>
    crypto.createHash('sha256').update(uid).digest('hex')
  );

  const isEnabled = recoveryEnabled(overrideOptions?.enabled);
  const isDryRun = recoveryDryRun(overrideOptions?.dryRun);

  if (!isEnabled) {
    return {
      status: 'DISABLED',
      totalCandidates: candidateEntries.length,
      eligibleCandidateHashes,
      recoveredCount: 0,
      failureCount: 0,
      dryRun: true,
    };
  }

  if (isDryRun) {
    return {
      status: 'DRY_RUN',
      totalCandidates: candidateEntries.length,
      eligibleCandidateHashes,
      recoveredCount: 0,
      failureCount: 0,
      dryRun: true,
    };
  }

  let recoveredCount = 0;
  let failureCount = 0;

  for (const [uid] of candidateEntries) {
    try {
      await executeAccountDeletionJob(uid);
      recoveredCount++;
    } catch (err: any) {
      failureCount++;
      await db
        .collection('account_deletions')
        .doc(uid)
        .set(
          {
            lastError: err?.message || 'Scheduled recovery error',
            failedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        )
        .catch(() => {});
    }
  }

  return {
    status: 'ACTIVE',
    totalCandidates: candidateEntries.length,
    eligibleCandidateHashes,
    recoveredCount,
    failureCount,
    dryRun: false,
  };
}
