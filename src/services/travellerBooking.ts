/**
 * Book-for-someone-else sanitizer.
 * The authenticated passenger remains the booking owner. Traveller details never
 * change passengerUid and never impersonate another Elite Go account.
 */

export class TravellerBookingError extends Error {
  status = 400;
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

export interface TravellerBookingInput {
  bookedForOther?: unknown;
  travellerName?: unknown;
  travellerPhone?: unknown;
}

export interface TravellerBookingRecord {
  bookedForOther: boolean;
  travellerName: string | null;
  travellerPhoneLast4: string | null;
  /** Full number is returned only so the API can store it off the trip document. */
  travellerPhone: string | null;
}

const NAME_RE = /^[\p{L}][\p{L}\s'.-]{1,79}$/u;

export function normalizeSaMobile(raw: string): string | null {
  const digits = raw.replace(/[^\d+]/g, '');
  let national = digits;
  if (national.startsWith('+27')) national = `0${national.slice(3)}`;
  else if (national.startsWith('27') && national.length === 11) national = `0${national.slice(2)}`;
  if (!/^0[6-8]\d{8}$/.test(national)) return null;
  return national;
}

export function normalizeTravellerBooking(input: TravellerBookingInput): TravellerBookingRecord {
  const booked = input.bookedForOther === true;
  if (!booked) {
    return {
      bookedForOther: false,
      travellerName: null,
      travellerPhoneLast4: null,
      travellerPhone: null,
    };
  }

  const name = String(input.travellerName || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (!NAME_RE.test(name)) {
    throw new TravellerBookingError(
      'Enter the traveller name (letters only, at least 2 characters).',
      'TRAVELLER_NAME_REQUIRED'
    );
  }

  const phoneRaw = String(input.travellerPhone || '').trim();
  if (!phoneRaw) {
    throw new TravellerBookingError(
      'Enter the traveller mobile number so the driver can identify the correct passenger.',
      'TRAVELLER_PHONE_REQUIRED'
    );
  }
  const phone = normalizeSaMobile(phoneRaw);
  if (!phone) {
    throw new TravellerBookingError(
      'Enter a valid South African mobile number for the traveller.',
      'TRAVELLER_PHONE_INVALID'
    );
  }

  return {
    bookedForOther: true,
    travellerName: name,
    travellerPhoneLast4: phone.slice(-4),
    travellerPhone: phone,
  };
}

/** Private traveller phone must be deleted when the trip is no longer active. */
export function shouldRevokeTravellerContact(status: unknown): boolean {
  const id = String(status || '').trim().toUpperCase();
  return id === 'CANCELLED' || id === 'COMPLETED' || id === 'EXPIRED';
}

/** Fields safe to persist on the trip document (readable by owner and assigned driver). */
export function travellerTripFields(record: TravellerBookingRecord): Record<string, unknown> {
  if (!record.bookedForOther) {
    return { bookedForOther: false };
  }
  return {
    bookedForOther: true,
    travellerName: record.travellerName,
    travellerPhoneLast4: record.travellerPhoneLast4,
    travellerNotifyStatus: 'NOT_SENT',
    travellerNotifyNote:
      'Elite Go does not claim an SMS was sent to the traveller unless a configured provider confirms delivery.',
  };
}
