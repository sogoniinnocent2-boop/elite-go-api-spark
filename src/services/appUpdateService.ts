import { db } from '../config/firebase';

export interface AppReleaseManifest {
  latestVersionCode: number;
  latestVersionName: string;
  minSupportedVersionCode: number;
  packageName: string;
  downloadUrl: string;
  fileSizeBytes: number;
  fileSizeFormatted: string;
  sha256: string;
  signingCertSha256: string;
  minAndroidSdk: number;
  releaseDate: string;
  mandatory: boolean;
  releaseNotes: string;
  supportEmail: string;
  supportWhatsapp: string;
  updatedAt: number;
}

const DEFAULT_RELEASE_MANIFEST: AppReleaseManifest = {
  latestVersionCode: 19,
  latestVersionName: '1.0',
  minSupportedVersionCode: 18,
  packageName: 'com.theelitecrew.elitego',
  downloadUrl: 'https://www.elitego.co.za/downloads/elitego-latest.apk',
  fileSizeBytes: 66603566,
  fileSizeFormatted: '66.6 MB',
  sha256: '2c1ad15ee70a8342d324df727bce0fe89bf86d32bb599f21725cc489f6a14180',
  signingCertSha256: 'e6a02c1f5af2165bc1b9f254ea59e0d211d865e8e069c2cf29c685eba099d075',
  minAndroidSdk: 24,
  releaseDate: '2026-12-31',
  mandatory: false,
  releaseNotes: 'Official release (Build 19) connected directly to Railway production API & PostgreSQL DB with native Railway JWT authentication, 6-digit email verification codes via noreply@elitego.co.za, token/cash payments, and 24/7 Identity Shield.',
  supportEmail: 'support@elitego.co.za',
  supportWhatsapp: '+27663778578',
  updatedAt: Date.now(),
};

/** Retrieves active production release manifest. */
export async function getLatestReleaseManifest(): Promise<AppReleaseManifest> {
  try {
    const snap = await db.collection('app_releases').doc('latest').get();
    if (snap.exists) {
      return { ...DEFAULT_RELEASE_MANIFEST, ...(snap.data() as Partial<AppReleaseManifest>) };
    }
  } catch (err) {
    console.warn('[appUpdateService] getLatestReleaseManifest fallback:', err);
  }
  return DEFAULT_RELEASE_MANIFEST;
}

/** Founder/SUPER_ADMIN endpoint to publish a new release manifest. */
export async function publishNewReleaseManifest(data: Partial<AppReleaseManifest>): Promise<AppReleaseManifest> {
  const current = await getLatestReleaseManifest();
  const next: AppReleaseManifest = {
    ...current,
    ...data,
    updatedAt: Date.now(),
  };

  const archiveId = `release_vc${next.latestVersionCode}_${Date.now()}`;
  await db.collection('app_releases').doc(archiveId).set(next);
  await db.collection('app_releases').doc('latest').set(next, { merge: true });

  return next;
}
