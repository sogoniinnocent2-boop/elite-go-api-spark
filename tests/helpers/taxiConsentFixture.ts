/**
 * Shared explicit consent fixture for pre-Mission-16 Taxi/Fleet unit and integration tests.
 * Test-side ONLY — production code NEVER supplies default consent values.
 * Tests asserting missing/false/stale/spoofed consent rejection MUST NOT spread this helper.
 */
export const EXPLICIT_TAXI_CONSENT = {
  declarationAccepted: true,
  isTermsAccepted: true,
  isPrivacyAcknowledged: true,
  termsVersion: '1.0',
  privacyVersion: '1.0',
  clientPlatform: 'API',
} as const;
