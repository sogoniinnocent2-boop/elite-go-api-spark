/**
 * Place discovery categories for South African booking search shortcuts.
 * Does not invent opening hours or entrances — only category filters for geocode/POI search.
 */

export type PlaceCategoryId =
  | 'schools'
  | 'universities'
  | 'colleges'
  | 'shopping_malls'
  | 'shopping_centres'
  | 'supermarkets'
  | 'hospitals'
  | 'clinics'
  | 'pharmacies'
  | 'police_stations'
  | 'fire_stations'
  | 'petrol_stations'
  | 'banks_atms'
  | 'taxi_ranks'
  | 'bus_stations'
  | 'train_stations'
  | 'airports'
  | 'restaurants'
  | 'hotels'
  | 'parks'
  | 'churches'
  | 'government_offices'
  | 'landmarks';

export type PlaceCategory = {
  id: PlaceCategoryId;
  label: string;
  searchQueryHint: string;
  osmAmenity?: string;
};

export const PLACE_CATEGORIES: PlaceCategory[] = [
  { id: 'schools', label: 'Schools', searchQueryHint: 'school', osmAmenity: 'school' },
  { id: 'universities', label: 'Universities', searchQueryHint: 'university', osmAmenity: 'university' },
  { id: 'colleges', label: 'Colleges', searchQueryHint: 'college', osmAmenity: 'college' },
  { id: 'shopping_malls', label: 'Shopping malls', searchQueryHint: 'shopping mall' },
  { id: 'shopping_centres', label: 'Shopping centres', searchQueryHint: 'shopping centre' },
  { id: 'supermarkets', label: 'Supermarkets', searchQueryHint: 'supermarket', osmAmenity: 'marketplace' },
  { id: 'hospitals', label: 'Hospitals', searchQueryHint: 'hospital', osmAmenity: 'hospital' },
  { id: 'clinics', label: 'Clinics', searchQueryHint: 'clinic', osmAmenity: 'clinic' },
  { id: 'pharmacies', label: 'Pharmacies', searchQueryHint: 'pharmacy', osmAmenity: 'pharmacy' },
  { id: 'police_stations', label: 'Police stations', searchQueryHint: 'police station', osmAmenity: 'police' },
  { id: 'fire_stations', label: 'Fire stations', searchQueryHint: 'fire station', osmAmenity: 'fire_station' },
  { id: 'petrol_stations', label: 'Petrol stations', searchQueryHint: 'petrol station', osmAmenity: 'fuel' },
  { id: 'banks_atms', label: 'Banks and ATMs', searchQueryHint: 'bank', osmAmenity: 'bank' },
  { id: 'taxi_ranks', label: 'Taxi ranks', searchQueryHint: 'taxi rank' },
  { id: 'bus_stations', label: 'Bus stations', searchQueryHint: 'bus station', osmAmenity: 'bus_station' },
  { id: 'train_stations', label: 'Train stations', searchQueryHint: 'train station', osmAmenity: 'station' },
  { id: 'airports', label: 'Airports', searchQueryHint: 'airport', osmAmenity: 'airport' },
  { id: 'restaurants', label: 'Restaurants', searchQueryHint: 'restaurant', osmAmenity: 'restaurant' },
  { id: 'hotels', label: 'Hotels', searchQueryHint: 'hotel', osmAmenity: 'hotel' },
  { id: 'parks', label: 'Parks', searchQueryHint: 'park' },
  { id: 'churches', label: 'Churches', searchQueryHint: 'church', osmAmenity: 'place_of_worship' },
  { id: 'government_offices', label: 'Government offices', searchQueryHint: 'government office' },
  { id: 'landmarks', label: 'Landmarks', searchQueryHint: 'landmark' },
];

export function resolvePlaceCategory(id: string): PlaceCategory | null {
  const key = String(id || '').trim().toLowerCase();
  return PLACE_CATEGORIES.find((c) => c.id === key) || null;
}

export function buildCategorySearchQuery(categoryId: string, nearText?: string): string {
  const cat = resolvePlaceCategory(categoryId);
  if (!cat) return String(nearText || '').trim();
  const near = String(nearText || '').trim();
  return near ? `${cat.searchQueryHint} near ${near}` : `${cat.searchQueryHint} South Africa`;
}

export interface MallEntranceOption {
  id: string;
  mallName: string;
  city: string;
  gateName: string;
  zoneType: 'PICKUP_ZONE' | 'DROP_OFF_ZONE' | 'BOTH';
  driverInstruction: string;
  latitude: number;
  longitude: number;
  /** Catalogue rows are listed options only until independently verified. */
  verified: boolean;
  provenance: 'CURATED_CATALOGUE_UNVERIFIED';
}

/**
 * Curated South African multi-gate shopping mall pickup/drop-off points so riders and drivers
 * can choose a listed gate instead of drifting to the centre of a large mall footprint.
 * These coordinates are NOT independently verified. Clients must require pin confirmation.
 */
type MallEntranceRecord = Omit<MallEntranceOption, 'verified' | 'provenance'>;

const SA_MALL_ENTRANCE_RECORDS: MallEntranceRecord[] = [
  {
    id: 'rustenburg-mall-main',
    mallName: 'Rustenburg Mall',
    city: 'Rustenburg',
    gateName: 'Main Entrance (Nelson Mandela Dr)',
    zoneType: 'BOTH',
    driverInstruction: 'Enter off Nelson Mandela Dr at the dedicated e-hailing bay near Entrance 1.',
    latitude: -25.6675,
    longitude: 27.2414,
  },
  {
    id: 'rustenburg-mall-rank',
    mallName: 'Rustenburg Mall',
    city: 'Rustenburg',
    gateName: 'North / Swartruggens Side Gate',
    zoneType: 'PICKUP_ZONE',
    driverInstruction: 'Meet along the North Parking apron outside Checkers.',
    latitude: -25.6664,
    longitude: 27.2407,
  },
  {
    id: 'waterfall-mall-main',
    mallName: 'Waterfall Mall',
    city: 'Rustenburg',
    gateName: 'Entrance 1 — Augrabies Ave Drop-Off',
    zoneType: 'BOTH',
    driverInstruction: 'Use the Augrabies Ave passenger layby opposite Woolworths.',
    latitude: -25.6948,
    longitude: 27.2625,
  },
  {
    id: 'waterfall-mall-food',
    mallName: 'Waterfall Mall',
    city: 'Rustenburg',
    gateName: 'Entrance 3 — Piazza / Food Court Gate',
    zoneType: 'PICKUP_ZONE',
    driverInstruction: 'Wait at the Piazza shaded pickup lane outside the cinemas.',
    latitude: -25.6956,
    longitude: 27.2634,
  },
  {
    id: 'sandton-city-rivonia',
    mallName: 'Sandton City',
    city: 'Johannesburg',
    gateName: 'Rivonia Road Ride-Hail Drop-Off (Level 2)',
    zoneType: 'BOTH',
    driverInstruction: 'Follow E-Hailing signs off Rivonia Rd into the dedicated ride-share bay.',
    latitude: -26.1076,
    longitude: 28.0525,
  },
  {
    id: 'sandton-city-fifth',
    mallName: 'Sandton City',
    city: 'Johannesburg',
    gateName: '5th Street / Nelson Mandela Square Gate',
    zoneType: 'PICKUP_ZONE',
    driverInstruction: 'Meet outside Nelson Mandela Square valet loop on 5th Street.',
    latitude: -26.1069,
    longitude: 28.0548,
  },
  {
    id: 'mall-of-africa-lonehill',
    mallName: 'Mall of Africa',
    city: 'Midrand',
    gateName: 'Entrance 2 — Town Square (Magwa Crescent)',
    zoneType: 'BOTH',
    driverInstruction: 'Use the Town Square e-hailing bay off Magwa Crescent.',
    latitude: -26.0155,
    longitude: 28.1074,
  },
  {
    id: 'mall-of-africa-e',
    mallName: 'Mall of Africa',
    city: 'Midrand',
    gateName: 'Entrance 7 — Woolworths / Karkloof Crescent',
    zoneType: 'PICKUP_ZONE',
    driverInstruction: 'Pick up at the Karkloof Crescent drop-off loop.',
    latitude: -26.0144,
    longitude: 28.1062,
  },
  {
    id: 'rosebank-mall-bath',
    mallName: 'Rosebank Mall',
    city: 'Johannesburg',
    gateName: 'Bath Avenue Main Gate',
    zoneType: 'BOTH',
    driverInstruction: 'Stop at the Bath Ave passenger zone by Starbucks / main atrium.',
    latitude: -26.1462,
    longitude: 28.0414,
  },
  {
    id: 'menlyn-park-atterbury',
    mallName: 'Menlyn Park',
    city: 'Pretoria',
    gateName: 'Atterbury Rd Main Ride-Share Gate',
    zoneType: 'BOTH',
    driverInstruction: 'Use the Menlyn Central e-hailing pickup zone off Atterbury Rd.',
    latitude: -25.7824,
    longitude: 28.2752,
  },
  {
    id: 'canal-walk-century',
    mallName: 'Canal Walk',
    city: 'Cape Town',
    gateName: 'Entrance 1 — Century Boulevard',
    zoneType: 'BOTH',
    driverInstruction: 'Meet at the Entrance 1 e-hailing lane on Century Boulevard.',
    latitude: -33.8934,
    longitude: 18.5117,
  },
  {
    id: 'gateway-umbr',
    mallName: 'Gateway Theatre of Shopping',
    city: 'Umhlanga',
    gateName: 'Palm Boulevard Main Entrance',
    zoneType: 'BOTH',
    driverInstruction: 'Pull into the Palm Boulevard ride-hail bay beside Entrance 1.',
    latitude: -29.7259,
    longitude: 31.0663,
  },
];

function withUnverifiedProvenance(row: MallEntranceRecord): MallEntranceOption {
  return {
    ...row,
    verified: false,
    provenance: 'CURATED_CATALOGUE_UNVERIFIED',
  };
}

export const SA_MALL_ENTRANCES: MallEntranceOption[] = SA_MALL_ENTRANCE_RECORDS.map(withUnverifiedProvenance);

export function findMallEntrances(query: string): MallEntranceOption[] {
  const q = String(query || '').trim().toLowerCase();
  if (q.length < 3) return [];
  return SA_MALL_ENTRANCES.filter(
    (m) =>
      m.mallName.toLowerCase().includes(q) ||
      m.gateName.toLowerCase().includes(q)
  );
}
