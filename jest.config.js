module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.json' }]
  },
  // setupFiles runs before any module is loaded, ensuring emulator env vars
  // are in place when firebase-admin initialises for the first time.
  setupFiles: ['./tests/setup.ts'],
  // Allow longer timeouts for Firestore emulator operations in beforeAll/beforeEach.
  testTimeout: 30000
};
