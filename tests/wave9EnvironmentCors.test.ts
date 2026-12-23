import {
  validateEliteEnvironment,
  resolveEliteEnv,
} from '../src/platform/eliteEnvironment';
import {
  buildCorsOptions,
  isOriginAllowed,
  parseAllowedOrigins,
  resolveCorsAllowlist,
} from '../src/platform/corsPolicy';

describe('Wave 9 environment gates', () => {
  const prev = { ...process.env };

  afterEach(() => {
    process.env = { ...prev };
  });

  it('infers EMULATOR_PILOT when emulator hosts are set', () => {
    process.env = {
      ...prev,
      ELITE_ENV: undefined,
      EG_ENV: undefined,
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      FIREBASE_PROJECT_ID: 'szengo-3c533',
    };
    expect(resolveEliteEnv()).toBe('EMULATOR_PILOT');
    const v = validateEliteEnvironment(process.env);
    expect(v.ok).toBe(true);
  });

  it('refuses STAGING without dedicated project id', () => {
    process.env = {
      ...prev,
      ELITE_ENV: 'STAGING',
      FIRESTORE_EMULATOR_HOST: undefined,
      FIREBASE_AUTH_EMULATOR_HOST: undefined,
      FIREBASE_STORAGE_EMULATOR_HOST: undefined,
      USE_EMULATOR: 'false',
      STAGING_FIREBASE_PROJECT_ID: undefined,
      FIREBASE_PROJECT_ID: 'szengo-3c533',
      CORS_ALLOWED_ORIGINS: 'https://staging-admin.example',
    };
    const v = validateEliteEnvironment(process.env);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /STAGING_FIREBASE_PROJECT_ID/.test(e))).toBe(true);
  });

  it('refuses STAGING when staging project equals production project', () => {
    process.env = {
      ...prev,
      ELITE_ENV: 'STAGING',
      FIRESTORE_EMULATOR_HOST: undefined,
      FIREBASE_AUTH_EMULATOR_HOST: undefined,
      USE_EMULATOR: 'false',
      STAGING_FIREBASE_PROJECT_ID: 'szengo-3c533',
      FIREBASE_PROJECT_ID: 'szengo-3c533',
      CORS_ALLOWED_ORIGINS: 'https://staging-admin.example',
    };
    const v = validateEliteEnvironment(process.env);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /dedicated staging project/i.test(e))).toBe(true);
  });

  it('accepts STAGING with dedicated project + CORS', () => {
    process.env = {
      ...prev,
      ELITE_ENV: 'STAGING',
      FIRESTORE_EMULATOR_HOST: undefined,
      FIREBASE_AUTH_EMULATOR_HOST: undefined,
      FIREBASE_STORAGE_EMULATOR_HOST: undefined,
      USE_EMULATOR: 'false',
      STAGING_FIREBASE_PROJECT_ID: 'elitego-staging',
      FIREBASE_PROJECT_ID: 'elitego-staging',
      CORS_ALLOWED_ORIGINS: 'https://staging-admin.example',
    };
    const v = validateEliteEnvironment(process.env);
    expect(v.ok).toBe(true);
  });
});

describe('Environment fail-closed rules', () => {
  const noEmulator = {
    ELITE_ENV: undefined,
    EG_ENV: undefined,
    USE_EMULATOR: 'false',
    FIRESTORE_EMULATOR_HOST: undefined,
    FIREBASE_AUTH_EMULATOR_HOST: undefined,
    FIREBASE_STORAGE_EMULATOR_HOST: undefined,
  };

  it('refuses to boot when ELITE_ENV is missing and no emulator is configured', () => {
    const v = validateEliteEnvironment({ ...noEmulator, FIREBASE_PROJECT_ID: 'szengo-3c533' });
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /ELITE_ENV is not set/.test(e))).toBe(true);
  });

  it('refuses an unrecognised ELITE_ENV instead of falling back to DEVELOPMENT', () => {
    const v = validateEliteEnvironment({ ...noEmulator, ELITE_ENV: 'PROD', FIREBASE_PROJECT_ID: 'x' });
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /not recognised/.test(e))).toBe(true);
  });

  it('refuses NODE_ENV=production with a development or emulator environment', () => {
    const dev = validateEliteEnvironment({
      ...noEmulator,
      ELITE_ENV: 'DEVELOPMENT',
      NODE_ENV: 'production',
      FIREBASE_PROJECT_ID: 'elitego-dev',
    });
    expect(dev.ok).toBe(false);
    expect(dev.errors.some((e) => /NODE_ENV=production/.test(e))).toBe(true);

    const emu = validateEliteEnvironment({
      NODE_ENV: 'production',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      FIREBASE_PROJECT_ID: 'szengo-3c533',
    });
    expect(emu.ok).toBe(false);
  });

  it('refuses DEVELOPMENT against the production project without emulators', () => {
    const v = validateEliteEnvironment({ ...noEmulator, ELITE_ENV: 'DEVELOPMENT', FIREBASE_PROJECT_ID: 'szengo-3c533' });
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /must not connect to the production Firebase project/.test(e))).toBe(true);
  });

  it('accepts explicit DEVELOPMENT against a separate project', () => {
    const v = validateEliteEnvironment({ ...noEmulator, ELITE_ENV: 'DEVELOPMENT', FIREBASE_PROJECT_ID: 'elitego-dev' });
    expect(v.ok).toBe(true);
  });

  it('accepts PRODUCTION only with a founder-named project and CORS origins', () => {
    const base = { ...noEmulator, ELITE_ENV: 'PRODUCTION', NODE_ENV: 'production' };
    expect(validateEliteEnvironment({ ...base, FIREBASE_PROJECT_ID: 'elitego-staging', CORS_ALLOWED_ORIGINS: 'https://a.example' }).ok).toBe(false);
    expect(validateEliteEnvironment({ ...base, FIREBASE_PROJECT_ID: 'szengo-3c533', CORS_ALLOWED_ORIGINS: 'https://a.example' }).ok).toBe(false);
    expect(
      validateEliteEnvironment({
        ...base,
        FIREBASE_PROJECT_ID: 'founder-named-prod',
        FOUNDER_PRODUCTION_FIREBASE_PROJECT_ID: 'founder-named-prod',
        CORS_ALLOWED_ORIGINS: 'https://a.example',
      }).ok
    ).toBe(true);
  });

  it('validates the env object passed in, not the ambient process env', () => {
    expect(resolveEliteEnv({ ELITE_ENV: 'staging' })).toBe('STAGING');
    expect(resolveEliteEnv({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' })).toBe('EMULATOR_PILOT');
  });
});

describe('Wave 9 CORS allowlist', () => {
  const prev = { ...process.env };

  afterEach(() => {
    process.env = { ...prev };
  });

  it('parses origins and rejects wildcard entries', () => {
    expect(parseAllowedOrigins('https://a.example, * , https://b.example')).toEqual([
      'https://a.example',
      'https://b.example',
    ]);
  });

  it('allows local Admin origins in emulator/dev', () => {
    process.env = {
      ...prev,
      ELITE_ENV: 'EMULATOR_PILOT',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      CORS_ALLOWED_ORIGINS: undefined,
    };
    expect(isOriginAllowed('http://127.0.0.1:5173')).toBe(true);
    expect(isOriginAllowed('http://localhost:3000')).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:3000')).toBe(true);
    expect(isOriginAllowed('https://evil.example')).toBe(false);
  });

  it('does not merge Vite Admin defaults into STAGING allowlist', () => {
    process.env = {
      ...prev,
      ELITE_ENV: 'STAGING',
      CORS_ALLOWED_ORIGINS: 'https://staging-admin.example',
      FIRESTORE_EMULATOR_HOST: undefined,
    };
    expect(isOriginAllowed('http://localhost:3000', process.env)).toBe(false);
  });

  it('staging allowlist is exact env list only', () => {
    process.env = {
      ...prev,
      ELITE_ENV: 'STAGING',
      CORS_ALLOWED_ORIGINS: 'https://staging-admin.example',
      FIRESTORE_EMULATOR_HOST: undefined,
    };
    const list = resolveCorsAllowlist(process.env);
    expect(list).toEqual(['https://staging-admin.example']);
    expect(isOriginAllowed('http://127.0.0.1:5173', process.env)).toBe(false);
    expect(isOriginAllowed('https://staging-admin.example', process.env)).toBe(true);
  });

  it('buildCorsOptions sets credentials and methods', () => {
    const opts = buildCorsOptions({
      ...process.env,
      ELITE_ENV: 'EMULATOR_PILOT',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
    });
    expect(opts.credentials).toBe(true);
    expect(opts.methods).toContain('GET');
  });
});
