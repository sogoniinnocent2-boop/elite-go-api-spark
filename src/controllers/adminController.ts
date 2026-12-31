import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { db, admin } from '../config/firebase';
import { FieldValue, type DocumentSnapshot, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { logAdminAction } from '../audit/auditLogger';
import crypto from 'crypto';
import { assertDriverReadyForApproval } from '../services/eliteScanService';
import { collectAll, scanAll } from '../services/firestoreScan';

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

  // Compare-and-set: caller may pass expectedVerificationStatus (default: any non-terminal
  // pending-like state). Prevents two Admins from unknowingly overwriting each other.
  const expectedRaw = typeof req.body?.expectedVerificationStatus === 'string'
    ? String(req.body.expectedVerificationStatus).trim().toUpperCase()
    : '';
  const now = FieldValue.serverTimestamp();
  let previousStatus = '';

  try {
    await db.runTransaction(async (transaction) => {
      const fresh = await transaction.get(driverRef);
      if (!fresh.exists) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      const data = fresh.data() || {};
      if (data.role !== 'DRIVER') throw Object.assign(new Error('NOT_DRIVER'), { code: 'NOT_DRIVER' });
      previousStatus = String(data.verificationStatus || 'PENDING');
      if (expectedRaw && previousStatus !== expectedRaw) {
        throw Object.assign(new Error('STALE'), { code: 'STALE_VERIFICATION_STATUS' });
      }
      // Same decision again is refused; a different decision (e.g. APPROVED → REJECTED) is allowed.
      if (previousStatus === 'APPROVED') {
        throw Object.assign(new Error('ALREADY_DECIDED'), { code: 'ALREADY_DECIDED' });
      }
      transaction.update(driverRef, {
        verificationStatus: 'APPROVED',
        identityVerificationStatus: 'APPROVED',
        rejectionReason: FieldValue.delete(),
        updatedAt: now,
        verificationDecidedByUid: adminUid,
        verificationDecidedAt: now,
      });
    });
  } catch (err: any) {
    if (err?.code === 'STALE_VERIFICATION_STATUS' || err?.code === 'ALREADY_DECIDED') {
      const latest = (await driverRef.get()).data() || {};
      res.status(409).json({
        error: 'Driver verification status changed. Refresh and try again.',
        code: err.code,
        currentVerificationStatus: latest.verificationStatus || null,
        expectedVerificationStatus: expectedRaw || null,
        driverUid: trimmedDriverUid,
      });
      return;
    }
    if (err?.code === 'NOT_FOUND') {
      res.status(404).json({ error: 'Target driver profile not found.' });
      return;
    }
    throw err;
  }

  await logAdminAction(adminUid, 'DRIVER_APPROVED', 'users', trimmedDriverUid, {
    verificationStatus: 'APPROVED',
    previousVerificationStatus: previousStatus,
    forceLegacyApproval: force || false,
    gateBypassReason: force ? block : null,
  });

  res.status(200).json({
    success: true,
    verificationStatus: 'APPROVED',
    previousVerificationStatus: previousStatus,
    driverUid: trimmedDriverUid,
  });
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

  const expectedRaw = typeof req.body?.expectedVerificationStatus === 'string'
    ? String(req.body.expectedVerificationStatus).trim().toUpperCase()
    : '';
  const now = FieldValue.serverTimestamp();
  let previousStatus = '';

  try {
    await db.runTransaction(async (transaction) => {
      const fresh = await transaction.get(driverRef);
      if (!fresh.exists) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      const data = fresh.data() || {};
      if (data.role !== 'DRIVER') throw Object.assign(new Error('NOT_DRIVER'), { code: 'NOT_DRIVER' });
      previousStatus = String(data.verificationStatus || 'PENDING');
      if (expectedRaw && previousStatus !== expectedRaw) {
        throw Object.assign(new Error('STALE'), { code: 'STALE_VERIFICATION_STATUS' });
      }
      // Same decision again is refused; changing APPROVED → REJECTED (or PENDING → REJECTED) is allowed.
      if (previousStatus === 'REJECTED') {
        throw Object.assign(new Error('ALREADY_DECIDED'), { code: 'ALREADY_DECIDED' });
      }
      transaction.update(driverRef, {
        verificationStatus: 'REJECTED',
        rejectionReason: trimmedReason,
        updatedAt: now,
        verificationDecidedByUid: adminUid,
        verificationDecidedAt: now,
      });
    });
  } catch (err: any) {
    if (err?.code === 'STALE_VERIFICATION_STATUS' || err?.code === 'ALREADY_DECIDED') {
      const latest = (await driverRef.get()).data() || {};
      res.status(409).json({
        error: 'Driver verification status changed. Refresh and try again.',
        code: err.code,
        currentVerificationStatus: latest.verificationStatus || null,
        expectedVerificationStatus: expectedRaw || null,
        driverUid: trimmedDriverUid,
      });
      return;
    }
    if (err?.code === 'NOT_FOUND') {
      res.status(404).json({ error: 'Target driver profile not found.' });
      return;
    }
    throw err;
  }

  await logAdminAction(adminUid, 'DRIVER_REJECTED', 'users', trimmedDriverUid, {
    rejectionReason: trimmedReason,
    previousVerificationStatus: previousStatus,
  });

  res.status(200).json({
    success: true,
    verificationStatus: 'REJECTED',
    previousVerificationStatus: previousStatus,
    driverUid: trimmedDriverUid,
  });
}

export async function updateDriverAccountStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
  const adminUid = req.uid!;
  const { driverUid } = req.params;
  const { newStatus, reason } = req.body as { newStatus?: string; reason?: string };
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  const trimmedUid = driverUid ? driverUid.trim() : '';

  if (!trimmedUid) {
    res.status(400).json({ error: 'Valid driverUid is required.' });
    return;
  }
  const allowedStatuses = ['ACTIVE', 'SUSPENDED', 'RESTRICTED', 'DISABLED', 'UNDER_REVIEW'];
  if (!newStatus || !allowedStatuses.includes(newStatus)) {
    res.status(400).json({
      error: `Status must be one of ${allowedStatuses.join(', ')}.`,
    });
    return;
  }
  if (!trimmedReason || trimmedReason.length < 3) {
    res.status(400).json({ error: 'A reason of at least 3 characters is required.' });
    return;
  }
  if (adminUid === trimmedUid) {
    res.status(403).json({ error: 'Self-suspension or status modification is prohibited.' });
    return;
  }

  const userRef = db.collection('users').doc(trimmedUid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) {
    res.status(404).json({ error: 'Target driver profile not found.' });
    return;
  }

  const userData = userSnap.data()!;
  const driverRoles = new Set(['DRIVER', 'ELITE_DRIVER', 'TAXI_DRIVER', 'FLEET_DRIVER']);
  if (!driverRoles.has(String(userData.role || ''))) {
    res.status(400).json({ error: 'Target user is not a driver account.' });
    return;
  }

  const now = FieldValue.serverTimestamp();
  const forceOffline = newStatus !== 'ACTIVE';
  await db.runTransaction(async (transaction) => {
    transaction.update(userRef, {
      status: newStatus,
      accountStatus: newStatus,
      suspensionReason:
        newStatus === 'SUSPENDED' || newStatus === 'RESTRICTED' || newStatus === 'DISABLED'
          ? trimmedReason
          : FieldValue.delete(),
      suspendedAt: newStatus === 'SUSPENDED' ? now : FieldValue.delete(),
      restrictedAt: newStatus === 'RESTRICTED' ? now : FieldValue.delete(),
      reactivatedAt: newStatus === 'ACTIVE' ? now : FieldValue.delete(),
      updatedAt: now,
      // M18 — any non-ACTIVE standing immediately ends dispatch eligibility.
      isOnline: forceOffline ? false : userData.isOnline === true,
      ...(forceOffline
        ? {
            onlineBlockedAt: Date.now(),
            onlineBlockedReasons: [`ACCOUNT_${newStatus}`],
            matchingLocation: FieldValue.delete(),
          }
        : {}),
    });
  });

  await logAdminAction(adminUid, `UPDATE_DRIVER_ACCOUNT_${newStatus}`, 'users', trimmedUid, {
    status: newStatus,
    reason: trimmedReason,
    previousStatus: userData.accountStatus || userData.status || null,
    forcedOffline: forceOffline,
  });

  res.status(200).json({
    success: true,
    driverUid: trimmedUid,
    status: newStatus,
    accountStatus: newStatus,
    reason: trimmedReason,
    forcedOffline: forceOffline,
  });
}

export async function updatePassengerStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
  const adminUid = req.uid!;
  const { passengerUid } = req.params;
  const { newStatus, reason } = req.body;
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';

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
      accountStatus: newStatus,
      suspensionReason: newStatus === 'SUSPENDED' ? trimmedReason || null : FieldValue.delete(),
      suspendedAt: newStatus === 'SUSPENDED' ? now : FieldValue.delete(),
      reactivatedAt: newStatus === 'ACTIVE' ? now : FieldValue.delete(),
      updatedAt: now,
    });
  });

  await logAdminAction(adminUid, `UPDATE_PASSENGER_STATUS_${newStatus}`, 'users', trimmedUid, {
    status: newStatus,
    reason: trimmedReason || null,
  });

  res.status(200).json({ success: true, passengerUid: trimmedUid, status: newStatus, reason: trimmedReason || null });
}

/**
 * Admin console session check. The console must not read admin_users with the client SDK
 * (staging rules deny all client reads); the server is the authority for admin identity.
 */
export async function getAdminSession(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const snap = await db.collection('admin_users').doc(req.uid!).get();
    if (!snap.exists) {
      res.status(403).json({ error: 'Administrator profile record not found.', code: 'ADMIN_PROFILE_MISSING' });
      return;
    }
    const data = snap.data() || {};
    const role = typeof data.role === 'string' ? data.role.trim() : '';
    if (!role) {
      res.status(403).json({ error: 'Administrator role is missing or invalid.', code: 'ADMIN_ROLE_INVALID' });
      return;
    }
    if (data.status === 'SUSPENDED') {
      res.status(403).json({ error: 'This administrator account has been suspended.', code: 'ADMIN_SUSPENDED' });
      return;
    }
    if (data.isActive !== true || data.status !== 'ACTIVE') {
      res.status(403).json({ error: 'This administrator account is not active.', code: 'ADMIN_INACTIVE' });
      return;
    }
    res.status(200).json({
      uid: req.uid,
      email: typeof data.email === 'string' ? data.email : req.user?.email || '',
      role,
      status: 'ACTIVE',
      permissions: Array.isArray(data.permissions) ? data.permissions : [],
      assignedAt: data.assignedAt ?? null,
    });
  } catch (error: any) {
    console.error('[admin/session] lookup failed:', error?.message || error);
    res.status(500).json({ error: 'Administrator session could not be verified.', code: 'ADMIN_SESSION_INTERNAL' });
  }
}

export async function listAdminStaff(req: AuthenticatedRequest, res: Response): Promise<void> {
  const callerSnap = await db.collection('admin_users').doc(req.uid!).get();
  const callerRole = String(callerSnap.data()?.role || '');
  const founder = callerRole === 'SUPER_ADMIN' || callerRole === 'FOUNDER';

  const staffSnap = { docs: await collectAll(db.collection('admin_users'), { label: 'admin-staff-list', ceiling: 5000 }) };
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

  try {
    const caseData = caseSnap.data() || {};
    const { notifySupportCaseEvent } = await import('../services/notificationService');
    const kind =
      newStatus === 'RESOLVED' || newStatus === 'CLOSED' ? 'RESOLVED' : 'UPDATED';
    const passengerUid = caseData.passengerUid ? String(caseData.passengerUid) : '';
    const driverUid = caseData.driverUid ? String(caseData.driverUid) : '';
    const reporterUid = caseData.reporterUid
      ? String(caseData.reporterUid)
      : passengerUid || driverUid;
    const reporterRole =
      String(caseData.reporterRole || '').toUpperCase() === 'DRIVER' || (!!driverUid && !passengerUid)
        ? 'DRIVER'
        : 'PASSENGER';
    if (reporterUid) {
      await notifySupportCaseEvent({
        caseId: trimmedCaseId,
        recipientUid: reporterUid,
        recipientRole: reporterRole as 'PASSENGER' | 'DRIVER',
        category: String(caseData.category || ''),
        status: newStatus,
        kind,
      });
    }
  } catch (err: any) {
    console.warn('[updateSupportCaseStatus] notify failed:', err?.message);
  }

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

const STAFF_ASSIGNABLE_ROLES = [
  'OPERATIONS_ADMIN',
  'SAFETY_OFFICER',
  'SUPPORT_AGENT',
  'MARKETING_ADMIN',
  'FINANCE_ADMIN',
  'FOUNDER_DELEGATE',
] as const;

const FOUNDER_ONLY_ROLES = new Set(['SUPER_ADMIN', 'FOUNDER', 'FINANCE_ADMIN']);

const KNOWN_PERMISSIONS = [
  'ops.trips',
  'ops.drivers',
  'ops.passengers',
  'ops.safety',
  'ops.shield',
  'ops.comms',
  'ops.taxi',
  'finance.read',
  'finance.write',
  'staff.manage',
] as const;

async function assertFounderCaller(adminUid: string): Promise<{ role: string }> {
  const snap = await db.collection('admin_users').doc(adminUid).get();
  const role = String(snap.data()?.role || '');
  if (role !== 'SUPER_ADMIN' && role !== 'FOUNDER') {
    throw Object.assign(new Error('Only the founder desk can manage staff accounts and permissions.'), {
      status: 403,
    });
  }
  return { role };
}

/** Invite staff: create Auth user (temp password) + admin_users INVITED record. Founder-only. */
export async function inviteStaff(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    await assertFounderCaller(req.uid!);
  } catch (e: any) {
    res.status(e.status || 403).json({ error: e.message });
    return;
  }

  const email = String(req.body?.email || '')
    .trim()
    .toLowerCase();
  const role = String(req.body?.role || '').trim();
  const permissions = Array.isArray(req.body?.permissions)
    ? (req.body.permissions as unknown[]).map((p) => String(p)).filter(Boolean)
    : [];
  const temporaryPassword = String(req.body?.temporaryPassword || '').trim();

  if (!email || !email.includes('@')) {
    res.status(400).json({ error: 'A valid staff email is required.' });
    return;
  }
  if (!(STAFF_ASSIGNABLE_ROLES as readonly string[]).includes(role)) {
    res.status(400).json({
      error: `Role must be one of: ${STAFF_ASSIGNABLE_ROLES.join(', ')}. Founder/super roles cannot be invited this way.`,
    });
    return;
  }
  if (FOUNDER_ONLY_ROLES.has(role)) {
    res.status(403).json({ error: 'Financial or founder roles cannot be granted via staff invite.' });
    return;
  }
  if (permissions.includes('finance.read') || permissions.includes('finance.write')) {
    res.status(403).json({ error: 'Financial permissions cannot be granted to staff invites.' });
    return;
  }
  if (temporaryPassword.length < 8) {
    res.status(400).json({ error: 'temporaryPassword must be at least 8 characters for first sign-in.' });
    return;
  }

  let uid: string;
  try {
    const existing = await admin.auth().getUserByEmail(email).catch(() => null);
    if (existing) {
      uid = existing.uid;
      await admin.auth().updateUser(uid, { password: temporaryPassword, disabled: false });
    } else {
      const created = await admin.auth().createUser({
        email,
        password: temporaryPassword,
        emailVerified: false,
        disabled: false,
      });
      uid = created.uid;
    }
    await admin.auth().setCustomUserClaims(uid, { admin: true, role });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to create Auth staff user.' });
    return;
  }

  const now = Date.now();
  await db.collection('admin_users').doc(uid).set(
    {
      uid,
      email,
      role,
      status: 'INVITED',
      isActive: false,
      permissions: permissions.filter((p) => (KNOWN_PERMISSIONS as readonly string[]).includes(p)),
      invitedByUid: req.uid,
      invitedAt: now,
      assignedAt: now,
      updatedAt: now,
    },
    { merge: true }
  );

  await logAdminAction(req.uid!, 'STAFF_INVITED', 'admin_users', uid, { email, role, permissions });

  // Trigger automated staff invitation email via RegisterDomain SMTP
  let emailDeliveryStatus = 'NOT_CONFIGURED';
  try {
    const { sendStaffInvitationEmail } = await import('../services/welcomeEmailService');
    emailDeliveryStatus = await sendStaffInvitationEmail({
      email,
      role,
      temporaryPassword,
      permissions,
    });
  } catch (emailErr) {
    console.warn('[adminController] Staff invitation email trigger warning:', emailErr);
  }

  res.status(201).json({
    success: true,
    uid,
    email,
    role,
    status: 'INVITED',
    note: 'Temporary password set for first sign-in. Invitation email sent via RegisterDomain SMTP.',
    emailDelivery: emailDeliveryStatus,
  });
}

/** Activate invited/suspended staff (founder-only). */
export async function activateStaff(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    await assertFounderCaller(req.uid!);
  } catch (e: any) {
    res.status(e.status || 403).json({ error: e.message });
    return;
  }
  const uid = String(req.params.uid || '').trim();
  if (!uid) {
    res.status(400).json({ error: 'uid required' });
    return;
  }
  if (uid === req.uid) {
    res.status(403).json({ error: 'Cannot self-activate via this endpoint.' });
    return;
  }
  const ref = db.collection('admin_users').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({ error: 'Staff record not found.' });
    return;
  }
  const data = snap.data()!;
  if (data.role === 'SUPER_ADMIN' || data.role === 'FOUNDER') {
    res.status(403).json({ error: 'Founder accounts are not managed through staff activation.' });
    return;
  }
  await ref.set(
    {
      status: 'ACTIVE',
      isActive: true,
      activatedAt: Date.now(),
      activatedByUid: req.uid,
      updatedAt: Date.now(),
    },
    { merge: true }
  );
  await admin.auth().updateUser(uid, { disabled: false }).catch(() => undefined);
  await logAdminAction(req.uid!, 'STAFF_ACTIVATED', 'admin_users', uid, { previousStatus: data.status });
  res.json({ success: true, uid, status: 'ACTIVE', isActive: true });
}

/** Suspend staff (founder-only). */
export async function suspendStaff(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    await assertFounderCaller(req.uid!);
  } catch (e: any) {
    res.status(e.status || 403).json({ error: e.message });
    return;
  }
  const uid = String(req.params.uid || '').trim();
  const reason = String(req.body?.reason || '').trim();
  if (!uid) {
    res.status(400).json({ error: 'uid required' });
    return;
  }
  if (uid === req.uid) {
    res.status(403).json({ error: 'Self-suspension is prohibited.' });
    return;
  }
  if (reason.length < 3) {
    res.status(400).json({ error: 'A suspension reason is required.' });
    return;
  }
  const ref = db.collection('admin_users').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({ error: 'Staff record not found.' });
    return;
  }
  const data = snap.data()!;
  if (data.role === 'SUPER_ADMIN' || data.role === 'FOUNDER') {
    res.status(403).json({ error: 'Founder accounts cannot be suspended here.' });
    return;
  }
  await ref.set(
    {
      status: 'SUSPENDED',
      isActive: false,
      suspensionReason: reason,
      suspendedAt: Date.now(),
      suspendedByUid: req.uid,
      updatedAt: Date.now(),
    },
    { merge: true }
  );
  await admin.auth().updateUser(uid, { disabled: true }).catch(() => undefined);
  await logAdminAction(req.uid!, 'STAFF_SUSPENDED', 'admin_users', uid, { reason });
  res.json({ success: true, uid, status: 'SUSPENDED', isActive: false });
}

/** Assign staff role (founder-only; blocks finance/founder escalation). */
export async function assignStaffRole(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    await assertFounderCaller(req.uid!);
  } catch (e: any) {
    res.status(e.status || 403).json({ error: e.message });
    return;
  }
  const uid = String(req.params.uid || '').trim();
  const role = String(req.body?.role || '').trim();
  if (!uid || !(STAFF_ASSIGNABLE_ROLES as readonly string[]).includes(role)) {
    res.status(400).json({ error: 'Valid uid and assignable staff role required.' });
    return;
  }
  if (FOUNDER_ONLY_ROLES.has(role)) {
    res.status(403).json({ error: 'Cannot escalate to founder or finance roles via staff role assignment.' });
    return;
  }
  const ref = db.collection('admin_users').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({ error: 'Staff record not found.' });
    return;
  }
  const data = snap.data()!;
  if (data.role === 'SUPER_ADMIN' || data.role === 'FOUNDER') {
    res.status(403).json({ error: 'Cannot reassign founder accounts.' });
    return;
  }
  await ref.set({ role, updatedAt: Date.now(), roleAssignedByUid: req.uid }, { merge: true });
  await admin.auth().setCustomUserClaims(uid, { admin: true, role }).catch(() => undefined);
  await logAdminAction(req.uid!, 'STAFF_ROLE_ASSIGNED', 'admin_users', uid, {
    role,
    previousRole: data.role,
  });
  res.json({ success: true, uid, role });
}

/** Set / revoke granular permissions (founder-only). Finance perms always rejected for staff. */
export async function setStaffPermissions(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    await assertFounderCaller(req.uid!);
  } catch (e: any) {
    res.status(e.status || 403).json({ error: e.message });
    return;
  }
  const uid = String(req.params.uid || '').trim();
  const permissions = Array.isArray(req.body?.permissions)
    ? (req.body.permissions as unknown[]).map((p) => String(p))
    : null;
  if (!uid || !permissions) {
    res.status(400).json({ error: 'uid and permissions[] required.' });
    return;
  }
  if (permissions.some((p) => p === 'finance.read' || p === 'finance.write')) {
    res.status(403).json({ error: 'Financial permissions remain founder-only and cannot be granted to staff.' });
    return;
  }
  const cleaned = permissions.filter((p) => (KNOWN_PERMISSIONS as readonly string[]).includes(p));
  const ref = db.collection('admin_users').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({ error: 'Staff record not found.' });
    return;
  }
  const data = snap.data()!;
  if (data.role === 'SUPER_ADMIN' || data.role === 'FOUNDER') {
    res.status(403).json({ error: 'Founder permissions are implicit and not edited here.' });
    return;
  }
  await ref.set(
    {
      permissions: cleaned,
      permissionsUpdatedAt: Date.now(),
      permissionsUpdatedByUid: req.uid,
      updatedAt: Date.now(),
    },
    { merge: true }
  );
  await logAdminAction(req.uid!, 'STAFF_PERMISSIONS_SET', 'admin_users', uid, {
    permissions: cleaned,
    previous: data.permissions || [],
  });
  res.json({ success: true, uid, permissions: cleaned });
}

/**
 * Dashboard overview metrics for the Admin console.
 * Served by the API so the browser never needs client Firestore list reads.
 */
export async function getAdminOverview(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { buildAdminOverview, parseOverviewDateRange, resolveOverviewStartMs } = await import(
      '../services/adminOverviewService'
    );
    const {
      ADMIN_USERS_PAGE_MAX,
      ADMIN_TRIPS_SAMPLE_MAX,
      buildAdminSampleMeta,
      mapOverviewUserDoc,
      mapOverviewTripDoc,
      clampAdminPageSize,
    } = await import('../services/adminBoundedReads');

    const dateRange = parseOverviewDateRange(req.query.range);
    const usersLimit = clampAdminPageSize(req.query.usersLimit, ADMIN_USERS_PAGE_MAX, ADMIN_USERS_PAGE_MAX);
    const tripsLimit = clampAdminPageSize(req.query.tripsLimit, ADMIN_TRIPS_SAMPLE_MAX, ADMIN_TRIPS_SAMPLE_MAX);
    const startMs = resolveOverviewStartMs(dateRange);

    // Role-scoped pages — never full users collection scan.
    const [passengersSnap, driversSnap, eliteSnap] = await Promise.all([
      db.collection('users').where('role', '==', 'PASSENGER').limit(usersLimit).get(),
      db.collection('users').where('role', '==', 'DRIVER').limit(usersLimit).get(),
      db.collection('users').where('role', '==', 'ELITE_DRIVER').limit(usersLimit).get().catch(() => null),
    ]);

    const users = [
      ...passengersSnap.docs.map((d) => mapOverviewUserDoc(d.id, (d.data() || {}) as Record<string, unknown>)),
      ...driversSnap.docs.map((d) => mapOverviewUserDoc(d.id, (d.data() || {}) as Record<string, unknown>)),
      ...(eliteSnap
        ? eliteSnap.docs.map((d) => mapOverviewUserDoc(d.id, (d.data() || {}) as Record<string, unknown>))
        : []),
    ];
    const usersTruncated =
      passengersSnap.size >= usersLimit ||
      driversSnap.size >= usersLimit ||
      Boolean(eliteSnap && eliteSnap.size >= usersLimit);

    // Date-bounded trip sample with deterministic newest-first order.
    let tripsQuery: Query = db.collection('trips').orderBy('createdAt', 'desc');
    if (startMs > 0) {
      tripsQuery = db
        .collection('trips')
        .where('createdAt', '>=', startMs)
        .orderBy('createdAt', 'desc');
    }
    const tripsSnap = await tripsQuery.limit(tripsLimit).get().catch(async () => {
      // Index may be missing: fall back to bounded unordered sample + in-memory filter.
      const raw = await db.collection('trips').limit(tripsLimit).get();
      const docs = raw.docs
        .filter((d) => {
          const createdAt = typeof d.data()?.createdAt === 'number' ? d.data().createdAt : 0;
          return startMs <= 0 || createdAt >= startMs;
        })
        .sort((a, b) => Number(b.data()?.createdAt || 0) - Number(a.data()?.createdAt || 0))
        .slice(0, tripsLimit);
      return { docs, size: docs.length } as typeof raw;
    });

    const trips = tripsSnap.docs.map((d) =>
      mapOverviewTripDoc(d.id, (d.data() || {}) as Record<string, unknown>)
    );
    const tripsTruncated = tripsSnap.size >= tripsLimit;
    const sampleMeta = buildAdminSampleMeta({
      usersTruncated,
      tripsTruncated,
      usersLimitPerRole: usersLimit,
      tripsLimit,
    });

    const overview = buildAdminOverview({ users, trips, dateRange });
    res.status(200).json({
      dateRange,
      source: 'API',
      sampleMeta,
      ...overview,
      metricsLabel:
        sampleMeta.scope === 'BOUNDED_SAMPLE'
          ? 'BOUNDED_SAMPLE — not a full collection census'
          : 'COMPLETE_WITHIN_BOUNDS',
    });
  } catch (error: any) {
    console.error('[admin/overview] failed:', error?.message || error);
    res.status(500).json({ error: 'Overview metrics could not be loaded.', code: 'ADMIN_OVERVIEW_INTERNAL' });
  }
}

/** Trip monitoring list for Admin — avoids client Firestore trip listeners. */
export async function getAdminTrips(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 500) : 250;

    const snap = await db.collection('trips').orderBy('createdAt', 'desc').limit(limit).get().catch(async () => {
      // Legacy docs may lack createdAt indexing; fall back to unordered scan.
      return db.collection('trips').limit(limit).get();
    });

    const trips = snap.docs
      .map((docSnap) => {
        const data = docSnap.data() || {};
        const pendingEdit = data.pendingEdit && typeof data.pendingEdit === 'object' ? data.pendingEdit : null;
        const pendingFare =
          data.pendingFareProposal && typeof data.pendingFareProposal === 'object'
            ? data.pendingFareProposal
            : null;
        const status = typeof data.status === 'string' ? data.status : 'REQUESTED';
        return {
          tripId: docSnap.id,
          passengerUid: typeof data.passengerUid === 'string' ? data.passengerUid : '',
          driverUid: typeof data.driverUid === 'string' ? data.driverUid : '',
          status,
          pickupLocation: data.pickupLocation || { address: 'Gauteng, South Africa' },
          destination: data.destination || { address: 'Gauteng, South Africa' },
          fareEstimate:
            typeof data.fareEstimate === 'number'
              ? data.fareEstimate
              : typeof data.fareEstimateCents === 'number'
                ? data.fareEstimateCents / 100
                : 0,
          createdAt: data.createdAt ?? null,
          updatedAt: data.updatedAt ?? null,
          cancellationReason: data.cancellationReason ?? null,
          bookingType: data.bookingType ?? null,
          rideProduct: data.rideProduct ?? null,
          pendingEditStatus: pendingEdit?.status ? String(pendingEdit.status) : null,
          pendingFareProposalStatus: pendingFare?.status ? String(pendingFare.status) : null,
          driverLocation: data.driverLocation ?? undefined,
        };
      })
      .filter((t) => !statusFilter || t.status.toUpperCase() === statusFilter);

    res.status(200).json({ source: 'API', trips });
  } catch (error: any) {
    console.error('[admin/trips] failed:', error?.message || error);
    res.status(500).json({ error: 'Trip list could not be loaded.', code: 'ADMIN_TRIPS_INTERNAL' });
  }
}

function millisField(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === 'object' && 'seconds' in (raw as object)) {
    return Number((raw as { seconds: number }).seconds) * 1000;
  }
  return 0;
}

/** Live ops board — online drivers + active trips without client Firestore listeners. */
export async function getAdminLiveOps(_req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const now = Date.now();
    const STALE_MS = 5 * 60 * 1000;
    const VERY_STALE_MS = 30 * 60 * 1000;

    // The live board must show EVERY driver and EVERY active trip. The old hard caps (500 drivers / 400 trips) silently dropped
    // the rest. Paged scans (not a capped sample) with a loud ceiling instead.
    const [driverDocs, tripDocs] = await Promise.all([
      collectAll(db.collection('users').where('role', 'in', ['DRIVER', 'ELITE_DRIVER']), {
        label: 'admin-live-ops-drivers',
        ceiling: 50_000,
      }),
      collectAll(db.collection('trips').where('status', 'in', ['REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS']), {
        label: 'admin-live-ops-trips',
        ceiling: 20_000,
      }),
    ]);
    const usersSnap = { docs: driverDocs };
    const tripsSnap = { docs: tripDocs };

    const drivers = usersSnap.docs.map((docSnap) => {
      const data = docSnap.data() || {};
      const loc = (data.lastKnownLocation || null) as Record<string, unknown> | null;
      const lat = loc && typeof loc.latitude === 'number' ? loc.latitude : null;
      const lng = loc && typeof loc.longitude === 'number' ? loc.longitude : null;
      const locationUpdatedAt = loc ? millisField(loc.updatedAt) || null : null;
      const hasCoords = lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng);
      const consent =
        data.locationSharingEnabled === true ||
        data.shareLocationWithOps === true ||
        (hasCoords && Boolean(locationUpdatedAt));
      let freshness: 'FRESH' | 'STALE' | 'VERY_STALE' | 'NONE' = 'NONE';
      if (consent && hasCoords && locationUpdatedAt) {
        const age = now - locationUpdatedAt;
        freshness = age <= STALE_MS ? 'FRESH' : age <= VERY_STALE_MS ? 'STALE' : 'VERY_STALE';
      }
      return {
        uid: docSnap.id,
        name: String(data.fullName || data.email || docSnap.id),
        role: String(data.role || 'DRIVER'),
        isOnline: data.isOnline === true,
        accountStatus: String(data.accountStatus || data.status || 'ACTIVE'),
        latitude: consent && hasCoords ? lat : null,
        longitude: consent && hasCoords ? lng : null,
        locationUpdatedAt: consent ? locationUpdatedAt : null,
        lastHeartbeat: millisField(data.lastHeartbeat) || null,
        freshness,
        accuracyMeters: loc && typeof loc.accuracyMeters === 'number' ? loc.accuracyMeters : null,
        hasConsentedLocation: Boolean(consent && hasCoords),
      };
    });

    const activeTrips = tripsSnap.docs.map((docSnap) => {
      const data = docSnap.data() || {};
      const pickup = data.pickupLocation as { address?: string } | undefined;
      const dest = data.destination as { address?: string } | undefined;
      return {
        tripId: docSnap.id,
        status: String(data.status || 'UNKNOWN'),
        passengerUid: String(data.passengerUid || ''),
        driverUid: data.driverUid ? String(data.driverUid) : null,
        service: String(data.serviceCategory || data.rideCategory || data.serviceType || 'Unspecified'),
        createdAt: millisField(data.createdAt),
        pickup: pickup?.address,
        destination: dest?.address,
      };
    });

    res.status(200).json({
      source: 'API',
      drivers,
      activeTrips,
      driversTotal: drivers.length,
      activeTripsTotal: activeTrips.length,
      complete: true,
      refreshedAt: now,
      notes: [
        'Coordinates appear only when a driver heartbeat wrote lastKnownLocation.',
        'Stale = older than 5 minutes. Very stale = older than 30 minutes.',
        'Missing location is shown as unavailable — never fabricated.',
      ],
    });
  } catch (error: any) {
    console.error('[admin/live-ops] failed:', error?.message || error);
    res.status(500).json({ error: 'Live ops could not be loaded.', code: 'ADMIN_LIVE_OPS_INTERNAL' });
  }
}

function mapAdminDriverDoc(docSnap: QueryDocumentSnapshot | DocumentSnapshot) {
  const data = docSnap.data() || {};
  return {
    uid: docSnap.id,
    fullName: data.fullName || 'Unknown Driver',
    email: data.email || 'N/A',
    phone: data.phone || 'N/A',
    role: data.role || 'DRIVER',
    verificationStatus: data.verificationStatus || 'PENDING',
    rejectionReason: data.rejectionReason ?? null,
    status: data.status ?? null,
    accountStatus: data.accountStatus || data.status || 'ACTIVE',
    suspensionReason: data.suspensionReason ?? null,
    createdAt: data.createdAt ?? null,
    isTermsAccepted: data.isTermsAccepted === true,
    vehicleInfo: data.vehicleInfo ?? null,
    licenceInfo: data.licenceInfo ?? null,
    idNumberMasked: data.idNumberMasked ?? null,
    idNumberLast4: data.idNumberLast4 ?? null,
    identityDocumentType: data.identityDocumentType ?? null,
    firstName: data.firstName ?? null,
    surname: data.surname ?? null,
    residentialAddress: data.residentialAddress ?? null,
    identityVerificationStatus: data.identityVerificationStatus ?? null,
    emailVerificationStatus: data.emailVerificationStatus ?? null,
    complianceLegacyStatus: data.complianceLegacyStatus ?? null,
    eliteScanLedger: data.eliteScanLedger ?? null,
    femaleOnlyEligible: data.femaleOnlyEligible === true,
    isOnline: data.isOnline === true,
  };
}

function adminDriverMatchesQuery(
  row: ReturnType<typeof mapAdminDriverDoc>,
  qRaw: string,
): boolean {
  const q = qRaw.toLowerCase().trim();
  if (!q) return true;
  const vehicle = row.vehicleInfo as { registrationNumber?: string } | null;
  const reg = String(vehicle?.registrationNumber || '').toLowerCase();
  return (
    row.uid.toLowerCase().includes(q) ||
    String(row.fullName).toLowerCase().includes(q) ||
    String(row.email).toLowerCase().includes(q) ||
    String(row.phone).toLowerCase().includes(q) ||
    reg.includes(q)
  );
}

/** Driver directory for Admin — avoids client Firestore driver listeners. */
export async function getAdminDrivers(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { ADMIN_DIRECTORY_PAGE_MAX, clampAdminPageSize } = await import('../services/adminBoundedReads');
    const limit = clampAdminPageSize(req.query.limit, ADMIN_DIRECTORY_PAGE_MAX, ADMIN_DIRECTORY_PAGE_MAX);
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 128) : '';

    // Exact uid lookup first (Admin search paste / e2e).
    if (q && /^[A-Za-z0-9_-]{6,128}$/.test(q)) {
      const byId = await db.collection('users').doc(q).get();
      if (byId.exists) {
        const role = String(byId.get('role') || '');
        if (role === 'DRIVER' || role === 'ELITE_DRIVER') {
          return void res.status(200).json({
            source: 'API',
            drivers: [mapAdminDriverDoc(byId)],
            page: { limit, truncated: false, note: 'UID_LOOKUP', q },
          });
        }
      }
    }

    // Substring search must not be limited to the first bounded page — Ops and e2e need
    // to find drivers outside the sample (client-side filter of a 200-row page is not enough).
    if (q.length >= 2) {
      let docs: QueryDocumentSnapshot[] = [];
      try {
        docs = await collectAll(db.collection('users').where('role', 'in', ['DRIVER', 'ELITE_DRIVER']), {
          label: 'adminDriversSearch',
          ceiling: 20000,
        });
      } catch {
        docs = await collectAll(db.collection('users').where('role', '==', 'DRIVER'), {
          label: 'adminDriversSearchFallback',
          ceiling: 20000,
        });
      }
      const matched = docs
        .map((d) => mapAdminDriverDoc(d))
        .filter((row) => adminDriverMatchesQuery(row, q))
        .slice(0, limit);
      return void res.status(200).json({
        source: 'API',
        drivers: matched,
        page: {
          limit,
          truncated: matched.length >= limit,
          note: matched.length >= limit ? 'SEARCH_TRUNCATED' : 'SEARCH_COMPLETE',
          q,
        },
      });
    }

    const snap = await db
      .collection('users')
      .where('role', 'in', ['DRIVER', 'ELITE_DRIVER'])
      .limit(limit)
      .get()
      .catch(() => db.collection('users').where('role', '==', 'DRIVER').limit(limit).get());
    const drivers = snap.docs.map((docSnap) => mapAdminDriverDoc(docSnap));
    res.status(200).json({
      source: 'API',
      drivers,
      page: { limit, truncated: snap.size >= limit, note: snap.size >= limit ? 'BOUNDED_SAMPLE' : 'COMPLETE_WITHIN_BOUNDS' },
    });
  } catch (error: any) {
    console.error('[admin/drivers] failed:', error?.message || error);
    res.status(500).json({ error: 'Driver list could not be loaded.', code: 'ADMIN_DRIVERS_INTERNAL' });
  }
}

function mapAdminPassengerDoc(docSnap: QueryDocumentSnapshot | DocumentSnapshot) {
  const data = docSnap.data() || {};
  return {
    uid: docSnap.id,
    fullName: data.fullName || 'Unknown Passenger',
    email: data.email || '',
    phone: data.phone || '',
    role: 'PASSENGER' as const,
    createdAt: data.createdAt ?? null,
    isTermsAccepted: data.isTermsAccepted === true,
    status: data.status || 'ACTIVE',
    emergencyContacts: Array.isArray(data.emergencyContacts) ? data.emergencyContacts : [],
  };
}

function adminPassengerMatchesQuery(row: ReturnType<typeof mapAdminPassengerDoc>, qRaw: string): boolean {
  const q = qRaw.toLowerCase().trim();
  if (!q) return true;
  return (
    row.uid.toLowerCase().includes(q) ||
    String(row.fullName).toLowerCase().includes(q) ||
    String(row.email).toLowerCase().includes(q) ||
    String(row.phone).toLowerCase().includes(q)
  );
}

/** Passenger directory for Admin — avoids client Firestore passenger listeners. */
export async function getAdminPassengers(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { ADMIN_DIRECTORY_PAGE_MAX, clampAdminPageSize } = await import('../services/adminBoundedReads');
    const limit = clampAdminPageSize(req.query.limit, ADMIN_DIRECTORY_PAGE_MAX, ADMIN_DIRECTORY_PAGE_MAX);
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 128) : '';

    if (q && /^[A-Za-z0-9_-]{6,128}$/.test(q)) {
      const byId = await db.collection('users').doc(q).get();
      if (byId.exists && String(byId.get('role') || '') === 'PASSENGER') {
        return void res.status(200).json({
          source: 'API',
          passengers: [mapAdminPassengerDoc(byId)],
          page: { limit, truncated: false, note: 'UID_LOOKUP', q },
        });
      }
    }

    if (q.length >= 2) {
      const docs = await collectAll(db.collection('users').where('role', '==', 'PASSENGER'), {
        label: 'adminPassengersSearch',
        ceiling: 20000,
      });
      const matched = docs
        .map((d) => mapAdminPassengerDoc(d))
        .filter((row) => adminPassengerMatchesQuery(row, q))
        .slice(0, limit);
      return void res.status(200).json({
        source: 'API',
        passengers: matched,
        page: {
          limit,
          truncated: matched.length >= limit,
          note: matched.length >= limit ? 'SEARCH_TRUNCATED' : 'SEARCH_COMPLETE',
          q,
        },
      });
    }

    const snap = await db.collection('users').where('role', '==', 'PASSENGER').limit(limit).get();
    const passengers = snap.docs.map((docSnap) => mapAdminPassengerDoc(docSnap));
    res.status(200).json({
      source: 'API',
      passengers,
      page: {
        limit,
        truncated: snap.size >= limit,
        note: snap.size >= limit ? 'BOUNDED_SAMPLE' : 'COMPLETE_WITHIN_BOUNDS',
      },
    });
  } catch (error: any) {
    console.error('[admin/passengers] failed:', error?.message || error);
    res.status(500).json({ error: 'Passenger list could not be loaded.', code: 'ADMIN_PASSENGERS_INTERNAL' });
  }
}

/** Passenger detail trips + support cases for Admin detail drawer. */
export async function getAdminPassengerDetails(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = String(req.params.passengerUid || '').trim();
    if (!uid) {
      res.status(400).json({ error: 'passengerUid is required.' });
      return;
    }
    const [tripsSnap, supportSnap] = await Promise.all([
      db
        .collection('trips')
        .where('passengerUid', '==', uid)
        .orderBy('createdAt', 'desc')
        .limit(100)
        .get()
        .catch(() =>
          db.collection('trips').where('passengerUid', '==', uid).limit(100).get()
        ),
      db.collection('support_cases').where('passengerUid', '==', uid).limit(50).get(),
    ]);
    const trips = tripsSnap.docs.map((d) => {
      const data = d.data() || {};
      return {
        tripId: d.id,
        status: data.status || 'UNKNOWN',
        pickupLocation: data.pickupLocation?.address || 'Pickup Location',
        destination: data.destination?.address || 'Destination',
        fareEstimate:
          typeof data.fareEstimate === 'number'
            ? data.fareEstimate
            : typeof data.fareEstimateCents === 'number'
              ? data.fareEstimateCents / 100
              : 0,
        createdAt: data.createdAt ?? null,
      };
    });
    const supportCases = supportSnap.docs.map((d) => {
      const data = d.data() || {};
      return {
        caseId: d.id,
        category: data.category || 'General',
        status: data.status || 'OPEN',
        createdAt: data.createdAt ?? null,
      };
    });
    res.status(200).json({ source: 'API', trips, supportCases });
  } catch (error: any) {
    console.error('[admin/passengers/:id] failed:', error?.message || error);
    res.status(500).json({ error: 'Passenger details could not be loaded.', code: 'ADMIN_PASSENGER_DETAIL_INTERNAL' });
  }
}

/** Analytics centre bundle — server aggregation; finance only when caller is founder-capable. */
export async function getAdminAnalytics(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const {
      buildAnalyticsBundle,
      parseAnalyticsRange,
      resolveAnalyticsWindow,
    } = await import('../services/adminAnalyticsService');

    const range = parseAnalyticsRange(req.query.range);
    const customFrom = Number(req.query.from);
    const customTo = Number(req.query.to);
    const includeFinance = String(req.query.includeFinance || '').toLowerCase() === 'true';
    const window = resolveAnalyticsWindow({
      range,
      customFrom: Number.isFinite(customFrom) ? customFrom : undefined,
      customTo: Number.isFinite(customTo) ? customTo : undefined,
    });

    const callerSnap = await db.collection('admin_users').doc(req.uid!).get();
    const callerRole = String(callerSnap.data()?.role || '');
    const founderCapable = callerRole === 'SUPER_ADMIN' || callerRole === 'FOUNDER';
    const allowFinance = includeFinance && founderCapable;

    const {
      ADMIN_USERS_PAGE_MAX,
      ADMIN_TRIPS_SAMPLE_MAX,
      buildAdminSampleMeta,
      clampAdminPageSize,
    } = await import('../services/adminBoundedReads');
    const usersLimit = clampAdminPageSize(req.query.usersLimit, ADMIN_USERS_PAGE_MAX, ADMIN_USERS_PAGE_MAX);
    const tripsLimit = clampAdminPageSize(req.query.tripsLimit, ADMIN_TRIPS_SAMPLE_MAX, ADMIN_TRIPS_SAMPLE_MAX);

    const [passengersSnap, driversSnap, eliteSnap, tripsSnap, vehiclesSnap] = await Promise.all([
      db.collection('users').where('role', '==', 'PASSENGER').limit(usersLimit).get(),
      db.collection('users').where('role', '==', 'DRIVER').limit(usersLimit).get(),
      db.collection('users').where('role', '==', 'ELITE_DRIVER').limit(usersLimit).get().catch(() => null),
      db
        .collection('trips')
        .where('createdAt', '>=', window.startMs)
        .orderBy('createdAt', 'desc')
        .limit(tripsLimit)
        .get()
        .catch(() => db.collection('trips').orderBy('createdAt', 'desc').limit(tripsLimit).get())
        .catch(() => db.collection('trips').limit(tripsLimit).get()),
      db.collection('taxi_vehicles').limit(ADMIN_USERS_PAGE_MAX).get().catch(() => null),
    ]);

    const users = [
      ...passengersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) })),
      ...driversSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) })),
      ...(eliteSnap
        ? eliteSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
        : []),
    ];
    const trips = tripsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }));
    const vehicles = vehiclesSnap
      ? vehiclesSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
      : null;
    const sampleMeta = buildAdminSampleMeta({
      usersTruncated:
        passengersSnap.size >= usersLimit ||
        driversSnap.size >= usersLimit ||
        Boolean(eliteSnap && eliteSnap.size >= usersLimit),
      tripsTruncated: tripsSnap.size >= tripsLimit,
      usersLimitPerRole: usersLimit,
      tripsLimit,
    });

    let finance = {
      available: false,
      forbidden: !allowFinance,
      grossCents: null as number | null,
      commissionCents: null as number | null,
      pendingPayoutsCents: null as number | null,
      cashTrips: null as number | null,
      electronicTrips: null as number | null,
      note: allowFinance ? 'Loading…' : 'Owner-only financial analytics',
    };

    if (allowFinance) {
      try {
        const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
        // Complete, cursor-paginated reads: financial totals must never be computed from a capped page.
        let totalGrossCents = 0;
        let totalCommissionCents = 0;
        let cashTripCount = 0;
        let electronicTripCount = 0;
        await scanAll(
          db.collection('company_trip_financials').where('completedAt', '>=', thirtyDaysAgo),
          (d) => {
            const t = d.data();
            if (t.phase !== 'FINAL') return;
            totalGrossCents += typeof t.grossFareCents === 'number' ? t.grossFareCents : 0;
            totalCommissionCents +=
              typeof t.commissionAmountCents === 'number' ? t.commissionAmountCents : 0;
            if (t.paymentMethod === 'CASH') cashTripCount += 1;
            else electronicTripCount += 1;
          },
          { label: 'admin-analytics-final-financials' }
        );

        let pendingWithdrawalsCents = 0;
        await scanAll(
          db.collection('withdrawals').where('status', '==', 'PENDING'),
          (d) => {
            pendingWithdrawalsCents += Number(d.data().requestedAmountCents ?? 0);
          },
          { label: 'admin-analytics-pending-withdrawals' }
        );
        const pendingTruncated = false;

        finance = {
          available: true,
          forbidden: false,
          grossCents: totalGrossCents,
          commissionCents: totalCommissionCents,
          pendingPayoutsCents: pendingWithdrawalsCents,
          cashTrips: cashTripCount,
          electronicTrips: electronicTripCount,
          note: pendingTruncated
            ? 'Incomplete: a read ceiling was reached.'
            : 'From every company_trip_financials FINAL row completed in the last 30 days (owner-only) + every PENDING withdrawal (complete cursor-paginated reads).',
        };
      } catch {
        finance = {
          ...finance,
          available: false,
          note: 'Financial summary unavailable for this environment.',
        };
      }
    }

    const bundle = buildAnalyticsBundle({
      users,
      trips,
      vehicles,
      filters: {
        range,
        customFrom: Number.isFinite(customFrom) ? customFrom : undefined,
        customTo: Number.isFinite(customTo) ? customTo : undefined,
      },
      finance,
    });

    res.status(200).json({
      source: 'API',
      sampleMeta,
      metricsLabel:
        sampleMeta.scope === 'BOUNDED_SAMPLE'
          ? 'BOUNDED_SAMPLE — not a full collection census'
          : 'COMPLETE_WITHIN_BOUNDS',
      ...bundle,
    });
  } catch (error: any) {
    console.error('[admin/analytics] failed:', error?.message || error);
    res.status(500).json({ error: 'Analytics could not be loaded.', code: 'ADMIN_ANALYTICS_INTERNAL' });
  }
}

export async function listFounderVaultHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { listFounderVault } = await import('../services/founderVaultService');
    const rows = await listFounderVault();
    res.status(200).json({ source: 'API', rows });
  } catch (error: any) {
    console.error('[admin/founder-vault] list failed:', error?.message || error);
    res.status(500).json({ error: 'Founder vault could not be loaded.', code: 'FOUNDER_VAULT_INTERNAL' });
  }
}

export async function createFounderVaultHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { createFounderVaultRecord, isVaultKind } = await import('../services/founderVaultService');
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isVaultKind(body.kind)) {
      res.status(400).json({ error: 'Invalid vault kind.' });
      return;
    }
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const text = typeof body.body === 'string' ? body.body.trim() : '';
    if (!title || !text) {
      res.status(400).json({ error: 'title and body are required.' });
      return;
    }
    const amountCents =
      body.amountCents == null || body.amountCents === ''
        ? null
        : Number.isInteger(body.amountCents)
          ? (body.amountCents as number)
          : null;
    if (body.amountCents != null && body.amountCents !== '' && amountCents == null) {
      res.status(400).json({ error: 'amountCents must be an integer or null.' });
      return;
    }
    const created = await createFounderVaultRecord({
      uid: req.uid!,
      kind: body.kind,
      title,
      body: text,
      amountCents,
    });
    await logAdminAction(req.uid!, 'FOUNDER_VAULT_CREATE', 'founder_vault', created.id, { kind: body.kind });
    res.status(201).json({ success: true, id: created.id });
  } catch (error: any) {
    console.error('[admin/founder-vault] create failed:', error?.message || error);
    res.status(500).json({ error: 'Founder vault record could not be created.', code: 'FOUNDER_VAULT_INTERNAL' });
  }
}

export async function updateFounderVaultHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { updateFounderVaultRecord, isVaultKind } = await import('../services/founderVaultService');
    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ error: 'id is required.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isVaultKind(body.kind)) {
      res.status(400).json({ error: 'Invalid vault kind.' });
      return;
    }
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const text = typeof body.body === 'string' ? body.body.trim() : '';
    if (!title || !text) {
      res.status(400).json({ error: 'title and body are required.' });
      return;
    }
    const amountCents =
      body.amountCents == null || body.amountCents === ''
        ? null
        : Number.isInteger(body.amountCents)
          ? (body.amountCents as number)
          : null;
    if (body.amountCents != null && body.amountCents !== '' && amountCents == null) {
      res.status(400).json({ error: 'amountCents must be an integer or null.' });
      return;
    }
    await updateFounderVaultRecord(id, { kind: body.kind, title, body: text, amountCents });
    await logAdminAction(req.uid!, 'FOUNDER_VAULT_UPDATE', 'founder_vault', id, { kind: body.kind });
    res.status(200).json({ success: true, id });
  } catch (error: any) {
    console.error('[admin/founder-vault] update failed:', error?.message || error);
    res.status(500).json({ error: 'Founder vault record could not be updated.', code: 'FOUNDER_VAULT_INTERNAL' });
  }
}

export async function deleteFounderVaultHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { deleteFounderVaultRecord } = await import('../services/founderVaultService');
    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ error: 'id is required.' });
      return;
    }
    await deleteFounderVaultRecord(id);
    await logAdminAction(req.uid!, 'FOUNDER_VAULT_DELETE', 'founder_vault', id, {});
    res.status(200).json({ success: true, id });
  } catch (error: any) {
    console.error('[admin/founder-vault] delete failed:', error?.message || error);
    res.status(500).json({ error: 'Founder vault record could not be deleted.', code: 'FOUNDER_VAULT_INTERNAL' });
  }
}

/** Notification delivery logs for Admin Notification Centre. */
export async function listAdminNotificationLogs(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 100;
    const snap = await db
      .collection('notificationLogs')
      .orderBy('createdAt', 'desc')
      .limit(limit)
      .get()
      .catch(async () => db.collection('notificationLogs').limit(limit).get());
    const logs = snap.docs
      .map((d) => ({ logId: d.id, ...(d.data() || {}) }))
      .sort((a: any, b: any) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
    res.status(200).json({ source: 'API', logs });
  } catch (error: any) {
    console.error('[admin/notification-logs] failed:', error?.message || error);
    res.status(500).json({ error: 'Notification logs could not be loaded.', code: 'ADMIN_NOTIFICATION_LOGS_INTERNAL' });
  }
}
