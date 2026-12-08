/**
 * Elite Go — Runtime mode helpers for financial safety.
 *
 * Emulator financial shortcuts must be impossible to activate in production.
 */

export function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * True only when explicitly running against local emulators with the
 * ALLOW_EMULATOR_FINANCIAL_SHORTCUTS flag. Never true in production.
 */
export function isFinancialEmulatorMode(): boolean {
  if (isProductionRuntime()) return false;
  if (process.env.ALLOW_EMULATOR_FINANCIAL_SHORTCUTS !== 'true') return false;
  return (
    process.env.USE_EMULATOR === 'true' ||
    !!process.env.FIRESTORE_EMULATOR_HOST ||
    !!process.env.FIREBASE_AUTH_EMULATOR_HOST
  );
}

export function assertNotProductionForEmulatorShortcut(action: string): void {
  if (isProductionRuntime()) {
    throw new Error(
      `PRODUCTION_BLOCKED: Emulator financial shortcut "${action}" cannot run when NODE_ENV=production.`
    );
  }
  if (!isFinancialEmulatorMode()) {
    throw new Error(
      `EMULATOR_SHORTCUT_DISABLED: "${action}" requires USE_EMULATOR/FIRESTORE_EMULATOR_HOST ` +
      `and ALLOW_EMULATOR_FINANCIAL_SHORTCUTS=true. Production settlement requires provider evidence.`
    );
  }
}
