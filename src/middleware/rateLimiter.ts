import rateLimit from 'express-rate-limit';
import type { Request } from 'express';

export const sensitiveOperationLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30, // limit each IP to 30 requests per windowMs
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' }
});

/**
 * Dedicated limiter for assigned-driver live GPS.
 * Keyed by authenticated uid so adb-reverse / NAT shared IPs do not starve tracking.
 * Allows ~1–2 Hz sustained (Android uses 2–4s intervals) with burst headroom.
 */
export const driverLocationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 90,
  standardHeaders: true,
  legacyHeaders: false,
  // Custom uid key — cast options so older @types accept the generator.
  keyGenerator: ((req: Request) => {
    const uid = (req as Request & { uid?: string }).uid;
    if (uid && typeof uid === 'string' && uid.length > 0) {
      return `driver-loc:${uid}`;
    }
    // Unauthenticated calls should not reach this route; fall back safely.
    return `driver-loc-ip:${req.ip || 'unknown'}`;
  }) as any,
  message: {
    error: 'Driver location update rate exceeded. Reduce GPS publish cadence.',
    code: 'LOCATION_RATE_LIMITED'
  }
});

export const publicResolverLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests resolving trip share. Please try again later.' }
});

/** Basemap tiles: many concurrent fetches per map viewport; IP-keyed for unauthenticated osmdroid. */
export const mapsTileLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many map tile requests. Slow down.', code: 'TILE_RATE_LIMITED' }
});

/** Public fleet-driver activation creates Auth users; keep guessing and account spam slow. */
export const fleetActivationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many activation attempts. Wait 15 minutes and try again.', code: 'RATE_LIMITED' }
});

export const identityRevealLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many identity reveals. Try again later.', code: 'RATE_LIMITED' }
});

/** Work/fleet invite create + claim and complaint create — slow brute-force and spam. */
export const taxiInviteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many invite attempts. Wait 15 minutes and try again.', code: 'RATE_LIMITED' }
});

export const taxiComplaintLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many complaints. Wait 15 minutes and try again.', code: 'RATE_LIMITED' }
});

export const elitePlayLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ((req: Request) => {
    const uid = (req as Request & { uid?: string }).uid;
    return uid ? `play:${uid}` : `play-ip:${req.ip || 'unknown'}`;
  }) as any,
  message: { error: 'Too many Elite Play requests. Slow down and try again.', code: 'PLAY_RATE_LIMITED' },
});

export const growthMutationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ((req: Request) => {
    const uid = (req as Request & { uid?: string }).uid;
    return uid ? `growth:${uid}` : `growth-ip:${req.ip || 'unknown'}`;
  }) as any,
  message: { error: 'Too many reward or promotion requests. Please wait a moment.', code: 'GROWTH_RATE_LIMITED' },
});

/** Unauthenticated referral-code checks during registration — IP keyed, tight. */
export const referralValidateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ((req: Request) => `ref-validate:${req.ip || 'unknown'}`) as any,
  message: { error: 'Too many referral checks. Please wait a moment.', code: 'REFERRAL_VALIDATE_RATE_LIMITED' },
});

/** Driver OTP start/verify/resend — uid-keyed to slow brute force. */
export const driverOtpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ((req: Request) => {
    const uid = (req as Request & { uid?: string }).uid;
    return uid ? `driver-otp:${uid}` : `driver-otp-ip:${req.ip || 'unknown'}`;
  }) as any,
  message: { error: 'Too many verification attempts. Please wait and try again.', code: 'OTP_RATE_LIMITED' },
});

export const passengerPromoMutationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ((req: Request) => {
    const uid = (req as Request & { uid?: string }).uid;
    return uid ? `pax-promo:${uid}` : `pax-promo-ip:${req.ip || 'unknown'}`;
  }) as any,
  message: { error: 'Too many promotion requests. Please wait a moment.', code: 'PROMO_RATE_LIMITED' },
});

/**
 * Vehicle eligibility preview/sync. Keyed by authenticated uid (shared NAT/office IPs must not starve
 * registration), with a generous per-minute budget for form-driven previews. Falls back to IP if no uid.
 */
export const vehicleEligibilityLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ((req: Request) => {
    const uid = (req as Request & { uid?: string }).uid;
    return uid && typeof uid === 'string' && uid.length > 0 ? `veh-elig:${uid}` : `veh-elig-ip:${req.ip || 'unknown'}`;
  }) as any,
  message: { error: 'Too many vehicle checks. Please wait a moment.', code: 'VEHICLE_ELIGIBILITY_RATE_LIMITED' },
});

/** Unauthenticated vehicle preview (registration form before an account exists). Per IP, stateless endpoint. */
export const publicVehiclePreviewLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many vehicle checks. Please wait a moment.', code: 'VEHICLE_PREVIEW_RATE_LIMITED' },
});
