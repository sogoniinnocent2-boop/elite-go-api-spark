import express, { Application, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';

import { pilotLog } from './utils/pilotLogger';
import safetyRoutes from './routes/safetyRoutes';
import tripRoutes from './routes/tripRoutes';
import userRoutes from './routes/userRoutes';
import { adminVehicleEligibilityRouter, vehicleEligibilityRouter } from './routes/vehicleEligibilityRoutes';
import adminRoutes from './routes/adminRoutes';
import financialRoutes from './routes/financialRoutes';
import discRoutes from './routes/discRoutes';
import driverPortalRoutes from './routes/driverPortalRoutes';
import driverExperienceRoutes from './routes/driverExperienceRoutes';
import driverExcellenceRoutes from './routes/driverExcellenceRoutes';
import driverExpansionRoutes from './routes/driverExpansionRoutes';
import passengerPortalRoutes from './routes/passengerPortalRoutes';
import taxiRoutes from './routes/taxiRoutes';
import mapsRoutes from './routes/mapsRoutes';
import elitePlayRoutes from './routes/elitePlayRoutes';
import driverAlertsRoutes from './routes/driverAlertsRoutes';
import adminPlatformRoutes from './routes/adminPlatformRoutes';
import growthRoutes from './routes/growthRoutes';
import driverOtpRoutes from './routes/driverOtpRoutes';
import identityChallengeRoutes from './routes/identityChallengeRoutes';
import {
  identityChallengeSelfieUploadHandler,
  identityShieldMediaHandler,
} from './controllers/identityChallengeController';
import { requireDriver } from './middleware/roles';
import { driverDocumentUploadHandler } from './controllers/driverDocumentUploadController';
import { identityRouter, adminIdentityRouter } from './routes/identityRoutes';
import { publicResolverLimiter } from './middleware/rateLimiter';
import { trackEliteCourier } from './controllers/eliteSendController';
import {
  handleCardPaymentWebhook,
  handlePayshapPaymentWebhook,
  handlePaystackPaymentWebhook,
} from './controllers/paymentWebhookController';
import { handleLivenessProviderWebhook } from './controllers/livenessWebhookController';
import {
  getPaystackStatus,
  initializePaystackPayment,
  verifyPaystackPayment,
  listPaymentMethods,
  listSavedCards,
  validateCardPayment,
  paystackBrowserCallback,
} from './controllers/paystackController';
import { authenticate } from './middleware/auth';
import { buildHealthPayload } from './platform/healthSnapshot';
import { buildCorsOptions } from './platform/corsPolicy';
import { isPostgresBackend } from './db/backendMode';
import authRoutes from './routes/authRoutes';
import { renewalRouter, adminRenewalRouter } from './routes/renewalRoutes';
import { adminPickupVerificationRouter } from './routes/adminPickupVerificationRoutes';
import { adminPickupCatalogueRouter } from './routes/adminPickupCatalogueRoutes';
import dataRoutes from './routes/dataRoutes';
import fileRoutes from './routes/fileRoutes';
import { operationsMiddleware, operationsSnapshot } from './platform/operations';
import { assertActiveAdmin } from './middleware/roles';

const app: Application = express();

// Cloudflare Quick Tunnel (and any single reverse proxy) sets X-Forwarded-For.
// express-rate-limit throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR when trust proxy is false.
// Use hop count 1 — not `true` — so clients cannot spoof the full chain.
app.set('trust proxy', 1);

app.use(helmet());
// Explicit allowlist — no wildcard with credentials (Wave 9).
app.use(cors(buildCorsOptions()));
// Honest rejection for denied browser origins (cors package otherwise surfaces as 500).
app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (err && typeof err.message === 'string' && err.message.startsWith('CORS origin denied:')) {
    res.status(403).json({ error: 'CORS origin denied.', detail: err.message });
    return;
  }
  next(err);
});

// Payment webhooks need raw body for HMAC — mount before JSON parser.
app.post(
  '/api/v1/payments/webhooks/card',
  express.raw({ type: 'application/json' }),
  handleCardPaymentWebhook
);
app.post(
  '/api/v1/payments/webhooks/payshap',
  express.raw({ type: 'application/json' }),
  handlePayshapPaymentWebhook
);
app.post(
  '/api/v1/payments/webhooks/paystack',
  express.raw({ type: 'application/json' }),
  (req, res, next) => {
    void handlePaystackPaymentWebhook(req, res).catch(next);
  }
);

// Liveness provider callbacks need raw body for HMAC — mount before JSON parser.
app.post(
  '/api/v1/identity/liveness/webhook',
  express.raw({ type: 'application/json' }),
  (req, res, next) => {
    void handleLivenessProviderWebhook(req, res).catch(next);
  }
);

// Identity Shield camera selfies are raw image bytes and must be accepted before the JSON parser.
app.post(
  '/api/v1/driver/identity-shield/challenges/:challengeId/selfie',
  authenticate,
  requireDriver(),
  express.raw({
    type: ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'],
    limit: '6mb',
  }),
  (req, res, next) => {
    void identityChallengeSelfieUploadHandler(req as any, res).catch(next);
  }
);

// Driver / operator documents are raw JPEG, PNG, WebP, or PDF bytes.
app.post(
  '/api/v1/users/driver-documents/upload',
  authenticate,
  express.raw({
    type: [
      'image/jpeg',
      'image/png',
      'image/webp',
      'application/pdf',
      'application/octet-stream',
    ],
    limit: '6mb',
  }),
  (req, res, next) => {
    void driverDocumentUploadHandler(req as any, res).catch(next);
  }
);

const postgresMode = isPostgresBackend();
if (postgresMode) {
  app.use(operationsMiddleware);
  app.use('/api/v1/files', express.json({ limit: '16kb' }), fileRoutes);
  app.use('/api/v1/data', express.json({ limit: '512kb' }), dataRoutes);
}

app.use(express.json());

// Health check endpoint — includes environment markers for pilot operators.
app.get('/health', (_req: Request, res: Response) => {
  void import('./services/smtpReachability')
    .then(({ refreshSmtpReachability }) => refreshSmtpReachability())
    .catch(() => undefined);
  void import('./db/postgres')
    .then(async ({ probePostgres }) => {
      const database = await probePostgres();
      const down = postgresMode && !database.connected;
      res.status(down ? 503 : 200).json({
        ...buildHealthPayload(),
        ...(down ? { status: 'unhealthy' } : {}),
        database,
      });
    })
    .catch(() => {
      res.status(postgresMode ? 503 : 200).json({
        ...buildHealthPayload(),
        database: {
          configured: !!process.env.DATABASE_URL,
          connected: false,
          provider: process.env.DATABASE_URL ? 'POSTGRESQL' : 'UNCONFIGURED',
          migrationVersion: null,
          privateNetwork: String(process.env.DATABASE_URL || '').includes('railway.internal'),
        },
      });
    });
});

// API Routes
if (postgresMode) {
  app.use('/api/v1/auth', authRoutes);
  const fixtureRoute = (fn: (uid: string, req: Request) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      const uid = (req as any).uid as string;
      if (!(await assertActiveAdmin(uid, ['FOUNDER']))) {
        res.status(403).json({ error: 'Forbidden.', code: 'FORBIDDEN' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json(await fn(uid, req));
    })().catch(next);
  };
  app.get('/api/v1/admin/staging-personas', authenticate, fixtureRoute(async () => (await import('./services/stagingPersonas')).listStagingPersonas()));
  app.post('/api/v1/admin/staging-personas/reset', authenticate, fixtureRoute(async (uid, req) => {
    const { provisionStagingPersonas } = await import('./services/stagingPersonas');
    const result = await provisionStagingPersonas(uid, req.body?.rotatePasswords === true);
    const { logAdminAction } = await import('./audit/auditLogger');
    await logAdminAction(uid, 'STAGING_PERSONAS_RESET', 'staging_test_fixtures', 'all', { rotatePasswords: req.body?.rotatePasswords === true });
    return result;
  }));
  app.get('/api/v1/admin/operations/health', authenticate, (req, res, next) => {
    void (async () => {
      const uid = (req as any).uid as string;
      if (!(await assertActiveAdmin(uid, ['FOUNDER', 'OPERATIONS_ADMIN']))) {
        res.status(403).json({ error: 'Forbidden.', code: 'FORBIDDEN' });
        return;
      }
      res.json(await operationsSnapshot());
    })().catch(next);
  });
}
app.use('/api/v1/safety', safetyRoutes);
app.use('/api/v1/trips', tripRoutes);
app.use('/api/v1/passenger', passengerPortalRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/vehicle-eligibility', vehicleEligibilityRouter);
app.use('/api/v1/identity', identityRouter);
app.use('/api/v1/admin/identity', adminIdentityRouter);
app.use('/api/v1/renewals', renewalRouter);
app.use('/api/v1/admin/renewals', adminRenewalRouter);
app.use('/api/v1/admin/vehicle-eligibility', adminVehicleEligibilityRouter);
app.use('/api/v1/admin/pickup-verification', adminPickupVerificationRouter);
app.use('/api/v1/admin/pickup-catalogue', adminPickupCatalogueRouter);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/financial', financialRoutes);
// Paystack TEST MODE — secret stays on server; Android only opens authorizationUrl.
// Public browser return URL (Paystack Dashboard → Test Callback URL). No auth — verifies via Paystack API.
app.get('/api/v1/payments/paystack/callback', (req, res, next) => {
  void paystackBrowserCallback(req, res).catch(next);
});
app.get('/api/v1/payments/paystack/status', authenticate, getPaystackStatus);
app.get('/api/v1/payments/methods', authenticate, (req, res, next) => {
  void listPaymentMethods(req as any, res).catch(next);
});
app.get('/api/v1/payments/cards', authenticate, (req, res, next) => {
  void listSavedCards(req as any, res).catch(next);
});
app.post('/api/v1/payments/cards/validate', authenticate, (req, res, next) => {
  void validateCardPayment(req as any, res).catch(next);
});
app.post('/api/v1/payments/paystack/initialize', authenticate, (req, res, next) => {
  void initializePaystackPayment(req as any, res).catch(next);
});
app.post('/api/v1/payments/paystack/verify', authenticate, (req, res, next) => {
  void verifyPaystackPayment(req as any, res).catch(next);
});
app.use('/api/v1/disc', discRoutes);
app.use('/api/v1/driver', driverPortalRoutes);
app.use('/api/v1/driver', driverExperienceRoutes);
app.use('/api/v1/driver', driverExcellenceRoutes);
app.use('/api/v1/driver', driverExpansionRoutes);
app.use('/api/v1/driver/identity-shield', identityChallengeRoutes);
app.get('/api/v1/identity-shield/media/:token', (req, res, next) => {
  void identityShieldMediaHandler(req as any, res).catch(next);
});
app.use('/api/v1/taxi', taxiRoutes);
app.use('/api/v1/maps', mapsRoutes);
app.use('/api/v1/driver', driverAlertsRoutes);
app.use('/api/v1/play', elitePlayRoutes);
app.use('/api/v1/admin/platform', adminPlatformRoutes);
app.use('/api/v1/growth', growthRoutes);
app.use('/api/v1/auth/otp', driverOtpRoutes);
app.get('/api/v1/elite-courier/track/:token', publicResolverLimiter, trackEliteCourier);

// 404 handler
app.use((req: Request, res: Response) => {
  res.status(404).json({ error: 'Endpoint not found.' });
});

// Global Error Handler — redacted pilot diagnostics (no tokens/passwords).
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  const status = err.status || 500;
  void pilotLog('error', err?.message || 'Internal server error.', {
    status,
    method: req.method,
    path: req.path,
    // Never log Authorization header or body secrets.
  });
  if (postgresMode && status >= 500) {
    res.status(status).json({ error: 'Something went wrong. Please try again.', code: 'INTERNAL_ERROR' });
    return;
  }
  res.status(status).json({
    error: err.message || 'Internal server error.'
  });
});

export default app;
