import {
  isStagingTestFixture,
  stagingTestFixturesEnabled,
  STAGING_TEST_FIXTURE_LABEL,
} from '../src/services/stagingTestFixture';

const fixtureUser = {
  role: 'DRIVER',
  stagingTestFixture: true,
  stagingTestData: true,
  stagingFixtureLabel: STAGING_TEST_FIXTURE_LABEL,
  stagingFixtureDashboardAccess: true,
};

describe('stagingTestFixture', () => {
  it('enables fixtures only on STAGING with elitego-staging', () => {
    expect(
      stagingTestFixturesEnabled({
        ELITE_ENV: 'STAGING',
        FIREBASE_PROJECT_ID: 'elitego-staging',
        STAGING_FIREBASE_PROJECT_ID: 'elitego-staging',
      })
    ).toBe(true);
  });

  it('rejects production, emulator, and non-staging projects', () => {
    expect(
      stagingTestFixturesEnabled({
        ELITE_ENV: 'PRODUCTION',
        FIREBASE_PROJECT_ID: 'elitego-staging',
      })
    ).toBe(false);
    expect(
      stagingTestFixturesEnabled({
        ELITE_ENV: 'STAGING',
        FIREBASE_PROJECT_ID: 'szengo-3c533',
        STAGING_FIREBASE_PROJECT_ID: 'elitego-staging',
      })
    ).toBe(false);
    expect(
      stagingTestFixturesEnabled({
        ELITE_ENV: 'EMULATOR_PILOT',
        FIREBASE_PROJECT_ID: 'szengo-3c533',
      })
    ).toBe(false);
  });

  it('requires every TEST DATA marker and ignores client-looking partial flags', () => {
    const env = {
      ELITE_ENV: 'STAGING',
      FIREBASE_PROJECT_ID: 'elitego-staging',
      STAGING_FIREBASE_PROJECT_ID: 'elitego-staging',
    };
    expect(isStagingTestFixture(fixtureUser, env)).toBe(true);
    expect(isStagingTestFixture({ ...fixtureUser, stagingFixtureLabel: 'APPROVED' }, env)).toBe(false);
    expect(isStagingTestFixture({ ...fixtureUser, stagingTestData: false }, env)).toBe(false);
    expect(isStagingTestFixture({ ...fixtureUser, role: 'SUPER_ADMIN' }, env)).toBe(false);
    expect(
      isStagingTestFixture(fixtureUser, {
        ELITE_ENV: 'PRODUCTION',
        FIREBASE_PROJECT_ID: 'elitego-staging',
      })
    ).toBe(false);
  });
});
