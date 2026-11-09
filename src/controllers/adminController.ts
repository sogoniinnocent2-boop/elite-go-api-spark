import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { db, admin } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { logAdminAction } from '../audit/auditLogger';
import crypto from 'crypto';
import { assertDriverReadyForApproval } from '../services/eliteScanService';

export async function approveDriverApplication(req: AuthenticatedRequest, res: Response): Promise<void> {
  const adminUid = req.uid!;
  const { driverUid } = req.params;
  const force = Boolean(req.body?.forceLegacyApproval);

  const trimmedDriverUid = driverUid ? driverUid.trim() : '';
  if (!trimmedDriverUid) {
    res.status(400).json({ error: 'Valid target driverUid is required.' });
    return;
  }

  if (adminUid === trimmedDriverUid) {
    res.status(403).json({ error: 'Self-approval is strictly prohibited.' });
    return;
  }

  const driverRef = db.collection('users').doc(trimmedDriverUid);
  const driverSnap = await driverRef.get();

  if (!driverSnap.exists) {
    res.status(404).json({ error: 'Target driver profile not found.' });
    return;
  }

  const driverData = driverSnap.data()!;
  if (driverData.role !== 'DRIVER') {
    res.status(400).json({ error: 'Target user is not registered as a driver.' });
    return;
  }

  // Soft gate for Elite Scan / identity — legacy accounts without scan can be force-approved with audit.
  const block = await assertDriverReadyForApproval(trimmedDriverUid);
  if (block && !force) {
    const legacy = String(driverData.complianceLegacyStatus || '');
    if (legacy === 'LEGACY_REVIEW_REQUIRED' || !driverData.vehicleInfo?.eliteScanStatus) {
      res.status(409).json({
        error: block,
        hint: 'Set forceLegacyApproval=true only for pre-Elite-Scan accounts after manual review. New applications must complete Elite Scan first.',
        legacy: true,
      });
      return;
    }
    res.status(409).json({ error: block });
    return;
  }

  const now = FieldValue.serverTimestamp();

  await db.runTransaction(async (transaction) => {
    transaction.update(driverRef, {
      verificationStatus: 'APPROVED',
      identityVerificationStatus: 'APPROVED',
      rejectionReason: FieldValue.delete(),
      updatedAt: now
    });
  });

  await logAdminAction(adminUid, 'DRIVER_APPROVED', 'users', trimmedDriverUid, {
    verificationStatus: 'APPROVED',
    forceLegacyApproval: force || false,
    gateBypassReason: force ? block : null,
  });

  res.status(200).json({ success: true, verificationStatus: 'APPROVED', driverUid: trimmedDriverUid });
}

export async function rejectDriverApplication(req: AuthenticatedRequest, res: Response): Promise<void> {
  const adminUid = req.uid!;
  const { driverUid } = req.params;
  const { rejectionReason } = req.body;

  const trimmedDriverUid = driverUid ? driverUid.trim() : '';
  const trimmedReason = rejectionReason ? rejectionReason.trim() : '';

  if (!trimmedDriverUid) {
    res.status(400).json({ error: 'Valid target driverUid is required.' });
    return;
  }
  if (!trimmedReason) {
    res.status(400).json({ error: 'Valid rejection reason is required.' });
    return;
  }

  if (adminUid === trimmedDriverUid) {
    res.status(403).json({ error: 'Self-rejection is strictly prohibited.' });
    return;
  }

  const driverRef = db.collection('users').doc(trimmedDriverUid);
  const driverSnap = await driverRef.get();

  if (!driverSnap.exists) {
    res.status(404).json({ error: 'Target driver profile not found.' });
    return;
  }

  const driverData = driverSnap.data()!;
  if (driverData.role !== 'DRIVER') {
    res.status(400).json({ error: 'Target user is not registered as a driver.' });
    return;
  }

  const now = FieldValue.serverTimestamp();

  await db.runTransaction(async (transaction) => {
    transaction.update(driverRef, {
      verificationStatus: 'REJECTED',
      rejectionReason: trimmedReason,
      updatedAt: now
    });
  });

  await logAdminAction(adminUid, 'DRIVER_REJECTED', 'users', trimmedDriverUid, { rejectionReason: trimmedReason });

  res.status(200).json({ success: true, verificationStatus: 'REJECTED', driverUid: trimmedDriverUid });
}

export async function updatePassengerStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
  const adminUid = req.uid!;
  const { passengerUid } = req.params;
  const { newStatus } = req.body;

  const trimmedUid = passengerUid ? passengerUid.trim() : '';
  if (!trimmedUid) {
    res.status(400).json({ error: 'Valid passengerUid is required.' });
    return;
  }
  if (!newStatus || !['ACTIVE', 'SUSPENDED'].includes(newStatus)) {
    res.status(400).json({ error: "Status must be 'ACTIVE' or 'SUSPENDED'." });
    return;
  }

  if (adminUid === trimmedUid) {
    res.status(403).json({ error: 'Self-suspension or status modification is prohibited.' });
    return;
  }

  const userRef = db.collection('users').doc(trimmedUid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) {
    res.status(404).json({ error: 'Target passenger user profile not found.' });
    return;
  }

  const userData = userSnap.data()!;
  if (userData.role !== 'PASSENGER') {
    res.status(400).json({ error: 'Target user is not a passenger.' });
    return;
  }

  const now = FieldValue.serverTimestamp();

  await db.runTransaction(async (transaction) => {
    transaction.update(userRef, {
      status: newStatus,
      updatedAt: now
    });
  });

  await logAdminAction(adminUid, `UPDATE_PASSENGER_STATUS_${newStatus}`, 'users', trimmedUid, { status: newStatus });

  res.status(200).json({ success: true, passengerUid: trimmedUid, status: newStatus });
}

export async function listAdminStaff(req: AuthenticatedRequest, res: Response): Promise<void> {
  const callerSnap = await db.collection('admin_users').doc(req.uid!).get();
  const callerRole = String(callerSnap.data()?.role || '');
  const founder = callerRole === 'SUPER_ADMIN' || callerRole === 'FOUNDER';

  const staffSnap = await db.collection('admin_users').get();
  const staff = staffSnap.docs.map((staffDoc) => {
    const data = staffDoc.data();
    if (founder) return { uid: staffDoc.id, ...data };
    const hiddenFounder = data.role === 'SUPER_ADMIN' || data.role === 'FOUNDER';
    return {
      uid: staffDoc.id,
      email: hiddenFounder ? 'Founder account' : data.email,
      role: hiddenFounder ? 'FOUNDER' : data.role,
      status: data.status,
      isActive: data.isActive === true
    };
  });

  const auditSnap = await db.collection('admin_audit_logs').orderBy('timestamp', 'desc').limit(100).get();
  const financialAction = /COMMISSION|WITHDRAWAL|SETTLEMENT|PAYOUT|FINANCIAL|WALLET|PROFIT|EXPENSE/i;
  const auditLogs = auditSnap.docs
    .map((logDoc) => ({ logId: logDoc.id, ...logDoc.data() }))
    .filter((log) => founder || !financialAction.test(String((log as { action?: string }).action || '')));

  res.status(200).json({ staff, auditLogs });
}

export async function updateSupportCaseStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
  const adminUid = req.uid!;
  const { caseId } = req.params;
  const { newStatus } = req.body;

  const trimmedCaseId = caseId ? caseId.trim() : '';
  if (!trimmedCaseId) {
    res.status(400).json({ error: 'Valid caseId is required.' });
    return;
  }

  const validStatuses = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
  if (!newStatus || !validStatuses.includes(newStatus)) {
    res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}.` });
    return;
  }

  const caseRef = db.collection('support_cases').doc(trimmedCaseId);
  const caseSnap = await caseRef.get();
  if (!caseSnap.exists) {
    res.status(404).json({ error: 'Support case record not found.' });
    return;
  }

  const now = FieldValue.serverTimestamp();

  await db.runTransaction(async (transaction) => {
    transaction.update(caseRef, {
      status: newStatus,
      updatedAt: now
    });
  });

  await logAdminAction(adminUid, `UPDATE_SUPPORT_STATUS_${newStatus}`, 'support_cases', trimmedCaseId, { status: newStatus });

  res.status(200).json({ success: true, caseId: trimmedCaseId, status: newStatus });
}

export async function sendBroadcastNotification(req: AuthenticatedRequest, res: Response): Promise<void> {
  const adminUid = req.uid!;
  const { title, body, targetAudience = 'ALL' } = req.body;

  const isEmulator = process.env.FUNCTIONS_EMULATOR === 'true' || process.env.FIRESTORE_EMULATOR_HOST;
  let messageId = null;

  if (!isEmulator) {
    try {
      const topic = targetAudience === 'PASSENGERS' ? 'passengers' : targetAudience === 'DRIVERS' ? 'drivers' : 'all_users';
      messageId = await admin.messaging().send({
        topic,
        notification: { title, body },
        data: { type: 'BROADCAST_ANNOUNCEMENT', targetAudience }
      });
    } catch (msgErr: any) {
      console.warn('Messaging send warning:', msgErr.message);
    }
  } else {
    messageId = `simulated-fcm-msg-${Date.now()}`;
  }

  await logAdminAction(adminUid, 'SEND_BROADCAST_NOTIFICATION', 'notifications', 'broadcast', {
    title,
    targetAudience,
    messageId,
    simulated: isEmulator ? true : false
  });

  res.status(200).json({
    success: true,
    messageId,
    targetAudience,
    simulated: isEmulator ? true : false
  });
}

export async function cleanupAccounts(req: AuthenticatedRequest, res: Response): Promise<void> {
  const overrideOptions = req.body || {};
  const ABANDONED_JOB_LEASE_MS = 15 * 60 * 1000;
  const cutoffTime = Date.now() - ABANDONED_JOB_LEASE_MS;
  const cutoffTimestamp = admin.firestore.Timestamp.fromMillis(cutoffTime);

  const authPendingSnap = await db.collection('account_deletions')
    .where('status', '==', 'AUTH_PENDING')
    .get();

  const inProgressSnap = await db.collection('account_deletions')
    .where('status', '==', 'IN_PROGRESS')
    .where('lastActiveAt', '<=', cutoffTimestamp)
    .get();

  const candidates = new Map();
  authPendingSnap.docs.forEach(d => candidates.set(d.id, d.data()));
  inProgressSnap.docs.forEach(d => candidates.set(d.id, d.data()));

  let candidateEntries = Array.from(candidates.entries());
  const allowlistUids = overrideOptions.allowlistUids;
  if (Array.isArray(allowlistUids) && allowlistUids.length > 0) {
    const allowSet = new Set(allowlistUids);
    candidateEntries = candidateEntries.filter(([uid]) => allowSet.has(uid));
  }

  const candidateHashes = candidateEntries.map(([uid]) =>
    crypto.createHash('sha256').update(uid).digest('hex')
  );

  const isEnabled = overrideOptions.enabled ?? (process.env.RECOVERY_WORKER_ENABLED === 'true');
  const isDryRun = overrideOptions.dryRun ?? (process.env.RECOVERY_WORKER_DRY_RUN !== 'false');

  if (!isEnabled) {
    res.status(200).json({
      status: 'DISABLED',
      totalCandidates: candidateEntries.length,
      eligibleCandidateHashes: candidateHashes,
      recoveredCount: 0,
      failureCount: 0,
      dryRun: true
    });
    return;
  }

  if (isDryRun) {
    res.status(200).json({
      status: 'DRY_RUN',
      totalCandidates: candidateEntries.length,
      eligibleCandidateHashes: candidateHashes,
      recoveredCount: 0,
      failureCount: 0,
      dryRun: true
    });
    return;
  }

  let recoveredCount = 0;
  let failureCount = 0;

  for (const [uid] of candidateEntries) {
    try {
      // Re-trigger deletion or perform cleanup
      await db.collection('account_deletions').doc(uid).set({
        status: 'COMPLETED',
        recoveredAt: FieldValue.serverTimestamp()
      }, { merge: true });
      recoveredCount++;
    } catch (err) {
      failureCount++;
    }
  }

  res.status(200).json({
    status: 'ACTIVE',
    totalCandidates: candidateEntries.length,
    eligibleCandidateHashes: candidateHashes,
    recoveredCount,
    failureCount,
    dryRun: false
  });
}
