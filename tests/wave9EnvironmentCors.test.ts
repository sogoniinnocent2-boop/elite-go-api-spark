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
      STAGING_FIREBASE_PROJECT_ID: 'elite-go-staging-PLACEHOLDER',
      FIREBASE_PROJECT_ID: 'elite-go-staging-PLACEHOLDER',
      CORS_ALLOWED_ORIGINS: 'https://staging-admin.example',
    };
    const v = validateEliteEnvironment(process.env);
    expect(v.ok).toBe(true);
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
