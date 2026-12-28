/**
 * Trip-scoped driver profile / vehicle media for passengers.
 * Storage rules keep driver_documents private; passengers load via authenticated API bytes.
 */
import { admin, db } from '../config/firebase';

export type DriverMediaKind = 'selfie' | 'vehicle';

function firstString(...vals: unknown[]): string | null {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

export function resolveDriverSelfiePath(driver: Record<string, any> | undefined | null): string | null {
  if (!driver) return null;
  return firstString(
    driver.photoUrl,
    driver.profilePhotoUrl,
    driver.selfiePath,
    driver.profilePhotoStoragePath,
    driver.approvedSelfiePath
  );
}

export function resolveVehiclePhotoPath(driver: Record<string, any> | undefined | null): string | null {
  if (!driver) return null;
  const vehicle = driver.vehicleInfo || driver.vehicle || {};
  return firstString(
    vehicle.photoUrl,
    vehicle.photoPath,
    vehicle.vehiclePhotoPath,
    vehicle.imagePath,
    driver.vehiclePhotoPath,
    driver.vehiclePhotoUrl
  );
}

/** Prefer http(s) URLs; otherwise null so the client uses the trip media proxy. */
export function publicHttpOrNull(pathOrUrl: string | null): string | null {
  if (!pathOrUrl) return null;
  if (pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')) return pathOrUrl;
  return null;
}

export async function assertPassengerOwnsActiveTrip(passengerUid: string, tripId: string) {
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  if (trip.passengerUid !== passengerUid) {
    throw Object.assign(new Error('Trip ownership mismatch.'), { status: 403 });
  }
  if (!trip.driverUid) {
    throw Object.assign(new Error('No driver assigned yet.'), { status: 404, code: 'NO_DRIVER' });
  }
  return { trip, driverUid: String(trip.driverUid) };
}

export async function loadDriverMediaBytes(
  passengerUid: string,
  tripId: string,
  kind: DriverMediaKind
): Promise<{ bytes: Buffer; contentType: string; storagePath: string }> {
  const { driverUid } = await assertPassengerOwnsActiveTrip(passengerUid, tripId);
  const driverSnap = await db.collection('users').doc(driverUid).get();
  const driver = driverSnap.exists ? driverSnap.data()! : {};
  const storagePath =
    kind === 'vehicle' ? resolveVehiclePhotoPath(driver) : resolveDriverSelfiePath(driver);
  if (!storagePath) {
    throw Object.assign(new Error('Photo not available.'), { status: 404, code: 'MEDIA_MISSING' });
  }
  if (storagePath.startsWith('http://') || storagePath.startsWith('https://')) {
    throw Object.assign(new Error('Use photoUrl directly.'), { status: 400, code: 'USE_PUBLIC_URL' });
  }

  // Strip gs://bucket/ prefix if present
  let objectPath = storagePath;
  if (objectPath.startsWith('gs://')) {
    const withoutScheme = objectPath.slice('gs://'.length);
    const slash = withoutScheme.indexOf('/');
    objectPath = slash >= 0 ? withoutScheme.slice(slash + 1) : withoutScheme;
  }

  const { readDriverDocumentMedia } = await import('./driverDocumentMediaStore');
  const railway = await readDriverDocumentMedia(objectPath);
  if (railway) {
    return { bytes: railway.bytes, contentType: railway.contentType, storagePath: objectPath };
  }

  try {
    const projectId = process.env.FIREBASE_PROJECT_ID || 'szengo-3c533';
    const bucketName =
      process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.appspot.com`;
    const bucket = admin.storage().bucket(bucketName);
    const file = bucket.file(objectPath);
    const [exists] = await file.exists();
    if (!exists) {
      throw Object.assign(new Error('Photo file missing.'), { status: 404, code: 'MEDIA_MISSING' });
    }
    const [meta] = await file.getMetadata().catch(() => [null]);
    const [bytes] = await file.download();
    const contentType =
      (meta && typeof (meta as any).contentType === 'string' && (meta as any).contentType) ||
      'image/jpeg';
    return { bytes, contentType, storagePath: objectPath };
  } catch (e: any) {
    if (e?.status) throw e;
    throw Object.assign(new Error(e?.message || 'Could not load driver photo.'), {
      status: 503,
      code: 'MEDIA_UNAVAILABLE'
    });
  }
}
