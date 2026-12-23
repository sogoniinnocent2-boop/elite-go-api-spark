import crypto from 'crypto';
import { db } from '../config/firebase';
import { notifyTripStarted } from './notificationService';
import { commitPickupVerified } from './tripLifecycle';

/**
 * Pickup QR credential — the second way to verify boarding (alongside the 4-digit PIN).
 *
 * Both methods end in the same server-authoritative commit (`commitPickupVerified`), so a QR scan
 * and a PIN entry produce the identical boarding result. Neither touches payment/cash state.
 *
 * Credential model:
 *  - 256-bit CSPRNG token, shown to the driver as a QR. It carries NO personal data and NO booking id.
 *  - Only the SHA-256 of the token is stored (trips/{id}/secure/pickupQr). The passenger's client holds the
 *    only copy of the plaintext; the assigned driver can never read it from Firestore.
 *  - Short TTL, single use, bound to (trip, passenger, assigned driver). Re-issuing supersedes the old token.
 *  - Reassignment/cancel/expiry revoke implicitly: verification re-checks the live trip on every attempt.
 *  - QR failures have their own attempt counter so QR abuse can never lock out the PIN fallback.
 *  - Every attempt is audited in `pickupVerificationAudit` (never the token).
 */

export const QR_TOKEN_PREFIX = 'EGPQ1.';
export const QR_TTL_MS = 90_000;
export const MAX_QR_ATTEMPTS = 8;
export const MAX_QR_ISSUES_PER_TRIP = 40;

export class PickupQrError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'PickupQrError';
  }
}

const ELIGIBLE_STATUSES = ['ACCEPTED', 'ARRIVED'];

export function hashQrToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Accepts the raw token or the full scanned payload (`EGPQ1.<token>`). Returns null when malformed. */
export function normaliseScannedToken(scanned: unknown): string | null {
  if (typeof scanned !== 'string') return null;
  let t = scanned.trim();
  if (t.startsWith(QR_TOKEN_PREFIX)) t = t.slice(QR_TOKEN_PREFIX.length);
  return /^[A-Za-z0-9_-]{43}$/.test(t) ? t : null; // 32 bytes, base64url, unpadded
}

function safeEqualHex(a: string, b: string): boolean {
  return a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

type AuditResult = 'SUCCESS' | 'REJECTED';

function writeAudit(
  transaction: FirebaseFirestore.Transaction,
  entry: { tripId: string; driverUid: string; result: AuditResult; reason: string; at: number }
): void {
  transaction.set(db.collection('pickupVerificationAudit').doc(), {
    ...entry,
    method: 'QR',
  });
}

/** Passenger: obtain a fresh pickup QR credential for their own active booking. */
export async function issuePickupQr(tripId: string, passengerUid: string) {
  return db.runTransaction(async (transaction) => {
    const tripRef = db.collection('trips').doc(tripId);
    const qrRef = tripRef.collection('secure').doc('pickupQr');
    const [tripSnap, qrSnap] = await Promise.all([transaction.get(tripRef), transaction.get(qrRef)]);
    if (!tripSnap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const trip = tripSnap.data()!;
    if (trip.passengerUid !== passengerUid) {
      throw new Error('PERMISSION_DENIED: Only the passenger on this booking can show its pickup QR.');
    }
    if (!ELIGIBLE_STATUSES.includes(String(trip.status)) || typeof trip.driverUid !== 'string' || !trip.driverUid) {
      throw new Error(
        'FAILED_PRECONDITION: A pickup QR is available once a driver has accepted and before the trip starts.'
      );
    }
    const prev = qrSnap.exists ? qrSnap.data()! : {};
    const issueCount = typeof prev.issueCount === 'number' ? prev.issueCount : 0;
    if (issueCount >= MAX_QR_ISSUES_PER_TRIP) {
      throw new PickupQrError(429, 'QR_ISSUE_LIMIT', 'Too many QR refreshes for this booking. Use your 4-digit PIN or contact support.');
    }

    const now = Date.now();
    const token = crypto.randomBytes(32).toString('base64url');
    transaction.set(qrRef, {
      tokenHash: hashQrToken(token),
      driverUid: trip.driverUid,
      passengerUid,
      issuedAt: now,
      expiresAt: now + QR_TTL_MS,
      usedAt: null,
      issueCount: issueCount + 1,
    });
    return {
      success: true as const,
      tripId,
      token,
      payload: `${QR_TOKEN_PREFIX}${token}`,
      issuedAt: now,
      expiresAt: now + QR_TTL_MS,
      ttlMs: QR_TTL_MS,
    };
  });
}

type Rejection = { rejected: PickupQrError; countAttempt: boolean };

/** Driver: verify a scanned passenger QR for the booking they have open. */
export async function verifyPickupQrTrusted(tripId: string, driverUid: string, scanned: unknown) {
  const token = normaliseScannedToken(scanned);
  if (!token) {
    throw new PickupQrError(400, 'QR_MALFORMED', 'That is not an Elite Go pickup QR. Try again or use the 4-digit PIN.');
  }

  const outcome = await db.runTransaction(async (transaction) => {
    const tripRef = db.collection('trips').doc(tripId);
    const qrRef = tripRef.collection('secure').doc('pickupQr');
    const [tripSnap, qrSnap] = await Promise.all([transaction.get(tripRef), transaction.get(qrRef)]);
    const now = Date.now();
    const audit = (result: AuditResult, reason: string) =>
      writeAudit(transaction, { tripId, driverUid, result, reason, at: now });

    // Returned (not thrown) so the audit row and attempt counter commit with the transaction.
    const reject = (reason: string, err: PickupQrError, countAttempt: boolean, trip?: FirebaseFirestore.DocumentData): Rejection => {
      audit('REJECTED', reason);
      if (countAttempt && trip) {
        const attempts = typeof trip.qrAttempts === 'number' ? trip.qrAttempts : 0;
        transaction.update(tripRef, { qrAttempts: attempts + 1, updatedAt: now });
      }
      return { rejected: err, countAttempt };
    };

    if (!tripSnap.exists) {
      throw new Error('NOT_FOUND: Trip not found.');
    }
    const trip = tripSnap.data()!;

    if (trip.driverUid !== driverUid) {
      return reject(
        'WRONG_DRIVER',
        new PickupQrError(403, 'QR_WRONG_DRIVER', 'Only the assigned driver can verify this passenger.'),
        false
      );
    }
    if (!ELIGIBLE_STATUSES.includes(String(trip.status))) {
      const code = trip.status === 'IN_PROGRESS' ? 'QR_ALREADY_USED' : 'QR_TRIP_NOT_BOARDABLE';
      const msg =
        trip.status === 'IN_PROGRESS'
          ? 'This trip has already started. Pickup was already verified.'
          : `This booking cannot be boarded (status: ${trip.status}).`;
      return reject(`TRIP_STATUS_${trip.status}`, new PickupQrError(409, code, msg), false);
    }

    const attempts = typeof trip.qrAttempts === 'number' ? trip.qrAttempts : 0;
    if (attempts >= MAX_QR_ATTEMPTS) {
      return reject(
        'QR_LOCKED',
        new PickupQrError(429, 'QR_LOCKED', 'Too many invalid QR scans. Use the passenger\'s 4-digit PIN instead.'),
        false
      );
    }

    const cred = qrSnap.exists ? qrSnap.data()! : null;
    if (!cred || typeof cred.tokenHash !== 'string') {
      return reject(
        'NO_CREDENTIAL',
        new PickupQrError(400, 'QR_INVALID', 'This QR is not valid for this booking.'),
        true,
        trip
      );
    }
    // Credential bound to the driver/passenger it was issued for: a reassignment revokes it.
    if (cred.driverUid !== trip.driverUid || cred.passengerUid !== trip.passengerUid) {
      return reject(
        'REVOKED',
        new PickupQrError(409, 'QR_REVOKED', 'This QR was issued before the booking changed. Ask the passenger to refresh it.'),
        false
      );
    }
    if (!safeEqualHex(cred.tokenHash, hashQrToken(token))) {
      return reject(
        'TOKEN_MISMATCH',
        new PickupQrError(400, 'QR_INVALID', 'This QR is not valid for this booking.'),
        true,
        trip
      );
    }
    // The token itself is genuine from here on.
    if (cred.usedAt != null) {
      return reject(
        'REPLAYED',
        new PickupQrError(409, 'QR_ALREADY_USED', 'This QR has already been used.'),
        true,
        trip
      );
    }
    if (typeof cred.expiresAt !== 'number' || now >= cred.expiresAt) {
      return reject(
        'EXPIRED',
        new PickupQrError(410, 'QR_EXPIRED', 'This QR has expired. Ask the passenger to refresh it.'),
        false
      );
    }

    // Single use is enforced inside this transaction: a concurrent scan retries, then sees usedAt/IN_PROGRESS.
    transaction.update(qrRef, { usedAt: now, usedBy: driverUid });
    audit('SUCCESS', 'VERIFIED');
    return { ok: commitPickupVerified(transaction, tripId, tripRef, trip, 'QR', now) };
  });

  if ('rejected' in outcome) throw outcome.rejected;
  if (outcome.ok.passengerUid) {
    notifyTripStarted(tripId, outcome.ok.passengerUid as string).catch(() => {});
  }
  return outcome.ok;
}
