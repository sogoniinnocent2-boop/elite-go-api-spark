export type RideCategoryId =
  | 'standard'
  | 'faster'
  | 'priority'
  | 'female_only'
  | 'xl'
  | 'comfort'
  | 'van'
  | 'premium';

export interface CategoryTariff {
  name: string;
  description: string;
  capacity: string;
  baseZar: number;
  perKmZar: number;
  minZar: number;
  priorityMatching?: boolean;
  dispatchPriority?: boolean;
  femaleOnly?: boolean;
}

export const CATEGORY_TARIFF: Record<RideCategoryId, CategoryTariff> = {
  standard: {
    name: 'Standard',
    description: 'Everyday Elite rides',
    capacity: '4 seats',
    baseZar: 30,
    perKmZar: 12,
    minZar: 50
  },
  /**
   * Honesty contract: `faster` is a priority-matching fee only.
   * Matching may soft-prefer closer online drivers when notifying (see notifyTripRequested)
   * and may surface `faster` offers earlier in a driver's list (see getMatchedOffers).
   * It does NOT guarantee a quicker pickup or ETA — never claim that in copy or UI.
   */
  faster: {
    name: 'Fast',
    description: 'Priority matching fee — does not guarantee a quicker pickup',
    capacity: '4 seats',
    baseZar: 40,
    perKmZar: 14,
    minZar: 65,
    priorityMatching: true
  },
  priority: {
    name: 'Priority',
    description: 'Higher-priority dispatch when eligible drivers are online — not a guaranteed ETA',
    capacity: '4 seats',
    baseZar: 45,
    perKmZar: 15,
    minZar: 75,
    priorityMatching: true,
    dispatchPriority: true
  },
  female_only: {
    name: 'Female Only',
    description: 'Only drivers marked eligible can be matched. Gender is not shown publicly.',
    capacity: '4 seats',
    baseZar: 42,
    perKmZar: 14.5,
    minZar: 70,
    femaleOnly: true
  },
  xl: {
    name: 'XL',
    description: 'Larger approved vehicles (up to 7)',
    capacity: '7 seats',
    baseZar: 80,
    perKmZar: 28,
    minZar: 130
  },
  comfort: {
    name: 'Comfort',
    description: 'Configured Comfort fare. No separate vehicle class is configured beyond an approved driver.',
    capacity: '4 seats',
    baseZar: 55,
    perKmZar: 20,
    minZar: 90
  },
  van: {
    name: 'Elite XL',
    description: 'Spacious 7-seater group transport',
    capacity: '7 seats',
    baseZar: 80,
    perKmZar: 28,
    minZar: 130
  },
  premium: {
    name: 'Elite Premium',
    description: 'Premium sedans and elevated service',
    capacity: '4 seats',
    baseZar: 95,
    perKmZar: 32,
    minZar: 160
  }
};
