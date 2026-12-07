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
  if (!newStatus || !['ACTIVE', 'SUSPENDED'].includes(newStatus)) {
    res.status(400).json({ error: "Status must be 'ACTIVE' or 'SUSPENDED'." });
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
  await db.runTransaction(async (transaction) => {
    transaction.update(userRef, {
      status: newStatus,
      accountStatus: newStatus,
      suspensionReason: newStatus === 'SUSPENDED' ? trimmedReason : FieldValue.delete(),
      suspendedAt: newStatus === 'SUSPENDED' ? now : FieldValue.delete(),
      reactivatedAt: newStatus === 'ACTIVE' ? now : FieldValue.delete(),
      updatedAt: now,
      isOnline: newStatus === 'SUSPENDED' ? false : userData.isOnline === true,
    });
  });

  await logAdminAction(adminUid, `UPDATE_DRIVER_ACCOUNT_${newStatus}`, 'users', trimmedUid, {
    status: newStatus,
    reason: trimmedReason,
    previousStatus: userData.accountStatus || userData.status || null,
  });

  res.status(200).json({
    success: true,
    driverUid: trimmedUid,
    status: newStatus,
    accountStatus: newStatus,
    reason: trimmedReason,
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

  res.status(201).json({
    success: true,
    uid,
    email,
    role,
    status: 'INVITED',
    note: 'Temporary password set for first sign-in. Account stays inactive until activation. Do not claim email delivery unless a mail provider is configured.',
    emailDelivery: process.env.SMTP_HOST ? 'ATTEMPTED' : 'NOT_CONFIGURED',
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
