import express, { Application, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';

import { pilotLog } from './utils/pilotLogger';
import { authRouter } from './routes/authRoutes';
import { adminCampaignRouter } from './routes/adminCampaignRoutes';
import safetyRoutes from './routes/safetyRoutes';
import tripRoutes from './routes/tripRoutes';
import userRoutes from './routes/userRoutes';
import { renewalRouter, adminRenewalRouter } from './routes/renewalRoutes';
import { adminPickupVerificationRouter } from './routes/adminPickupVerificationRoutes';
import { adminPickupCatalogueRouter } from './routes/adminPickupCatalogueRoutes';
import { documentRouter, adminDocumentRouter, emailPreferenceRouter } from './routes/documentRoutes';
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
import { vehicleEligibilityRouter, adminVehicleEligibilityRouter } from './routes/vehicleEligibilityRoutes';
import { identityRouter, adminIdentityRouter, adminIdentityRegistryRouter } from './routes/identityRoutes';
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

app.use(express.json());

// Health check endpoint — includes environment markers for pilot operators.
app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json(buildHealthPayload());
});

// API Routes
app.use('/api/v1/auth', authRouter);

// Public APK Download & Update Information Service
app.get('/api/v1/app/update-info', async (_req: Request, res: Response) => {
  try {
    const { getLatestReleaseManifest } = await import('./services/appUpdateService');
    const manifest = await getLatestReleaseManifest();
    res.json(manifest);
  } catch {
    res.json({
      latestVersionCode: 20,
      latestVersionName: '1.2',
      minSupportedVersionCode: 19,
      packageName: 'com.theelitecrew.elitego',
      downloadUrl: 'https://www.elitego.co.za/downloads/elitego-latest.apk',
      fileSizeBytes: 66603566,
      fileSizeFormatted: '66.6 MB',
      sha256: '325a06171f94385d43f12a989c08ba2ff92af6d264ca342ec584296a341be640',
      signingCertSha256: 'e6a02c1f5af2165bc1b9f254ea59e0d211d865e8e069c2cf29c685eba099d075',
      minAndroidSdk: 24,
      releaseDate: '2026-12-31',
      mandatory: false,
      releaseNotes: 'Official Version 1.2 (Build 20) release connected directly to Railway production API & PostgreSQL DB.',
      supportEmail: 'support@elitego.co.za',
      supportWhatsapp: '+27663778578',
    });
  }
});

app.use('/api/v1/safety', safetyRoutes);
app.use('/api/v1/trips', tripRoutes);
app.use('/api/v1/passenger', passengerPortalRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/identity', identityRouter);
app.use('/api/v1/admin/identity', adminIdentityRouter);
app.use('/api/v1/admin/identity-registry', adminIdentityRegistryRouter);
app.use('/api/v1/renewals', renewalRouter);
app.use('/api/v1/admin/renewals', adminRenewalRouter);
app.use('/api/v1/admin/pickup-verification', adminPickupVerificationRouter);
app.use('/api/v1/admin/pickup-catalogue', adminPickupCatalogueRouter);
app.use('/api/v1/documents', documentRouter);
app.use('/api/v1/me/email-preferences', emailPreferenceRouter);
app.use('/api/v1/admin/documents', adminDocumentRouter);
app.use('/api/v1/admin/vehicle-eligibility', adminVehicleEligibilityRouter);
app.use('/api/v1/admin/email-campaigns', adminCampaignRouter);
app.use('/api/v1/vehicle-eligibility', vehicleEligibilityRouter);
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
  res.status(status).json({
    error: err.message || 'Internal server error.'
  });
});

export default app;
