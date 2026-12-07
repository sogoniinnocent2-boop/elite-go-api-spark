import {
  DEFAULT_DRIVER_CLUB_CONFIG,
  evaluateDriverClubLevel,
} from '../src/services/eliteDriverClubService';
import {
  buildPositioningSuggestions,
  classifyDemandBand,
  haversineKm,
} from '../src/services/demandIntelligenceService';
import { liveSendAuthorized, LiveTwilioSmsProvider } from '../src/taxi/deliveryProviders';

describe('M36 Elite Driver Club', () => {
  const base = {
    averageRating: 4.8,
    ratingSample: 60,
    documentsCompliant: true,
    identityVerified: true,
    accountInGoodStanding: true,
    config: DEFAULT_DRIVER_CLUB_CONFIG,
  };

  it('qualifies Bronze for approved onboarding with 0 trips',
    () => {
      const r = evaluateDriverClubLevel({ ...base, eligibleTrips: 0 });
      expect(r.level).toBe('BRONZE');
    });

  it('qualifies Silver at 100 eligible trips with quality gates',
    () => {
      const r = evaluateDriverClubLevel({ ...base, eligibleTrips: 100, averageRating: 4.3, ratingSample: 12 });
      expect(r.level).toBe('SILVER');
    });

  it('qualifies Gold at 300 eligible trips',
    () => {
      const r = evaluateDriverClubLevel({ ...base, eligibleTrips: 300 });
      expect(r.level).toBe('GOLD');
    });

  it('qualifies Platinum at 700 eligible trips',
    () => {
      const r = evaluateDriverClubLevel({ ...base, eligibleTrips: 700 });
      expect(r.level).toBe('PLATINUM');
      expect(r.next).toBeNull();
    });

  it('blocks Silver when documents are non-compliant',
    () => {
      const r = evaluateDriverClubLevel({
        ...base,
        eligibleTrips: 150,
        documentsCompliant: false,
      });
      expect(r.level).not.toBe('SILVER');
      expect(r.level).not.toBe('GOLD');
    });

  it('blocks progression when identity is unverified',
    () => {
      const r = evaluateDriverClubLevel({
        ...base,
        eligibleTrips: 500,
        identityVerified: false,
      });
      expect(['NONE', 'BRONZE']).toContain(r.level);
    });

  it('does not double-count by using eligibleTrips once',
    () => {
      const a = evaluateDriverClubLevel({ ...base, eligibleTrips: 100 });
      const b = evaluateDriverClubLevel({ ...base, eligibleTrips: 100 });
      expect(a.level).toBe(b.level);
      expect(a.progressToNext?.tripsDone).toBe(100);
    });
});

describe('M37 Demand Intelligence', () => {
  it('classifies high/moderate/low bands',
    () => {
      expect(classifyDemandBand(10, 10)).toBe('HIGH');
      expect(classifyDemandBand(5, 10)).toBe('MODERATE');
      expect(classifyDemandBand(2, 10)).toBe('LOW');
      expect(classifyDemandBand(1, 10)).toBe('INSUFFICIENT');
    });

  it('does not invent suggestions when cells are insufficient',
    () => {
      const s = buildPositioningSuggestions({
        cells: [{ label: 'A', band: 'INSUFFICIENT', latitude: -26, longitude: 28, requestCount: 1 }],
        driverLat: -26.1,
        driverLng: 28.1,
      });
      expect(s).toHaveLength(0);
    });

  it('suggests high-demand areas with distance',
    () => {
      const s = buildPositioningSuggestions({
        cells: [
          { label: 'CBD', band: 'HIGH', latitude: -26.2, longitude: 28.0, requestCount: 12 },
          { label: 'Suburb', band: 'LOW', latitude: -26.3, longitude: 28.1, requestCount: 2 },
        ],
        driverLat: -26.21,
        driverLng: 28.01,
      });
      expect(s.length).toBeGreaterThan(0);
      expect(s[0].message).toContain('higher');
      expect(s[0].distanceKm).not.toBeNull();
    });

  it('haversine returns finite kilometres',
    () => {
      const km = haversineKm({ lat: -26.2, lng: 28.0 }, { lat: -26.3, lng: 28.1 });
      expect(km).toBeGreaterThan(0);
      expect(Number.isFinite(km)).toBe(true);
    });
});

describe('OTP LIVE_SEND gating', () => {
  const prev = { ...process.env };
  afterEach(() => {
    process.env = { ...prev };
  });

  it('denies live send by default',
    () => {
      delete process.env.LIVE_SEND;
      delete process.env.OTP_LIVE_SEND;
      expect(liveSendAuthorized('OTP')).toBe(false);
    });

  it('allows OTP live send when OTP_LIVE_SEND=1 outside emulator',
    () => {
      process.env.ELITE_ENV = 'STAGING';
      process.env.OTP_LIVE_SEND = '1';
      expect(liveSendAuthorized('OTP')).toBe(true);
    });

  it('blocks emulator live send without FORCE',
    () => {
      process.env.ELITE_ENV = 'EMULATOR_PILOT';
      process.env.OTP_LIVE_SEND = '1';
      delete process.env.OTP_LIVE_SEND_FORCE;
      expect(liveSendAuthorized('OTP')).toBe(false);
    });

  it('LiveTwilioSmsProvider reports missing env honestly',
    async () => {
      delete process.env.TWILIO_ACCOUNT_SID;
      const p = new LiveTwilioSmsProvider();
      const r = await p.send({ to: '+27820000000', body: 'test', idempotencyKey: 'k1' });
      expect(r.status).toBe('UNAVAILABLE');
      expect(r.evidence).toContain('TWILIO');
    });
});
