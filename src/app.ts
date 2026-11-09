import express, { Application, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';

import { pilotLog } from './utils/pilotLogger';
import safetyRoutes from './routes/safetyRoutes';
import tripRoutes from './routes/tripRoutes';
import userRoutes from './routes/userRoutes';
import adminRoutes from './routes/adminRoutes';
import financialRoutes from './routes/financialRoutes';
import discRoutes from './routes/discRoutes';
import driverPortalRoutes from './routes/driverPortalRoutes';
import driverExperienceRoutes from './routes/driverExperienceRoutes';
import driverExcellenceRoutes from './routes/driverExcellenceRoutes';
import driverExpansionRoutes from './routes/driverExpansionRoutes';
import passengerPortalRoutes from './routes/passengerPortalRoutes';
import taxiRoutes from './routes/taxiRoutes';
import { identityRouter, adminIdentityRouter } from './routes/identityRoutes';
import { publicResolverLimiter } from './middleware/rateLimiter';
import { trackEliteCourier } from './controllers/eliteSendController';

const app: Application = express();

app.use(helmet());
app.use(cors());
app.use(express.json());

// Health check endpoint — includes environment markers for pilot operators.
app.get('/health', (req: Request, res: Response) => {
  const usingEmulator =
    process.env.USE_EMULATOR === 'true' ||
    !!process.env.FIRESTORE_EMULATOR_HOST ||
    !!process.env.FIREBASE_AUTH_EMULATOR_HOST;
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    environment: usingEmulator ? 'EMULATOR_PILOT' : 'NON_EMULATOR',
    projectId: process.env.FIREBASE_PROJECT_ID || null,
    emulators: usingEmulator
      ? {
          auth: process.env.FIREBASE_AUTH_EMULATOR_HOST || null,
          firestore: process.env.FIRESTORE_EMULATOR_HOST || null,
          storage: process.env.FIREBASE_STORAGE_EMULATOR_HOST || null,
        }
      : null,
    payments: 'SANDBOX_ONLY',
  });
});

// API Routes
app.use('/api/v1/safety', safetyRoutes);
app.use('/api/v1/trips', tripRoutes);
app.use('/api/v1/passenger', passengerPortalRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/identity', identityRouter);
app.use('/api/v1/admin/identity', adminIdentityRouter);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/financial', financialRoutes);
app.use('/api/v1/disc', discRoutes);
app.use('/api/v1/driver', driverPortalRoutes);
app.use('/api/v1/driver', driverExperienceRoutes);
app.use('/api/v1/driver', driverExcellenceRoutes);
app.use('/api/v1/driver', driverExpansionRoutes);
app.use('/api/v1/taxi', taxiRoutes);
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
