/**
 * One category rule for the offer feed, the push recipient list and trip accept.
 * Fails closed (owner decision D1): Female Only needs the server-owned
 * `femaleOnlyEligible === true`; XL and Van need a verified `vehicleSeatCapacity >= 7`.
 * Both fields are written only by the audited admin eligibility endpoint.
 */

export const LARGE_VEHICLE_CATEGORIES = ['xl', 'van'] as const;
export const LARGE_VEHICLE_MIN_SEATS = 7;

export type CategoryDecision =
  | { eligible: true }
  | { eligible: false; code: 'CATEGORY_NOT_ELIGIBLE'; reason: 'FEMALE_ONLY_NOT_ELIGIBLE' | 'SEAT_CAPACITY_NOT_VERIFIED' | 'SEAT_CAPACITY_TOO_SMALL'; message: string };

export function categoryEligibility(
  driver: Record<string, any> | null | undefined,
  rideCategory: unknown
): CategoryDecision {
  const category = String(rideCategory ?? '').toLowerCase();
  if (category === 'female_only' && driver?.femaleOnlyEligible !== true) {
    return {
      eligible: false,
      code: 'CATEGORY_NOT_ELIGIBLE',
      reason: 'FEMALE_ONLY_NOT_ELIGIBLE',
      message: 'This Female Only request can only be accepted by drivers approved for Female Only trips.',
    };
  }
  if ((LARGE_VEHICLE_CATEGORIES as readonly string[]).includes(category)) {
    const seats = Number(driver?.vehicleSeatCapacity);
    if (!Number.isFinite(seats) || seats <= 0) {
      return {
        eligible: false,
        code: 'CATEGORY_NOT_ELIGIBLE',
        reason: 'SEAT_CAPACITY_NOT_VERIFIED',
        message: 'Your vehicle seat capacity has not been verified for XL trips.',
      };
    }
    if (seats < LARGE_VEHICLE_MIN_SEATS) {
      return {
        eligible: false,
        code: 'CATEGORY_NOT_ELIGIBLE',
        reason: 'SEAT_CAPACITY_TOO_SMALL',
        message: `XL trips need a vehicle with at least ${LARGE_VEHICLE_MIN_SEATS} passenger seats.`,
      };
    }
  }
  return { eligible: true };
}

export function isCategoryEligible(driver: Record<string, any> | null | undefined, rideCategory: unknown): boolean {
  return categoryEligibility(driver, rideCategory).eligible;
}

export interface DriverEligibilityPatch {
  femaleOnlyEligible?: boolean;
  vehicleSeatCapacity?: number;
}

/** Validates an admin eligibility change. Throws with a client-safe message. */
export function parseEligibilityPatch(body: Record<string, any>): { patch: DriverEligibilityPatch; reason: string } {
  const patch: DriverEligibilityPatch = {};
  if (body.femaleOnlyEligible !== undefined) {
    if (typeof body.femaleOnlyEligible !== 'boolean') throw new Error('femaleOnlyEligible must be true or false.');
    patch.femaleOnlyEligible = body.femaleOnlyEligible;
  }
  if (body.vehicleSeatCapacity !== undefined) {
    const seats = Number(body.vehicleSeatCapacity);
    if (!Number.isInteger(seats) || seats < 1 || seats > 22) throw new Error('vehicleSeatCapacity must be a whole number from 1 to 22.');
    patch.vehicleSeatCapacity = seats;
  }
  if (!Object.keys(patch).length) throw new Error('Provide femaleOnlyEligible or vehicleSeatCapacity.');
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 5) throw new Error('A reason of at least 5 characters is required.');
  return { patch, reason: reason.slice(0, 500) };
}
