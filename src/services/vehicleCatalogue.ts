/**
 * Elite Go curated vehicle catalogue (South African market).
 *
 * IMPORTANT — this is a CURATED catalogue maintained by Elite Go, NOT an authoritative
 * registry such as eNaTIS or a licensed vehicle-data provider. It is used to
 *   1. cross-check user-declared seating capacity (so seats are never trusted alone),
 *   2. force minibus / Quantum classification regardless of what a user declares,
 *   3. flag mismatches for MANUAL ADMIN REVIEW rather than silently approving.
 *
 * A catalogue match raises classification confidence; it never approves a vehicle.
 * Seating differs between trims of the same model, so each entry lists the seat counts
 * that exist for it ("seatOptions") instead of assuming one value per make.
 */

export type CatalogueBodyType =
  | 'HATCHBACK'
  | 'SEDAN'
  | 'SUV'
  | 'MPV'
  | 'BAKKIE'
  | 'PANEL_VAN'
  | 'MINIBUS';

export interface CatalogueEntry {
  make: string;
  /** Model name; a declared model that STARTS WITH this (normalised) value matches. */
  model: string;
  bodyType: CatalogueBodyType;
  /** Seat counts that genuinely exist for this model across trims. */
  seatOptions: number[];
  /** When true the model is a minibus / Quantum-type taxi vehicle regardless of declared seats. */
  forceMinibus?: boolean;
  /** Optional first/last production model year (inclusive) for the nameplate. */
  yearFrom?: number;
  yearTo?: number;
}

export function normaliseCatalogueKey(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const E = (
  make: string,
  model: string,
  bodyType: CatalogueBodyType,
  seatOptions: number[],
  extra: Partial<CatalogueEntry> = {}
): CatalogueEntry => ({ make, model, bodyType, seatOptions, ...extra });

export const VEHICLE_CATALOGUE: readonly CatalogueEntry[] = [
  // ── Minibus / Quantum class (Taxi only) ────────────────────────────────────
  E('Toyota', 'Quantum', 'MINIBUS', [9, 10, 14, 15], { forceMinibus: true }),
  E('Toyota', 'HiAce Sesfikile', 'MINIBUS', [14, 15], { forceMinibus: true }),
  E('Toyota', 'Sesfikile', 'MINIBUS', [14, 15], { forceMinibus: true }),
  E('Nissan', 'NV350 Impendulo', 'MINIBUS', [14, 15], { forceMinibus: true }),
  E('Nissan', 'Impendulo', 'MINIBUS', [14, 15], { forceMinibus: true }),
  E('Mercedes-Benz', 'Sprinter', 'MINIBUS', [10, 14, 15, 16, 18, 22], { forceMinibus: true }),
  E('Iveco', 'Daily', 'MINIBUS', [14, 15, 16, 18, 22], { forceMinibus: true }),
  E('Hyundai', 'H350', 'MINIBUS', [12, 14, 15], { forceMinibus: true }),
  E('Foton', 'View', 'MINIBUS', [14, 15, 16], { forceMinibus: true }),
  E('Volkswagen', 'Crafter Bus', 'MINIBUS', [14, 15, 16], { forceMinibus: true }),
  E('Peugeot', 'Boxer Bus', 'MINIBUS', [14, 15, 16], { forceMinibus: true }),

  // ── 7-seater / multi-seat passenger vehicles (Driver + Taxi) ───────────────
  E('Toyota', 'Avanza', 'MPV', [7], { yearFrom: 2006 }),
  E('Toyota', 'Rumion', 'MPV', [7], { yearFrom: 2021 }),
  E('Toyota', 'Innova', 'MPV', [7, 8], { yearFrom: 2016 }),
  E('Toyota', 'Fortuner', 'SUV', [7], { yearFrom: 2005 }),
  E('Toyota', 'Corolla Quest', 'SEDAN', [5], { yearFrom: 2014 }),
  E('Toyota', 'Verso', 'MPV', [5, 7], { yearFrom: 2009, yearTo: 2018 }),
  E('Toyota', 'Prado', 'SUV', [5, 7]),
  E('Toyota', 'Land Cruiser', 'SUV', [5, 7, 8]),
  E('Suzuki', 'Ertiga', 'MPV', [7], { yearFrom: 2018 }),
  E('Suzuki', 'XL6', 'MPV', [6, 7], { yearFrom: 2022 }),
  E('Suzuki', 'Grand Vitara', 'SUV', [5, 7]),
  E('Nissan', 'Livina', 'MPV', [5, 7], { yearFrom: 2007 }),
  E('Nissan', 'Grand Livina', 'MPV', [7], { yearFrom: 2007 }),
  E('Nissan', 'NV200', 'PANEL_VAN', [5, 7]),
  E('Nissan', 'Qashqai+2', 'SUV', [7]),
  E('Honda', 'Mobilio', 'MPV', [7]),
  E('Kia', 'Carnival', 'MPV', [7, 8, 9]),
  E('Kia', 'Sedona', 'MPV', [7, 8]),
  E('Kia', 'Carens', 'MPV', [5, 7]),
  E('Hyundai', 'H-1', 'MPV', [8, 9], { yearFrom: 2008 }),
  E('Hyundai', 'Staria', 'MPV', [7, 9, 11], { yearFrom: 2022 }),
  E('Hyundai', 'Santa Fe', 'SUV', [5, 7]),
  E('Mercedes-Benz', 'Vito', 'MPV', [6, 7, 8, 9]),
  E('Mercedes-Benz', 'Viano', 'MPV', [6, 7, 8]),
  E('Mercedes-Benz', 'V-Class', 'MPV', [6, 7, 8]),
  E('Volkswagen', 'Caravelle', 'MPV', [6, 7, 8, 9]),
  E('Volkswagen', 'Multivan', 'MPV', [6, 7]),
  E('Volkswagen', 'Touran', 'MPV', [5, 7]),
  E('Volkswagen', 'Kombi', 'MPV', [7, 8, 9]),
  E('Ford', 'Tourneo', 'MPV', [8, 9]),
  E('Ford', 'Everest', 'SUV', [7]),
  E('Ford', 'S-Max', 'MPV', [5, 7]),
  E('Renault', 'Grand Scenic', 'MPV', [5, 7]),
  E('Renault', 'Triber', 'MPV', [5, 7], { yearFrom: 2019 }),
  E('Chevrolet', 'Spark', 'HATCHBACK', [5]),
  E('Chevrolet', 'Captiva', 'SUV', [5, 7]),
  E('Mitsubishi', 'Pajero', 'SUV', [5, 7]),
  E('Mitsubishi', 'Xpander', 'MPV', [7], { yearFrom: 2018 }),
  E('Isuzu', 'MU-X', 'SUV', [5, 7], { yearFrom: 2014 }),
  E('Chery', 'Tiggo 8', 'SUV', [5, 7]),
  E('Haval', 'H9', 'SUV', [5, 7]),
  E('Mahindra', 'Scorpio', 'SUV', [7, 9]),

  // ── Small / normal passenger cars (Driver only) ────────────────────────────
  E('Toyota', 'Etios', 'HATCHBACK', [5]),
  E('Toyota', 'Corolla', 'SEDAN', [5]),
  E('Toyota', 'Corolla Cross', 'SUV', [5]),
  E('Toyota', 'Starlet', 'HATCHBACK', [5]),
  E('Toyota', 'Yaris', 'HATCHBACK', [5]),
  E('Toyota', 'Vitz', 'HATCHBACK', [5]),
  E('Toyota', 'Aygo', 'HATCHBACK', [4, 5]),
  E('Volkswagen', 'Polo', 'HATCHBACK', [5]),
  E('Volkswagen', 'Polo Vivo', 'HATCHBACK', [5]),
  E('Volkswagen', 'Golf', 'HATCHBACK', [5]),
  E('Volkswagen', 'Jetta', 'SEDAN', [5]),
  E('Suzuki', 'Swift', 'HATCHBACK', [5]),
  E('Suzuki', 'Dzire', 'SEDAN', [5]),
  E('Suzuki', 'Celerio', 'HATCHBACK', [4, 5]),
  E('Suzuki', 'S-Presso', 'HATCHBACK', [5]),
  E('Suzuki', 'Baleno', 'HATCHBACK', [5]),
  E('Hyundai', 'i10', 'HATCHBACK', [4, 5]),
  E('Hyundai', 'Grand i10', 'HATCHBACK', [5]),
  E('Hyundai', 'i20', 'HATCHBACK', [5]),
  E('Hyundai', 'Accent', 'SEDAN', [5]),
  E('Kia', 'Picanto', 'HATCHBACK', [4, 5]),
  E('Kia', 'Rio', 'HATCHBACK', [5]),
  E('Nissan', 'Micra', 'HATCHBACK', [5]),
  E('Nissan', 'Almera', 'SEDAN', [5]),
  E('Nissan', 'Magnite', 'SUV', [5]),
  E('Renault', 'Kwid', 'HATCHBACK', [4, 5]),
  E('Renault', 'Clio', 'HATCHBACK', [5]),
  E('Ford', 'Figo', 'HATCHBACK', [5]),
  E('Ford', 'Fiesta', 'HATCHBACK', [5]),
  E('Honda', 'Jazz', 'HATCHBACK', [5]),
  E('Honda', 'Ballade', 'SEDAN', [5]),
  E('Datsun', 'Go', 'HATCHBACK', [5, 7]),
  E('Mazda', 'Mazda2', 'HATCHBACK', [5]),
  E('Mazda', 'Mazda3', 'SEDAN', [5]),
  E('Chery', 'QQ', 'HATCHBACK', [4, 5]),
  E('Opel', 'Corsa', 'HATCHBACK', [5]),
  E('BMW', '3 Series', 'SEDAN', [5]),
  E('Mercedes-Benz', 'C-Class', 'SEDAN', [5]),
  E('Audi', 'A3', 'SEDAN', [5]),
];

export interface CatalogueLookup {
  entry: CatalogueEntry;
  /** Normalised key length that matched — longest match wins. */
  matchLength: number;
}

/** Longest-prefix match on normalised make + model. Returns null when the vehicle is unknown. */
export function lookupVehicleCatalogue(
  make: unknown,
  model: unknown,
  year?: number | null
): CatalogueLookup | null {
  const makeKey = normaliseCatalogueKey(make);
  const modelKey = normaliseCatalogueKey(model);
  if (!modelKey) return null;
  let best: CatalogueLookup | null = null;
  for (const entry of VEHICLE_CATALOGUE) {
    const entryMake = normaliseCatalogueKey(entry.make);
    // Make is optional: users often type "Toyota Quantum" in the model field.
    const makeOk = makeKey ? makeKey === entryMake || modelKey.startsWith(entryMake) : true;
    if (!makeOk) continue;
    const entryModel = normaliseCatalogueKey(entry.model);
    const modelAfterMake = modelKey.startsWith(entryMake) ? modelKey.slice(entryMake.length) : modelKey;
    if (!entryModel || !(modelAfterMake.startsWith(entryModel) || modelKey.startsWith(entryModel))) continue;
    if (!makeKey && !modelKey.startsWith(entryMake)) {
      // Without a make, only accept model names distinctive enough to be unambiguous.
      if (!entry.forceMinibus) continue;
    }
    if (year != null) {
      if (entry.yearFrom != null && year < entry.yearFrom) continue;
      if (entry.yearTo != null && year > entry.yearTo) continue;
    }
    const matchLength = entryModel.length;
    if (!best || matchLength > best.matchLength) best = { entry, matchLength };
  }
  return best;
}
