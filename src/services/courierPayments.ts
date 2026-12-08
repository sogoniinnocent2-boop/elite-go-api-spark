/**
 * Elite Courier sandbox card payment + earnings helpers.
 * Pilot only — never claims a real PSP charge or bank payout.
 */
import crypto from 'crypto';

export type CourierPaymentStatus =
  | 'SANDBOX_UNPAID'
  | 'SANDBOX_AUTHORIZED'
  | 'SANDBOX_CAPTURED'
  | 'SANDBOX_CANCELLED'
  | 'SANDBOX_REFUNDED';

export type CourierPayoutStatus =
  | 'SANDBOX_PENDING_DELIVERY'
  | 'NOT_PAYABLE'
  | 'SANDBOX_PENDING_PAYOUT'
  | 'SANDBOX_PAID_OUT'
  | 'FORFEITED';

export type CourierRefundStatus =
  | 'NONE'
  | 'NOT_ELIGIBLE'
  | 'ELIGIBLE'
  | 'REQUESTED'
  | 'SANDBOX_REFUNDED'
  | 'DENIED';

export const COURIER_FAIL_CODES = [
  'RECIPIENT_UNAVAILABLE',
  'INCORRECT_ADDRESS',
  'UNSAFE_COLLECTION',
  'UNSAFE_DELIVERY',
  'PARCEL_DAMAGED',
  'SUSPECTED_PROHIBITED',
  'DRIVER_UNABLE_TO_COMPLETE',
  'CUSTOMER_CANCELLED',
  'OTHER',
] as const;

export type CourierFailCode = (typeof COURIER_FAIL_CODES)[number];

/** Configurable commission; locked onto each booking at create. */
export function resolveCourierCommissionRatePercent(): number {
  const raw = Number(process.env.COURIER_COMMISSION_RATE_PERCENT ?? 10);
  if (!Number.isFinite(raw)) return 10;
  return Math.min(100, Math.max(0, Math.round(raw * 100) / 100));
}

export function courierFinancials(fareZar: number, ratePercent = resolveCourierCommissionRatePercent()) {
  const fare = Math.round(Number(fareZar) * 100) / 100;
  const commissionAmountZar = Math.round(fare * (ratePercent / 100) * 100) / 100;
  const driverNetZar = Math.round((fare - commissionAmountZar) * 100) / 100;
  return {
    passengerPriceZar: fare,
    commissionRatePercent: ratePercent,
    commissionAmountZar,
    driverNetZar,
  };
}

export function financialAuditSnapshot(opts: {
  passengerPriceZar: number;
  commissionAmountZar: number | null;
  driverNetZar: number | null;
  paymentStatus: CourierPaymentStatus | string | null;
  payoutStatus: CourierPayoutStatus | string | null;
  refundStatus: CourierRefundStatus | string | null;
  sandboxPaymentId?: string | null;
  sandboxCaptureId?: string | null;
  sandboxRefundId?: string | null;
}) {
  const passenger = Number(opts.passengerPriceZar || 0);
  const commission = opts.commissionAmountZar == null ? null : Number(opts.commissionAmountZar);
  const net = opts.driverNetZar == null ? null : Number(opts.driverNetZar);
  const balances =
    commission != null && net != null
      ? Math.abs(passenger - (commission + net)) < 0.02
      : null;
  return {
    passengerPriceZar: passenger,
    platformCommissionZar: commission,
    driverNetZar: net,
    paymentStatus: opts.paymentStatus ?? null,
    payoutStatus: opts.payoutStatus ?? null,
    refundStatus: opts.refundStatus ?? null,
    sandboxPaymentId: opts.sandboxPaymentId ?? null,
    sandboxCaptureId: opts.sandboxCaptureId ?? null,
    sandboxRefundId: opts.sandboxRefundId ?? null,
    reconciles: balances,
    note:
      balances === true
        ? 'passengerPrice = commission + driverNet (sandbox ledger)'
        : balances === false
          ? 'MISMATCH — do not trust UI totals'
          : 'Commission/net not settled yet',
  };
}

export function newSandboxAuthId(): string {
  return `sandbox_auth_${crypto.randomBytes(8).toString('hex')}`;
}

export function newSandboxCaptureId(): string {
  return `sandbox_capture_${crypto.randomBytes(8).toString('hex')}`;
}

export function newSandboxRefundId(): string {
  return `sandbox_refund_${crypto.randomBytes(8).toString('hex')}`;
}

/** Void an authorised-but-uncaptured sandbox payment (cancel / fail before capture). */
export function voidAuthorisedPaymentPatch(reason: string) {
  return {
    paymentStatus: 'SANDBOX_CANCELLED' as CourierPaymentStatus,
    paymentVoidedAt: Date.now(),
    paymentVoidReason: String(reason || '').slice(0, 300),
    payoutStatus: 'NOT_PAYABLE' as CourierPayoutStatus,
    driverEarningsZar: null,
    driverPayableBalanceZar: 0,
    refundStatus: 'NOT_ELIGIBLE' as CourierRefundStatus,
    paymentSandboxNote:
      'TEST/SANDBOX authorisation voided — not captured. Not a real refund or bank reversal.',
  };
}

/** Capture once on successful delivery. Caller must enforce idempotency. */
export function captureOnDeliverPatch(fareZar: number, ratePercent: number) {
  const fin = courierFinancials(fareZar, ratePercent);
  return {
    paymentStatus: 'SANDBOX_CAPTURED' as CourierPaymentStatus,
    sandboxCaptureId: newSandboxCaptureId(),
    paymentCapturedAt: Date.now(),
    commissionRatePercent: fin.commissionRatePercent,
    commissionAmountZar: fin.commissionAmountZar,
    driverNetZar: fin.driverNetZar,
    /** Accrued earnings ≠ bank payout. */
    driverEarningsZar: fin.driverNetZar,
    driverPayableBalanceZar: fin.driverNetZar,
    payoutStatus: 'SANDBOX_PENDING_PAYOUT' as CourierPayoutStatus,
    payoutCompletedAt: null,
    refundStatus: 'NONE' as CourierRefundStatus,
    paymentSandboxNote:
      'TEST/SANDBOX card capture on delivery — not a real settlement. Payout is not a bank transfer.',
  };
}

export function sandboxRefundPatch(reason: string) {
  return {
    paymentStatus: 'SANDBOX_REFUNDED' as CourierPaymentStatus,
    sandboxRefundId: newSandboxRefundId(),
    refundStatus: 'SANDBOX_REFUNDED' as CourierRefundStatus,
    refundedAt: Date.now(),
    refundReason: String(reason || '').slice(0, 300),
    payoutStatus: 'FORFEITED' as CourierPayoutStatus,
    driverPayableBalanceZar: 0,
    paymentSandboxNote:
      'TEST/SANDBOX refund recorded after capture — not a live PSP reversal. Admin confirmation required for real money.',
  };
}

export function parseFailCode(raw: unknown): CourierFailCode {
  const v = String(raw || '').toUpperCase();
  if ((COURIER_FAIL_CODES as readonly string[]).includes(v)) return v as CourierFailCode;
  return 'OTHER';
}

/** Evidence path must be under the actor's courier evidence prefix. */
export function assertCourierEvidencePath(storagePath: string, uid: string, deliveryId: string) {
  const path = String(storagePath || '').trim();
  if (!path || path.includes('..') || path.startsWith('local://')) {
    throw Object.assign(
      new Error('INVALID_ARGUMENT: Evidence must be a cloud storage path, not local://.'),
      { status: 400, code: 'EVIDENCE_CLOUD_REQUIRED' }
    );
  }
  const prefix = `elite_courier_evidence/${uid}/${deliveryId}/`;
  const altPrefix = `elite_courier_evidence/${deliveryId}/`;
  if (!path.startsWith(prefix) && !path.startsWith(altPrefix) && !path.startsWith('https://')) {
    throw Object.assign(
      new Error(`INVALID_ARGUMENT: Evidence path must start with ${prefix} or https://.`),
      { status: 400, code: 'EVIDENCE_PATH_INVALID' }
    );
  }
  if (path.length > 500) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Evidence path too long.'), { status: 400 });
  }
  return path;
}

export function validatePhotoRefsForCourier(refs: string[]): string[] {
  const out = (Array.isArray(refs) ? refs : []).map((p) => String(p).trim()).filter(Boolean).slice(0, 5);
  for (const p of out) {
    if (p.startsWith('local://')) {
      throw Object.assign(
        new Error(
          'INVALID_ARGUMENT: Elite Courier rejects local:// photo references. Upload to cloud storage first.'
        ),
        { status: 400, code: 'PHOTO_CLOUD_REQUIRED' }
      );
    }
    if (
      !p.startsWith('https://') &&
      !p.startsWith('gs://') &&
      !p.startsWith('elite_courier_evidence/')
    ) {
      throw Object.assign(
        new Error(
          'INVALID_ARGUMENT: Photo refs must be https://, gs://, or elite_courier_evidence/ storage paths.'
        ),
        { status: 400, code: 'PHOTO_REF_INVALID' }
      );
    }
    if (p.length > 400) {
      throw Object.assign(new Error('INVALID_ARGUMENT: Photo ref too long.'), { status: 400 });
    }
  }
  return out;
}

/** Pre-booking packaging upload path (no deliveryId yet). */
export function packagingUploadPath(passengerUid: string, fileName = `packaging_${Date.now()}.jpg`) {
  const safe = String(fileName).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  return `elite_courier_evidence/${passengerUid}/pending/${safe}`;
}
