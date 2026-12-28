/**
 * Renewal Centre — pure policy (no Firestore). Shared vocabulary for every renewable item:
 * Elite Scan verification, the SA vehicle operating licence, driver licence, PrDP, vehicle licence disc,
 * insurance and the Elite Go operating disc.
 *
 * Nothing here decides legal requirements. Whether a document is mandatory is configuration
 * (see `RenewalPolicyConfig`), and uncertain situations resolve to manual review, never to auto-rejection.
 */

export type RenewalStatus =
  | 'VALID'
  | 'DUE_SOON'
  | 'RENEWAL_REQUIRED'
  | 'EXPIRED'
  | 'AWAITING_REVIEW'
  | 'ACTION_REQUIRED'
  | 'REJECTED';

export const RENEWAL_STATUS_LABEL: Record<RenewalStatus, string> = {
  VALID: 'Valid',
  DUE_SOON: 'Due soon',
  RENEWAL_REQUIRED: 'Renewal required',
  EXPIRED: 'Expired',
  AWAITING_REVIEW: 'Awaiting review',
  ACTION_REQUIRED: 'Action required',
  REJECTED: 'Rejected',
};

/** Higher = more urgent. Used to pick the single "next required action". */
export const RENEWAL_STATUS_PRIORITY: Record<RenewalStatus, number> = {
  EXPIRED: 70,
  REJECTED: 60,
  ACTION_REQUIRED: 50,
  RENEWAL_REQUIRED: 40,
  DUE_SOON: 30,
  AWAITING_REVIEW: 20,
  VALID: 0,
};

export const DEFAULT_REMINDER_DAYS: readonly number[] = [30, 14, 7, 1, 0];
export const DEFAULT_DUE_SOON_DAYS = 30;
export const DEFAULT_RENEWAL_REQUIRED_DAYS = 7;

export type OperatingLicenceEnforcement = 'TRACK_ONLY' | 'ENFORCE' | 'REQUIRE';
export type OperatingLicenceAudience = 'DRIVER' | 'TAXI' | 'FLEET';

export interface RenewalPolicyConfig {
  reminderDays: number[];
  dueSoonDays: number;
  renewalRequiredDays: number;
  /**
   * TRACK_ONLY: record and remind, never block.  ENFORCE: block when a record exists and is not valid (expired,
   * rejected, unresolved mismatch).  REQUIRE: additionally block when there is no approved record.
   * Defaults are conservative and owner-confirmable; they do NOT assert a legal position.
   */
  operatingLicence: Record<OperatingLicenceAudience, OperatingLicenceEnforcement>;
  /** Maximum automatic delivery attempts per reminder before it is left as FAILED for staff to see. */
  maxDeliveryAttempts: number;
}

export const DEFAULT_RENEWAL_POLICY: RenewalPolicyConfig = {
  reminderDays: [...DEFAULT_REMINDER_DAYS],
  dueSoonDays: DEFAULT_DUE_SOON_DAYS,
  renewalRequiredDays: DEFAULT_RENEWAL_REQUIRED_DAYS,
  operatingLicence: { DRIVER: 'TRACK_ONLY', TAXI: 'ENFORCE', FLEET: 'ENFORCE' },
  maxDeliveryAttempts: 3,
};

/** Sanitises stored configuration; anything invalid falls back to the default (never throws). */
export function mergeRenewalPolicy(raw: unknown): RenewalPolicyConfig {
  const base: RenewalPolicyConfig = {
    ...DEFAULT_RENEWAL_POLICY,
    reminderDays: [...DEFAULT_REMINDER_DAYS],
    operatingLicence: { ...DEFAULT_RENEWAL_POLICY.operatingLicence },
  };
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Record<string, any>;
  if (Array.isArray(r.reminderDays)) {
    const days = [...new Set(r.reminderDays.map(Number))].filter((n) => Number.isInteger(n) && n >= 0 && n <= 365);
    if (days.length > 0 && days.length <= 10) base.reminderDays = days.sort((a, b) => b - a);
  }
  const due = Number(r.dueSoonDays);
  if (Number.isInteger(due) && due >= 1 && due <= 365) base.dueSoonDays = due;
  const req = Number(r.renewalRequiredDays);
  if (Number.isInteger(req) && req >= 0 && req < base.dueSoonDays) base.renewalRequiredDays = req;
  const attempts = Number(r.maxDeliveryAttempts);
  if (Number.isInteger(attempts) && attempts >= 1 && attempts <= 10) base.maxDeliveryAttempts = attempts;
  const ol = r.operatingLicence;
  if (ol && typeof ol === 'object') {
    for (const a of ['DRIVER', 'TAXI', 'FLEET'] as const) {
      if (['TRACK_ONLY', 'ENFORCE', 'REQUIRE'].includes(ol[a])) base.operatingLicence[a] = ol[a];
    }
  }
  return base;
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
export function isRealYmd(value: unknown): value is string {
  if (typeof value !== 'string' || !YMD.test(value)) return false;
  const dt = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === value;
}
export function daysUntil(todayYmd: string, expiryYmd: string): number {
  return Math.round((Date.parse(`${expiryYmd}T00:00:00Z`) - Date.parse(`${todayYmd}T00:00:00Z`)) / 86_400_000);
}

export type SubmissionState = 'NONE' | 'SUBMITTED' | 'REJECTED' | 'CORRECTIONS_REQUESTED';

export interface ClassifyInput {
  /** Authoritative (staff-approved) expiry. Never a client-supplied date. */
  approvedExpiry: string | null;
  today: string;
  /** Most recent submission state (a pending/rejected/corrections renewal request). */
  submission: SubmissionState;
  rejectionReason?: string | null;
  config?: Pick<RenewalPolicyConfig, 'dueSoonDays' | 'renewalRequiredDays'>;
  /** What to call the thing in sentences ("Operating licence"). */
  label: string;
}

export interface Classified {
  status: RenewalStatus;
  /** Valid for operating right now (verified and not past its expiry). An upload alone is NEVER valid. */
  validNow: boolean;
  daysUntil: number | null;
  /** A renewal is awaiting staff review while the current document may still be valid. */
  pendingReview: boolean;
  nextAction: string;
}

/**
 * One classification used everywhere. An upload is not an approval: only an approved, unexpired date makes an item
 * valid. A pending replacement never makes an expired document valid, and never hides that it is expired.
 */
export function classifyRenewal(input: ClassifyInput): Classified {
  const cfg = input.config ?? DEFAULT_RENEWAL_POLICY;
  const { label, today } = input;
  const hasApproved = isRealYmd(input.approvedExpiry);
  const days = hasApproved ? daysUntil(today, input.approvedExpiry as string) : null;
  const unexpired = days !== null && days >= 0;
  const pending = input.submission === 'SUBMITTED';

  if (unexpired) {
    let status: RenewalStatus = 'VALID';
    if (days! <= cfg.renewalRequiredDays) status = 'RENEWAL_REQUIRED';
    else if (days! <= cfg.dueSoonDays) status = 'DUE_SOON';
    let nextAction: string;
    if (pending) {
      nextAction = `Your renewal is waiting for review. Your current ${label.toLowerCase()} stays valid until ${input.approvedExpiry}.`;
    } else if (input.submission === 'CORRECTIONS_REQUESTED') {
      nextAction = `We need a correction to your renewal. Open it, fix what we asked for and send it again.`;
    } else if (input.submission === 'REJECTED' && status !== 'VALID') {
      nextAction = `Your last renewal was not accepted${input.rejectionReason ? `: ${input.rejectionReason}` : ''}. Send a new one before ${input.approvedExpiry}.`;
    } else if (status === 'VALID') {
      nextAction = 'Nothing to do. We will remind you before it expires.';
    } else if (status === 'DUE_SOON') {
      nextAction = `Expires in ${days} day${days === 1 ? '' : 's'} (${input.approvedExpiry}). Upload your renewed document when you have it.`;
    } else {
      nextAction = days === 0 ? `Expires today. Upload your renewed ${label.toLowerCase()} now.` : `Expires in ${days} day${days === 1 ? '' : 's'}. Upload your renewed ${label.toLowerCase()} now so you can keep working.`;
    }
    return { status, validNow: true, daysUntil: days, pendingReview: pending, nextAction };
  }

  // Not valid now: expired, never approved, or approval withdrawn.
  if (pending) {
    return {
      status: 'AWAITING_REVIEW',
      validNow: false,
      daysUntil: days,
      pendingReview: true,
      nextAction: hasApproved
        ? `Your ${label.toLowerCase()} expired on ${input.approvedExpiry}. Your renewal is waiting for review. It only counts once it is approved.`
        : `Your ${label.toLowerCase()} is waiting for review. An upload is not an approval — we will tell you as soon as it is checked.`,
    };
  }
  if (input.submission === 'CORRECTIONS_REQUESTED') {
    return { status: 'ACTION_REQUIRED', validNow: false, daysUntil: days, pendingReview: false, nextAction: `We need a correction to your ${label.toLowerCase()}. Open it, fix what we asked for and send it again.` };
  }
  if (input.submission === 'REJECTED') {
    return {
      status: 'REJECTED',
      validNow: false,
      daysUntil: days,
      pendingReview: false,
      nextAction: `${hasApproved ? `Your previous ${label.toLowerCase()} expired on ${input.approvedExpiry}, and the renewal was not accepted` : `Your ${label.toLowerCase()} was not accepted`}${input.rejectionReason ? `: ${input.rejectionReason}` : ''}. Upload a new, clear photo of the correct document.`,
    };
  }
  if (hasApproved) {
    return {
      status: 'EXPIRED',
      validNow: false,
      daysUntil: days,
      pendingReview: false,
      nextAction: `Your ${label.toLowerCase()} expired on ${input.approvedExpiry}. Upload your renewed document to start working again.`,
    };
  }
  return { status: 'ACTION_REQUIRED', validNow: false, daysUntil: null, pendingReview: false, nextAction: `We do not have ${/^[aeiou]/i.test(label) ? 'an' : 'a'} ${label.startsWith('Elite') ? label : label.toLowerCase()} on record yet. Upload a clear photo of it.` };
}

/* ------------------------------------------------------------------ image quality assistant */

export interface ImageMetrics {
  mime: string;
  width: number;
  height: number;
  bytes: number;
  /** Variance of the Laplacian (higher is sharper). Optional: measured in the browser/app. */
  sharpness?: number;
  /** Mean luminance 0–255. */
  brightness?: number;
  /** Whether the document edges were found fully inside the frame. */
  fullyInFrame?: boolean;
  /** Pixels of rotation needed (0 = upright). */
  rotationDegrees?: number;
}

export interface QualityIssue {
  code: string;
  severity: 'WARN' | 'RETAKE';
  message: string;
}
export interface QualityReport {
  verdict: 'OK' | 'WARN' | 'RETAKE';
  issues: QualityIssue[];
  /** Always shown with the result: this is not an approval and not OCR. */
  disclaimer: string;
  ocr: 'NOT_CONFIGURED';
}

const ACCEPTED_MIME = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

/**
 * A photo-quality check only. It never reads the document and never approves anything. Measurements come from the
 * client; because they are client-reported they only ever produce advice, and staff review is unaffected.
 */
export function assessImageQuality(m: ImageMetrics): QualityReport {
  const issues: QualityIssue[] = [];
  const add = (code: string, severity: QualityIssue['severity'], message: string) => issues.push({ code, severity, message });
  if (!ACCEPTED_MIME.includes(String(m.mime).toLowerCase())) {
    add('UNSUPPORTED_TYPE', 'RETAKE', 'Use a JPG, PNG, WebP photo or a PDF.');
  }
  const isPdf = String(m.mime).toLowerCase() === 'application/pdf';
  if (!Number.isFinite(m.bytes) || m.bytes <= 0) add('EMPTY_FILE', 'RETAKE', 'The file is empty. Choose the photo again.');
  else if (m.bytes > 12 * 1024 * 1024) add('FILE_TOO_LARGE', 'RETAKE', 'The file is too large. Take the photo again at a lower quality setting (under 12 MB).');
  else if (m.bytes < 30 * 1024 && !isPdf) add('FILE_TOO_SMALL', 'RETAKE', 'The photo is very small, so the writing is probably not readable. Take it again closer to the document.');
  if (!isPdf) {
    const shortSide = Math.min(Number(m.width) || 0, Number(m.height) || 0);
    if (shortSide < 600) add('LOW_RESOLUTION', 'RETAKE', 'The photo is too small to read. Move closer so the document fills the frame.');
    else if (shortSide < 1000) add('LOW_RESOLUTION', 'WARN', 'The photo is a little small. A closer photo makes the writing easier to read.');
    if (typeof m.sharpness === 'number') {
      if (m.sharpness < 40) add('BLURRY', 'RETAKE', 'The photo is blurry. Hold your phone steady and let it focus before you take it.');
      else if (m.sharpness < 80) add('BLURRY', 'WARN', 'The photo looks slightly blurry. Try again if the writing is hard to read.');
    }
    if (typeof m.brightness === 'number') {
      if (m.brightness < 50) add('TOO_DARK', 'RETAKE', 'The photo is too dark. Move to better light.');
      else if (m.brightness > 225) add('TOO_BRIGHT', 'RETAKE', 'The photo is too bright or has glare. Tilt the document slightly to avoid reflections.');
    }
    if (m.fullyInFrame === false) add('CUT_OFF', 'RETAKE', 'Part of the document is cut off. Make sure all four corners are in the photo.');
    if (typeof m.rotationDegrees === 'number' && Math.abs(m.rotationDegrees) >= 20) {
      add('NOT_UPRIGHT', 'WARN', 'The document looks tilted or upside down. Rotate your phone or the photo so the text reads upright.');
    }
  }
  const verdict: QualityReport['verdict'] = issues.some((i) => i.severity === 'RETAKE') ? 'RETAKE' : issues.length ? 'WARN' : 'OK';
  return {
    verdict,
    issues,
    ocr: 'NOT_CONFIGURED',
    disclaimer:
      'This is a photo-quality check only. It does not read your document and it is not an approval — Elite Go staff still review every document.',
  };
}
