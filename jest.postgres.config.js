module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests-postgres/**/*.test.ts', '**/tests/**/*.test.ts', '**/src/tests/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.json', diagnostics: false }],
  },
  setupFiles: ['./tests-postgres/setup.ts'],
  setupFilesAfterEnv: ['./tests-postgres/afterEnv.ts'],
  testTimeout: 60000,
  forceExit: true,
};
