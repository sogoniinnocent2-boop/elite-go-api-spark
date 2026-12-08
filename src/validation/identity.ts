/**
 * Server-side identity validation shared by every registration journey
 * (Passenger, Elite Driver, Taxi Driver, Fleet Owner, fleet-added drivers).
 * Never log the values passed in here.
 */

export type IdentityDocumentType = 'SA_ID' | 'PASSPORT';
export type IdentityPurpose = 'PASSENGER' | 'ELITE_DRIVER' | 'TAXI_DRIVER' | 'FLEET_OWNER' | 'FLEET_DRIVER';

export const MINIMUM_AGE: Record<IdentityPurpose, number> = {
  PASSENGER: 18,
  FLEET_OWNER: 18,
  ELITE_DRIVER: 21,
  TAXI_DRIVER: 21,
  FLEET_DRIVER: 21,
};

export interface IdentityInput {
  documentType?: unknown;
  number?: unknown;
  issuingCountryIso2?: unknown;
  nationalityIso2?: unknown;
  expiryDate?: unknown;
  dateOfBirth?: unknown;
}

export interface ValidIdentity {
  documentType: IdentityDocumentType;
  number: string;
  numberLast4: string;
  numberMasked: string;
  issuingCountryIso2: string;
  nationalityIso2: string;
  expiryDate: string;
  dateOfBirth: string;
  citizenship: 'CITIZEN' | 'PERMANENT_RESIDENT' | '';
}

export type IdentityResult =
  | { ok: true; identity: ValidIdentity }
  | { ok: false; fieldErrors: Record<string, string>; message: string };

/** Calendar date in South Africa (UTC+2, no daylight saving). */
export function todayJohannesburg(nowMs = Date.now()): string {
  return new Date(nowMs + 2 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function maskIdentityNumber(number: string): string {
  const clean = String(number || '').replace(/[^A-Za-z0-9]/g, '');
  if (!clean) return '';
  return `•••• ${clean.slice(-4)}`;
}

function isRealDate(year: number, month: number, day: number): boolean {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

export function ageOn(dateOfBirth: string, today: string): number {
  const [by, bm, bd] = dateOfBirth.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  let age = ty - by;
  if (tm < bm || (tm === bm && td < bd)) age -= 1;
  return age;
}

export type SaIdCheck =
  | { ok: true; digits: string; dateOfBirth: string; citizenship: 'CITIZEN' | 'PERMANENT_RESIDENT' }
  | { ok: false; code: 'SA_ID_FORMAT' | 'SA_ID_DATE' | 'SA_ID_CITIZENSHIP' | 'SA_ID_CHECKSUM'; message: string };

export function checkSouthAfricanId(raw: unknown, today = todayJohannesburg()): SaIdCheck {
  const digits = String(raw ?? '').replace(/[\s-]/g, '');
  if (!/^\d{13}$/.test(digits)) {
    return { ok: false, code: 'SA_ID_FORMAT', message: 'A South African ID number has exactly 13 digits.' };
  }
  const yy = Number(digits.slice(0, 2));
  const mm = Number(digits.slice(2, 4));
  const dd = Number(digits.slice(4, 6));
  const currentYear = Number(today.slice(0, 4));
  let year = 2000 + yy;
  if (year > currentYear) year -= 100;
  if (!isRealDate(year, mm, dd)) {
    return { ok: false, code: 'SA_ID_DATE', message: 'The first six digits of the ID number are not a valid date of birth.' };
  }
  const dateOfBirth = `${year}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  if (dateOfBirth > today) {
    return { ok: false, code: 'SA_ID_DATE', message: 'The date of birth in the ID number is in the future.' };
  }
  const citizenDigit = digits[10];
  if (citizenDigit !== '0' && citizenDigit !== '1') {
    return { ok: false, code: 'SA_ID_CITIZENSHIP', message: 'The ID number has an invalid citizenship digit.' };
  }
  if (!luhnValid(digits)) {
    return { ok: false, code: 'SA_ID_CHECKSUM', message: 'The ID number check digit is wrong. Check the number and try again.' };
  }
  return { ok: true, digits, dateOfBirth, citizenship: citizenDigit === '0' ? 'CITIZEN' : 'PERMANENT_RESIDENT' };
}

export function normalisePassportNumber(raw: unknown): string {
  return String(raw ?? '').toUpperCase().replace(/[\s-]/g, '');
}

function iso2(raw: unknown): string {
  return String(raw ?? '').trim().toUpperCase();
}

/**
 * Validates an identity document. `purpose` drives the age check, which only
 * runs when a date of birth is known (always for SA ID, optional for passports).
 */
export function validateIdentity(
  input: IdentityInput,
  purpose: IdentityPurpose,
  today = todayJohannesburg()
): IdentityResult {
  const fieldErrors: Record<string, string> = {};
  const type = String(input.documentType ?? '').toUpperCase();
  if (type !== 'SA_ID' && type !== 'PASSPORT') {
    return { ok: false, fieldErrors: { documentType: 'DOCUMENT_TYPE' }, message: 'Choose South African ID or passport.' };
  }

  let identity: ValidIdentity;
  if (type === 'SA_ID') {
    const check = checkSouthAfricanId(input.number, today);
    if (!check.ok) {
      return { ok: false, fieldErrors: { number: check.code }, message: check.message };
    }
    identity = {
      documentType: 'SA_ID',
      number: check.digits,
      numberLast4: check.digits.slice(-4),
      numberMasked: maskIdentityNumber(check.digits),
      issuingCountryIso2: 'ZA',
      nationalityIso2: check.citizenship === 'CITIZEN' ? 'ZA' : iso2(input.nationalityIso2),
      expiryDate: '',
      dateOfBirth: check.dateOfBirth,
      citizenship: check.citizenship,
    };
  } else {
    const number = normalisePassportNumber(input.number);
    if (!/^[A-Z0-9]{6,15}$/.test(number)) fieldErrors.number = 'PASSPORT_FORMAT';
    const issuing = iso2(input.issuingCountryIso2);
    if (!/^[A-Z]{2}$/.test(issuing)) fieldErrors.issuingCountryIso2 = 'ISSUING_COUNTRY_REQUIRED';
    const nationality = iso2(input.nationalityIso2);
    if (!/^[A-Z]{2}$/.test(nationality)) fieldErrors.nationalityIso2 = 'NATIONALITY_REQUIRED';
    const expiry = String(input.expiryDate ?? '').trim();
    const expiryMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiry);
    if (!expiryMatch || !isRealDate(Number(expiryMatch[1]), Number(expiryMatch[2]), Number(expiryMatch[3]))) {
      fieldErrors.expiryDate = 'EXPIRY_FORMAT';
    } else if (expiry < today) {
      fieldErrors.expiryDate = 'PASSPORT_EXPIRED';
    }
    const dobRaw = String(input.dateOfBirth ?? '').trim();
    let dateOfBirth = '';
    if (dobRaw) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dobRaw);
      if (!m || !isRealDate(Number(m[1]), Number(m[2]), Number(m[3])) || dobRaw > today) {
        fieldErrors.dateOfBirth = 'DATE_OF_BIRTH_FORMAT';
      } else {
        dateOfBirth = dobRaw;
      }
    }
    if (Object.keys(fieldErrors).length) {
      return { ok: false, fieldErrors, message: passportMessage(fieldErrors) };
    }
    identity = {
      documentType: 'PASSPORT',
      number,
      numberLast4: number.slice(-4),
      numberMasked: maskIdentityNumber(number),
      issuingCountryIso2: issuing,
      nationalityIso2: nationality,
      expiryDate: expiry,
      dateOfBirth,
      citizenship: '',
    };
  }

  if (identity.dateOfBirth) {
    const minimum = MINIMUM_AGE[purpose];
    if (ageOn(identity.dateOfBirth, today) < minimum) {
      return {
        ok: false,
        fieldErrors: { number: 'UNDER_MINIMUM_AGE' },
        message: `You must be at least ${minimum} years old for this account.`,
      };
    }
  }
  return { ok: true, identity };
}

function passportMessage(errors: Record<string, string>): string {
  if (errors.expiryDate === 'PASSPORT_EXPIRED') return 'This passport has expired. Use a valid passport.';
  if (errors.number) return 'Enter a valid passport number (6 to 15 letters or digits).';
  if (errors.issuingCountryIso2) return 'Select the country that issued the passport.';
  if (errors.nationalityIso2) return 'Select your nationality.';
  if (errors.expiryDate) return 'Enter the passport expiry date as YYYY-MM-DD.';
  return 'Enter a valid date of birth as YYYY-MM-DD.';
}
