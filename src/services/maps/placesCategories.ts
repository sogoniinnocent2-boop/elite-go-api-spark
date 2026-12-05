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
