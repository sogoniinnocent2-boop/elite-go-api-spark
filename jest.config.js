module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts', '**/src/tests/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.json' }]
  },
  // setupFiles runs before any module is loaded, ensuring emulator env vars
  // are in place when firebase-admin initialises for the first time.
  setupFiles: ['./tests/setup.ts'],
  setupFilesAfterEnv: ['./tests/jest.afterEnv.ts'],
  // Allow longer timeouts for Firestore emulator operations in beforeAll/beforeEach.
  testTimeout: 30000,
  // firebase-admin / gRPC keep the event loop alive after suites finish; force a
  // clean CI exit once assertions complete. Use npm run test:detect-open-handles
  // when diagnosing new leaks (do not use that flag on the default path).
  forceExit: true
};
