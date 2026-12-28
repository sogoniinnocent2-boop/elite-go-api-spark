process.env.NODE_ENV = 'test';
process.env.ELITE_DATA_BACKEND = 'postgres';
process.env.ELITE_ENV = 'STAGING';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'pglite:memory';
process.env.AUTH_JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef';
process.env.FILE_ENCRYPTION_KEY = 'test-only-file-key-0123456789abcdef';
process.env.CORS_ALLOWED_ORIGINS = 'https://www.elitego.co.za';
process.env.WELCOME_EMAIL_ON_IDENTITY = 'false';
process.env.PRICING_SERVER_ROUTING = 'false';
process.env.USE_EMULATOR = 'false';
for (const k of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST', 'FIREBASE_PROJECT_ID', 'STAGING_FIREBASE_PROJECT_ID', 'FIREBASE_SERVICE_ACCOUNT_JSON']) {
  delete process.env[k];
}
