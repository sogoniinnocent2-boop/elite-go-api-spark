import rateLimit from 'express-rate-limit';

export const sensitiveOperationLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30, // limit each IP to 30 requests per windowMs
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' }
});

export const publicResolverLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests resolving trip share. Please try again later.' }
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
