/**
 * Document extraction architecture. These tests prove the SAFETY and DECISION logic around an OCR provider.
 * They do NOT prove OCR: the only provider used here is an in-test fake that returns hand-written fields, and the
 * default (real) provider is shown to report UNAVAILABLE.
 */
import {
  EXTRACTION_CONFIG,
  UnavailableExtractionProvider,
  assessImageQuality,
  assessVehicleDocument,
  extractionStatus,
  isPlausibleRegistration,
  isPlausibleVin,
  isPlausibleYear,
  normaliseRegistration,
  registerExtractionProvider,
  resolveExtractionProvider,
  type ExtractionProvider,
  type ImageMeta,
  type ProviderExtraction,
} from '../src/services/documentExtraction';

const goodMeta: ImageMeta = { mimeType: 'image/jpeg', bytes: 900_000, width: 2000, height: 1400, sharpness: 0.8, brightness: 0.5 };
const declared = { registrationNumber: 'CA 123-456', make: 'Toyota', model: 'Corolla', year: 2020, vin: 'AHTBB3CD500123456' };
const f = <T,>(value: T, confidence = 0.97) => ({ value, confidence });

function fake(extraction: ProviderExtraction, live = false): ExtractionProvider & { calls: number } {
  return {
    id: 'TEST_FAKE', live, calls: 0,
    async extract() { this.calls += 1; return { status: 'OK', extraction }; },
  };
}
const matching: ProviderExtraction = {
  registrationNumber: f('CA123456'), vin: f('AHTBB3CD500123456'), make: f('TOYOTA'), model: f('corolla'), year: f(2020),
};

afterEach(() => registerExtractionProvider(null));

describe('honest default', () => {
  it('with no provider the result is a manual review and nothing is invented', async () => {
    const a = await assessVehicleDocument({ imageRef: 'x', kind: 'VEHICLE_REGISTRATION', meta: goodMeta, declared });
    expect(a.outcome).toBe('PROVIDER_UNAVAILABLE');
    expect(a.provider).toBe('NONE');
    expect(a.autoApprove).toBe(false);
    expect(a.fields).toEqual({});
    expect(extractionStatus().status).toBe('BLOCKED');
  });

  it('a registered LIVE provider is ignored unless DOC_EXTRACTION_LIVE=1 (credentials or code alone never enable it)', () => {
    registerExtractionProvider(fake(matching, true));
    expect(resolveExtractionProvider({ ELITE_ENV: 'EMULATOR_PILOT' } as NodeJS.ProcessEnv)).toBeInstanceOf(UnavailableExtractionProvider);
    expect(resolveExtractionProvider({ ELITE_ENV: 'EMULATOR_PILOT', DOC_EXTRACTION_LIVE: '1' } as NodeJS.ProcessEnv).id).toBe('TEST_FAKE');
  });

  it('a sandbox provider is refused outside the emulator pilot / tests', () => {
    registerExtractionProvider(fake(matching, false));
    expect(resolveExtractionProvider({ ELITE_ENV: 'PRODUCTION' } as NodeJS.ProcessEnv)).toBeInstanceOf(UnavailableExtractionProvider);
    expect(resolveExtractionProvider({ ELITE_ENV: 'EMULATOR_PILOT' } as NodeJS.ProcessEnv).id).toBe('TEST_FAKE');
  });

  it('a provider that throws becomes a manual review, never a pass', async () => {
    const boom: ExtractionProvider = { id: 'BOOM', live: false, extract: async () => { throw new TypeError('network'); } };
    const a = await assessVehicleDocument({ imageRef: 'x', kind: 'VEHICLE_REGISTRATION', meta: goodMeta, declared, provider: boom });
    expect(a.outcome).toBe('PROVIDER_UNAVAILABLE');
    expect(a.reasons.join(' ')).toMatch(/failed/);
  });
});

describe('image quality gate', () => {
  it('accepts a good photo', () => expect(assessImageQuality(goodMeta)).toEqual({ ok: true, issues: [] }));
  it.each([
    [{ mimeType: 'image/gif' }, 'UNSUPPORTED_FORMAT'],
    [{ bytes: 1000 }, 'FILE_TOO_SMALL'],
    [{ bytes: EXTRACTION_CONFIG.maxBytes + 1 }, 'FILE_TOO_LARGE'],
    [{ width: 640, height: 480 }, 'RESOLUTION_TOO_LOW'],
    [{ sharpness: 0.1 }, 'BLURRY'],
    [{ brightness: 0.05 }, 'TOO_DARK'],
    [{ brightness: 0.97 }, 'TOO_BRIGHT'],
  ])('flags %j as %s', (patch, issue) => {
    expect(assessImageQuality({ ...goodMeta, ...patch }).issues).toContain(issue);
  });
  it('a failed gate asks for a retake and never calls the provider', async () => {
    const p = fake(matching);
    const a = await assessVehicleDocument({ imageRef: 'x', kind: 'VEHICLE_REGISTRATION', meta: { ...goodMeta, sharpness: 0.05 }, declared, provider: p });
    expect(a.outcome).toBe('RETAKE_REQUIRED');
    expect(a.qualityIssues).toContain('BLURRY');
    expect(p.calls).toBe(0);
  });
});

describe('parsers', () => {
  it('registration plausibility', () => {
    for (const ok of ['CA 123-456', 'ABC 123 GP', 'BX 12 AB GP', 'ND 123456']) expect(isPlausibleRegistration(ok)).toBe(true);
    for (const bad of ['', '123', 'HELLO WORLD', '@@@', 'A']) expect(isPlausibleRegistration(bad)).toBe(false);
    expect(normaliseRegistration(' ca 123-456 ')).toBe('CA123456');
  });
  it('VIN and year plausibility', () => {
    expect(isPlausibleVin('AHTBB3CD500123456')).toBe(true);
    expect(isPlausibleVin('AHTBB3CD50012345O')).toBe(false); // O is not allowed
    expect(isPlausibleVin('SHORT')).toBe(false);
    expect(isPlausibleYear(2020)).toBe(true);
    expect(isPlausibleYear(1850)).toBe(false);
    expect(isPlausibleYear(2999)).toBe(false);
    expect(isPlausibleYear('abc')).toBe(false);
  });
});

describe('evaluation of provider output', () => {
  const run = (extraction: ProviderExtraction, context?: Parameters<typeof assessVehicleDocument>[0]['context']) =>
    assessVehicleDocument({ imageRef: 'x', kind: 'VEHICLE_REGISTRATION', meta: goodMeta, declared, provider: fake(extraction), context });

  it('perfect agreement is still only REVIEW_REQUIRED and never an approval', async () => {
    const a = await run(matching);
    expect(a.outcome).toBe('REVIEW_REQUIRED');
    expect(a.autoApprove).toBe(false);
    expect(a.flags).toEqual([]);
    expect(Object.values(a.fields).every((x) => x.status === 'MATCH')).toBe(true);
  });

  it('a different registration is flagged HIGH', async () => {
    const a = await run({ ...matching, registrationNumber: f('CA999999') });
    expect(a.fields.registrationNumber.status).toBe('MISMATCH');
    expect(a.flags).toContainEqual({ code: 'REGISTRATION_MISMATCH', severity: 'HIGH' });
  });

  it('low confidence is not treated as a match or a mismatch', async () => {
    const a = await run({ ...matching, registrationNumber: f('CA999999', 0.6) });
    expect(a.fields.registrationNumber.status).toBe('LOW_CONFIDENCE');
    expect(a.flags.map((x) => x.code)).not.toContain('REGISTRATION_MISMATCH');
  });

  it('missing, malformed and implausible values are reported honestly', async () => {
    const a = await run({ registrationNumber: f('???'), vin: f('NOTAVIN'), year: f(1850) });
    expect(a.fields.registrationNumber.status).toBe('INVALID_FORMAT');
    expect(a.fields.vin.status).toBe('INVALID_FORMAT');
    expect(a.fields.year.status).toBe('INVALID_FORMAT');
    expect(a.fields.make.status).toBe('MISSING');
    expect(a.flags.map((x) => x.code)).toEqual(expect.arrayContaining(['INVALID_PLATE_FORMAT', 'INVALID_VIN_FORMAT']));
  });

  it('make/model and year mismatches are flagged', async () => {
    const a = await run({ ...matching, make: f('Nissan'), model: f('Navara'), year: f(2012) });
    expect(a.flags.map((x) => x.code)).toEqual(expect.arrayContaining(['MAKE_MODEL_MISMATCH', 'YEAR_MISMATCH']));
  });

  it('fraud context raises HIGH flags even when the fields agree', async () => {
    const a = await run(matching, { otherAccountsWithRegistration: 1, imageSeenOnOtherAccount: true });
    expect(a.flags).toEqual(expect.arrayContaining([
      { code: 'PLATE_ON_OTHER_ACCOUNT', severity: 'HIGH' },
      { code: 'IMAGE_REUSED', severity: 'HIGH' },
    ]));
    expect(a.outcome).toBe('REVIEW_REQUIRED');
  });

  it('a provider tamper score at or above the threshold is flagged; below it is not', async () => {
    expect((await run({ ...matching, tamperScore: 0.8 })).flags.map((x) => x.code)).toContain('TAMPER_SUSPECTED');
    expect((await run({ ...matching, tamperScore: 0.1 })).flags.map((x) => x.code)).not.toContain('TAMPER_SUSPECTED');
  });

  it('retake and unavailable outcomes still carry fraud context flags', async () => {
    const a = await assessVehicleDocument({
      imageRef: 'x', kind: 'LICENCE_DISC', meta: { ...goodMeta, bytes: 10 }, declared, context: { imageSeenOnOtherAccount: true },
    });
    expect(a.outcome).toBe('RETAKE_REQUIRED');
    expect(a.flags).toContainEqual({ code: 'IMAGE_REUSED', severity: 'HIGH' });
  });
});
