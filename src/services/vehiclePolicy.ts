/**
 * Elite Go vehicle eligibility — year floor and helpers.
 * Vehicles older than MIN_VEHICLE_YEAR are rejected for registration,
 * vault confirmation (when year is supplied), and go-online.
 */

export const MIN_VEHICLE_YEAR = 2010;

export function parseVehicleYear(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Throws INVALID_ARGUMENT when year is present and below the floor. */
export function assertVehicleYearEligible(raw: unknown, label = 'Vehicle year'): number | null {
  const year = parseVehicleYear(raw);
  if (year == null) return null;
  if (year < MIN_VEHICLE_YEAR) {
    throw new Error(
      `INVALID_ARGUMENT: ${label} must be ${MIN_VEHICLE_YEAR} or newer. Vehicles older than ${MIN_VEHICLE_YEAR} are not eligible.`
    );
  }
  const current = new Date().getFullYear() + 1;
  if (year > current) {
    throw new Error(`INVALID_ARGUMENT: ${label} ${year} is not a valid model year.`);
  }
  return year;
}

/** Go-online / matching gate — rejects when year is known and too old. */
export function vehicleYearBlocksOnline(vehicleInfo: { year?: unknown } | null | undefined): string | null {
  if (!vehicleInfo) return null;
  const year = parseVehicleYear(vehicleInfo.year);
  if (year == null) return null;
  if (year < MIN_VEHICLE_YEAR) {
    return `Vehicle year ${year} is below the minimum (${MIN_VEHICLE_YEAR}). Update your vehicle before going online.`;
  }
  return null;
}
