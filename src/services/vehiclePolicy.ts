/**
 * Elite Go vehicle eligibility — year floor, class classification, and service rules.
 * - Small passenger cars (<=5 seats): eligible for Elite Driver; not eligible for Taxi.
 * - Six-seaters (exactly 6 seats): eligible for BOTH Elite Driver and Taxi services.
 * - Seven-seater / multi-seat (7..9 seats): eligible for BOTH Elite Driver and Taxi services.
 * - Minibuses / Quantum (10+ seats or explicit MINIBUS class): Taxi only; blocked from ordinary Driver.
 */

export const MIN_VEHICLE_YEAR = 2010;

export type VehicleServiceClass = 'SMALL_CAR' | 'SIX_SEATER' | 'SEVEN_SEATER' | 'MINIBUS';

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

export function classifyVehicleClass(vehicle: {
  vehicleClass?: unknown;
  vehicleType?: unknown;
  bodyType?: unknown;
  seatCapacity?: unknown;
  vehicleSeatCapacity?: unknown;
  capacity?: unknown;
} | null | undefined): VehicleServiceClass {
  if (!vehicle) return 'SMALL_CAR';
  const rawClass = String(vehicle.vehicleClass ?? vehicle.vehicleType ?? vehicle.bodyType ?? '').trim().toUpperCase();
  const seatsRaw = vehicle.seatCapacity ?? vehicle.vehicleSeatCapacity ?? vehicle.capacity;
  const seats = typeof seatsRaw === 'number' && Number.isFinite(seatsRaw)
    ? Math.floor(seatsRaw)
    : Number.parseInt(String(seatsRaw ?? ''), 10);

  if (
    rawClass.includes('MINIBUS') ||
    rawClass.includes('QUANTUM') ||
    rawClass.includes('KOMBI') ||
    (Number.isFinite(seats) && seats >= 10)
  ) {
    return 'MINIBUS';
  }
  if (
    rawClass.includes('SIX') ||
    rawClass === '6_SEATER' ||
    rawClass === 'SIX_SEATER' ||
    (Number.isFinite(seats) && seats === 6)
  ) {
    return 'SIX_SEATER';
  }
  if (
    rawClass.includes('SEVEN') ||
    rawClass === '7_SEATER' ||
    rawClass === 'XL' ||
    rawClass === 'MPV' ||
    (Number.isFinite(seats) && seats >= 7 && seats <= 9)
  ) {
    return 'SEVEN_SEATER';
  }
  return 'SMALL_CAR';
}

export function vehicleEligibilityForService(vehicleClass: VehicleServiceClass) {
  return {
    vehicleClass,
    driverEligible: vehicleClass === 'SMALL_CAR' || vehicleClass === 'SIX_SEATER' || vehicleClass === 'SEVEN_SEATER',
    taxiEligible: vehicleClass === 'SIX_SEATER' || vehicleClass === 'SEVEN_SEATER' || vehicleClass === 'MINIBUS',
  };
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

/** Blocks Minibus vehicles from ordinary Elite Driver dispatch; allows small cars, 6-seaters and 7-seaters. */
export function vehicleClassBlocksDriverOnline(vehicleInfo: Record<string, unknown> | null | undefined): string | null {
  if (!vehicleInfo) return null;
  const cls = classifyVehicleClass(vehicleInfo);
  if (cls === 'MINIBUS') {
    return 'Minibus vehicles (10+ seats) operate under Taxi Services only and cannot go online as an ordinary Elite Driver.';
  }
  return null;
}
