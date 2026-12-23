/**
 * Driver Document Centre: consistent statuses derived from the authoritative gate. Pure + API-level.
 */
import request from 'supertest';
import app from '../src/app';
import { buildDriverDocumentCentre } from '../src/services/driverDocumentCentre';
import { evaluateEliteDriverEligibility, DiscSnapshot, StudioSlotSnapshot } from '../src/services/driverOnlineEligibility';
import { compliantEliteDriver, seedActiveDisc, seedCompliantEliteDriver } from './fixtures/eliteDriver';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-10T10:00:00Z');
const disc: DiscSnapshot[] = [{ status: 'ACTIVE', expiresAt: NOW + 200 * DAY }];
const approved = (slot: string, expiryAt: number | null = null): StudioSlotSnapshot => ({ slot, status: 'UPLOADED', reviewStatus: 'APPROVED', expiryAt });
const okSlots = [approved('SELFIE'), approved('IDENTITY_DOCUMENT'), approved('LICENCE')];
const centre = (user: Record<string, any>, discs = disc, slots: StudioSlotSnapshot[] = okSlots) =>
  buildDriverDocumentCentre(user, evaluateEliteDriverEligibility(user, discs, NOW, slots), discs, slots, NOW);
const row = (c: ReturnType<typeof centre>, id: string) => c.documents.find((d) => d.documentId === id)!;
const lic = compliantEliteDriver().licenceInfo;

describe('document centre (pure)', () => {
  it('a fully compliant driver: every document valid, status ELIGIBLE_TO_GO_ONLINE', () => {
    const c = centre(compliantEliteDriver());
    expect(c.status).toBe('ELIGIBLE_TO_GO_ONLINE');
    expect(c.documents.every((d) => d.valid && ['APPROVED', 'DUE_SOON', 'RENEWAL_REQUIRED'].includes(d.status))).toBe(true);
    expect(c.summary.needAttention).toBe(0);
  });

  it('uploaded but not approved is UNDER_REVIEW and NOT valid', () => {
    const slots = [approved('SELFIE'), approved('IDENTITY_DOCUMENT'), { slot: 'LICENCE', status: 'UPLOADED', reviewStatus: 'PENDING_REVIEW' }];
    const c = centre(compliantEliteDriver(), disc, slots);
    expect(row(c, 'DRIVING_LICENCE')).toMatchObject({ status: 'UNDER_REVIEW', valid: false, action: 'WAIT_FOR_REVIEW' });
    expect(c.eligible).toBe(false);
  });

  it('rejected, expired, missing and corrections each get their own status and action', () => {
    expect(row(centre(compliantEliteDriver(), disc, [approved('SELFIE'), approved('IDENTITY_DOCUMENT'), { slot: 'LICENCE', status: 'UPLOADED', reviewStatus: 'REJECTED' }]), 'DRIVING_LICENCE')).toMatchObject({ status: 'REJECTED', action: 'REPLACE', valid: false });
    expect(row(centre(compliantEliteDriver({ licenceInfo: { ...lic, prdpExpiryDate: '2026-11-01' } })), 'PRDP')).toMatchObject({ status: 'EXPIRED', action: 'RENEW', valid: false });
    expect(row(centre(compliantEliteDriver(), [] as DiscSnapshot[]), 'OPERATING_DISC')).toMatchObject({ status: 'NOT_UPLOADED', action: 'UPLOAD', valid: false });
    expect(row(centre(compliantEliteDriver({ vehicleInfo: { ...compliantEliteDriver().vehicleInfo, eliteScanStatus: 'CORRECTIONS_REQUESTED' } })), 'ELITE_SCAN')).toMatchObject({ status: 'ACTION_REQUIRED', action: 'CORRECT' });
    expect(row(centre(compliantEliteDriver(), [{ status: 'SUSPENDED', expiresAt: NOW + DAY }]), 'OPERATING_DISC')).toMatchObject({ status: 'SUSPENDED_OR_REVOKED', valid: false });
  });

  it('an approved document expiring within 30 days is DUE_SOON (still valid); the expiry day itself counts as valid', () => {
    const c = centre(compliantEliteDriver({ licenceInfo: { ...lic, expiryDate: '2026-12-25' } }));
    expect(row(c, 'DRIVING_LICENCE')).toMatchObject({ status: 'DUE_SOON', valid: true, action: 'RENEW', expiryDate: '2026-12-25' });
    expect(row(c, 'DRIVING_LICENCE').daysToExpiry).toBe(16);
    expect(c.eligible).toBe(true);
  });

  it('an approved document within 7 days is RENEWAL_REQUIRED (still valid until expiry)', () => {
    const c = centre(compliantEliteDriver({ licenceInfo: { ...lic, expiryDate: '2026-12-15' } }));
    expect(row(c, 'DRIVING_LICENCE')).toMatchObject({ status: 'RENEWAL_REQUIRED', valid: true, action: 'RENEW', expiryDate: '2026-12-15' });
    expect(row(c, 'DRIVING_LICENCE').daysToExpiry).toBe(6);
    expect(c.summary.renewalRequired).toBeGreaterThanOrEqual(1);
    expect(c.eligible).toBe(true);
  });

  it('an approved-but-expired document is never shown as valid', () => {
    const slots = [approved('SELFIE'), approved('IDENTITY_DOCUMENT'), approved('LICENCE', NOW - DAY)];
    const c = centre(compliantEliteDriver(), disc, slots);
    expect(row(c, 'DRIVING_LICENCE')).toMatchObject({ status: 'EXPIRED', valid: false });
    expect(c.eligible).toBe(false);
  });

  it('the centre and the gate cannot disagree: valid for every document <=> nothing outstanding', () => {
    for (const u of [compliantEliteDriver(), compliantEliteDriver({ accountStatus: 'SUSPENDED' }), compliantEliteDriver({ vehicleInfo: { ...compliantEliteDriver().vehicleInfo, eliteScanStatus: 'REJECTED' } })]) {
      const c = centre(u);
      const allValid = c.documents.every((d) => d.valid);
      expect(allValid && c.otherRequirements.length === 0).toBe(c.eligible);
    }
  });
});

describe('document centre (API)', () => {
  const run = `dc${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  it('returns the rows for the signed-in driver only; rejects unauthenticated callers', async () => {
    const uid = `${run}-a`;
    await seedCompliantEliteDriver(uid);
    await seedActiveDisc(uid);
    const r = await request(app).get('/api/v1/driver/document-centre').set(auth(uid));
    expect(r.status).toBe(200);
    expect(r.body.documents.map((d: any) => d.documentId)).toEqual(['SELFIE', 'IDENTITY_DOCUMENT', 'DRIVING_LICENCE', 'PRDP', 'VEHICLE', 'ELITE_SCAN', 'OPERATING_DISC']);
    expect(r.body.note).toMatch(/never an approval/);
    expect((await request(app).get('/api/v1/driver/document-centre')).status).toBe(401);
  });
});