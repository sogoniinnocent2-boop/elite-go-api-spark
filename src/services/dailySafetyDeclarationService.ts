import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { todayJohannesburg } from '../validation/identity';
import type { EligibilityReason } from './driverOnlineEligibility';

export const DEFAULT_DAILY_SAFETY_ATTESTATION_TEXT =
  'I declare that today, before going online on Elite Go, I have personally checked the vehicle I will use and confirm the statements below are true.';

export interface DailySafetyDeclarationStatus {
  required: boolean;
  satisfied: boolean;
  date: string;
}

export interface DailySafetyDeclarationInput {
  tyresSafe: boolean;
  brakesWorking: boolean;
  lightsWorking: boolean;
  seatbeltsWorking: boolean;
  noDangerousDamage: boolean;
  noMechanicalWarning: boolean;
}

function declarationCollection(driverUid: string) {
  return db.collection('users').doc(driverUid).collection('dailySafetyDeclarations');
}

function declarationIsComplete(data: Record<string, unknown> | undefined | null): boolean {
  if (!data) return false;
  const checks = [
    data.tyresSafe,
    data.brakesWorking,
    data.lightsWorking,
    data.seatbeltsWorking,
    data.noDangerousDamage,
    data.noMechanicalWarning,
  ];
  return checks.every((v) => v === true);
}

export function buildDailySafetyDeclarationStatus(params: {
  role: string;
  date: string;
  satisfied: boolean;
}): DailySafetyDeclarationStatus {
  return {
    required: params.role === 'DRIVER',
    satisfied: params.role === 'DRIVER' ? params.satisfied : true,
    date: params.date,
  };
}

export function dailySafetyDeclarationEligibilityReason(
  satisfied: boolean,
  date: string
): EligibilityReason | null {
  if (satisfied) return null;
  return {
    requirement: 'DAILY_SAFETY_DECLARATION',
    code: 'DAILY_SAFETY_DECLARATION_MISSING',
    status: 'MISSING',
    message: `Complete today's daily safety declaration (${date}) before going online.`,
  };
}

export async function loadDailySafetyDeclarationSatisfied(
  driverUid: string,
  nowMs = Date.now()
): Promise<{ date: string; satisfied: boolean }> {
  const date = todayJohannesburg(nowMs);
  const snap = await declarationCollection(driverUid).doc(date).get();
  return { date, satisfied: declarationIsComplete(snap.data()) };
}

export async function submitDailySafetyDeclaration(
  driverUid: string,
  input: DailySafetyDeclarationInput
): Promise<{ date: string; satisfied: true }> {
  const requiredFields: (keyof DailySafetyDeclarationInput)[] = [
    'tyresSafe',
    'brakesWorking',
    'lightsWorking',
    'seatbeltsWorking',
    'noDangerousDamage',
    'noMechanicalWarning',
  ];
  for (const key of requiredFields) {
    if (input[key] !== true) {
      throw Object.assign(
        new Error('All daily safety checks must be confirmed before going online.'),
        { status: 400, code: 'DAILY_SAFETY_INCOMPLETE' }
      );
    }
  }
  const date = todayJohannesburg();
  await declarationCollection(driverUid).doc(date).set(
    {
      driverUid,
      date,
      tyresSafe: true,
      brakesWorking: true,
      lightsWorking: true,
      seatbeltsWorking: true,
      noDangerousDamage: true,
      noMechanicalWarning: true,
      attestedAt: FieldValue.serverTimestamp(),
      attestationText: DEFAULT_DAILY_SAFETY_ATTESTATION_TEXT,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  return { date, satisfied: true };
}

/** Test helper — seeds a valid same-day declaration for compliant driver fixtures. */
export async function seedDailySafetyDeclarationForToday(driverUid: string): Promise<void> {
  await submitDailySafetyDeclaration(driverUid, {
    tyresSafe: true,
    brakesWorking: true,
    lightsWorking: true,
    seatbeltsWorking: true,
    noDangerousDamage: true,
    noMechanicalWarning: true,
  });
}
