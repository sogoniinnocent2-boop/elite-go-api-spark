import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { mapsTileLimiter, sensitiveOperationLimiter } from '../middleware/rateLimiter';
import * as c from '../controllers/mapsController';

const router = Router();

/** Any authenticated Elite Go role (passenger, driver, taxi, …). Taxi UI must still avoid maps. */
const auth = [authenticate];

/** Unauthenticated XYZ tiles for osmdroid — pilot only (service enforces EMULATOR_PILOT). */
router.get('/tiles/:z/:x/:y', mapsTileLimiter, c.getBasemapTile);

router.get('/providers', ...auth, c.getMapProviders);
router.get('/usage', ...auth, c.getMapUsage);
router.get('/places/categories', ...auth, c.listPlaceCategories);
router.get('/places/mall-entrances', ...auth, c.listMallEntrances);
router.get('/places/verified-pickup-points', ...auth, c.listVerifiedPickupPoints);
router.post('/places/search', ...auth, sensitiveOperationLimiter, c.placesSearch);
router.post('/geocode/search', ...auth, sensitiveOperationLimiter, c.geocodeSearch);
router.post('/geocode/reverse', ...auth, sensitiveOperationLimiter, c.geocodeReverse);
router.post('/geocode/lookup', ...auth, sensitiveOperationLimiter, c.geocodeLookup);
router.post('/route/driving', ...auth, sensitiveOperationLimiter, c.routeDriving);

export default router;
