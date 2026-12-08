/**
 * Canonical Elite Go safety-report categories.
 * Shared contract for passenger app, driver app, API validation, and admin desks.
 * Clients must not invent category IDs outside this list.
 */

export const SA_EMERGENCY_NUMBERS = ['10111', '112'] as const;

export const SAFETY_EMERGENCY_DISCLAIMER =
  'This in-app report is not a substitute for emergency services. Elite Go does not dispatch police or ambulance. If you are in immediate danger, call 10111 or 112 first.';

export const SAFETY_REPORT_PRIVACY_HINT =
  'Do not include passwords, payment credentials, or unrelated personal information.';

export type SafetyReportCategoryId =
  | 'PERSONAL_SAFETY'
  | 'HARASSMENT'
  | 'PHYSICAL_INCIDENT'
  | 'DANGEROUS_DRIVING'
  | 'VEHICLE_DRIVER_CONCERN'
  | 'ROUTE_TRIP_SAFETY'
  | 'THEFT_PROPERTY'
  | 'EMERGENCY'
  | 'OTHER_SAFETY';

export interface SafetyReportCategoryDef {
  id: SafetyReportCategoryId;
  label: string;
  description: string;
  /** Visual / ops urgency hint — does not claim emergency dispatch. */
  urgency: 'NORMAL' | 'HIGH' | 'EMERGENCY';
  isEmergency: boolean;
}

export const SAFETY_REPORT_CATEGORIES: readonly SafetyReportCategoryDef[] = [
  {
    id: 'PERSONAL_SAFETY',
    label: 'Personal safety',
    description: 'Feeling threatened or unsafe; intimidation or threatening behaviour.',
    urgency: 'HIGH',
    isEmergency: false,
  },
  {
    id: 'HARASSMENT',
    label: 'Harassment or inappropriate behaviour',
    description: 'Verbal harassment, unwanted advances, or discriminatory conduct.',
    urgency: 'HIGH',
    isEmergency: false,
  },
  {
    id: 'PHYSICAL_INCIDENT',
    label: 'Physical incident',
    description: 'Physical confrontation, assault, attempted assault, or injury.',
    urgency: 'HIGH',
    isEmergency: false,
  },
  {
    id: 'DANGEROUS_DRIVING',
    label: 'Dangerous driving',
    description: 'Reckless driving, unsafe speeding, or dangerous manoeuvres.',
    urgency: 'HIGH',
    isEmergency: false,
  },
  {
    id: 'VEHICLE_DRIVER_CONCERN',
    label: 'Vehicle or driver concern',
    description: 'Unsafe vehicle condition or details that do not match the booking.',
    urgency: 'NORMAL',
    isEmergency: false,
  },
  {
    id: 'ROUTE_TRIP_SAFETY',
    label: 'Route or trip safety',
    description: 'Unexpected route, unsafe stop, or being taken somewhere unexpected.',
    urgency: 'HIGH',
    isEmergency: false,
  },
  {
    id: 'THEFT_PROPERTY',
    label: 'Theft or property incident',
    description: 'Theft, missing belongings tied to a safety incident, or property damage.',
    urgency: 'NORMAL',
    isEmergency: false,
  },
  {
    id: 'EMERGENCY',
    label: 'Emergency',
    description: 'Immediate danger or urgent incident. Call 10111 or 112 first.',
    urgency: 'EMERGENCY',
    isEmergency: true,
  },
  {
    id: 'OTHER_SAFETY',
    label: 'Other safety concern',
    description: 'A safety-related issue that does not fit the categories above.',
    urgency: 'NORMAL',
    isEmergency: false,
  },
] as const;

const BY_ID = new Map(SAFETY_REPORT_CATEGORIES.map((c) => [c.id, c]));

/** Legacy single SAFETY chip maps onto OTHER_SAFETY. GENERAL stays general support. */
export const LEGACY_SAFETY_CATEGORY_ALIASES: Record<string, SafetyReportCategoryId> = {
  SAFETY: 'OTHER_SAFETY',
};

export function isSafetyReportCategoryId(raw: string | null | undefined): boolean {
  const id = String(raw || '')
    .trim()
    .toUpperCase();
  return BY_ID.has(id as SafetyReportCategoryId);
}

export function resolveSafetyReportCategory(
  raw: string | null | undefined
): SafetyReportCategoryDef | null {
  const id = String(raw || '')
    .trim()
    .toUpperCase();
  if (!id) return null;
  if (BY_ID.has(id as SafetyReportCategoryId)) {
    return BY_ID.get(id as SafetyReportCategoryId)!;
  }
  const alias = LEGACY_SAFETY_CATEGORY_ALIASES[id];
  if (alias) return BY_ID.get(alias)!;
  return null;
}

export function requireSafetyReportCategory(raw: string | null | undefined): SafetyReportCategoryDef {
  const resolved = resolveSafetyReportCategory(raw);
  if (!resolved) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Unknown or missing safety report category.'), {
      status: 400,
      code: 'UNKNOWN_SAFETY_CATEGORY',
    });
  }
  return resolved;
}

export function safetyReportCategoryLabel(raw: string | null | undefined): string {
  const resolved = resolveSafetyReportCategory(raw);
  if (resolved) return resolved.label;
  const id = String(raw || '').trim();
  return id ? id.replace(/_/g, ' ') : 'Safety';
}

export function sanitizeSafetyDescription(raw: string, maxLen = 4000): string {
  return String(raw || '')
    .replace(/\0/g, '')
    .trim()
    .slice(0, maxLen);
}

export function validateSafetyDescriptionLength(description: string, minLen = 10, maxLen = 4000): string {
  const original = String(description || '');
  if (original.trim().length > maxLen) {
    throw Object.assign(
      new Error(`INVALID_ARGUMENT: Description must be at most ${maxLen} characters.`),
      { status: 400, code: 'DESCRIPTION_TOO_LONG' }
    );
  }
  const text = sanitizeSafetyDescription(original, maxLen);
  if (text.length < minLen) {
    throw Object.assign(
      new Error(`INVALID_ARGUMENT: Description must be at least ${minLen} characters.`),
      { status: 400, code: 'DESCRIPTION_TOO_SHORT' }
    );
  }
  return text;
}

/** Non-safety support categories that remain valid on support_cases. */
export const GENERAL_SUPPORT_CATEGORIES = [
  'GENERAL',
  'TRIP',
  'PAYMENT',
  'PAYMENTS',
  'ACCOUNT',
  'LOST_ITEM',
  'TRIPS',
  'VEHICLE',
  'TECHNICAL',
  'SUGGESTIONS',
  'OTHER',
  'CONDUCT',
] as const;

export function isGeneralSupportCategory(raw: string | null | undefined): boolean {
  const id = String(raw || '')
    .trim()
    .toUpperCase();
  return (GENERAL_SUPPORT_CATEGORIES as readonly string[]).includes(id);
}

/**
 * Accepts either a canonical safety category or a legacy/general support category.
 * Returns normalised uppercase id; throws on unknown when `strictSafety` is true
 * (safety-report endpoints) or when the value is neither safety nor general.
 */
export function normalizeSupportOrSafetyCategory(
  raw: string | null | undefined,
  opts?: { requireSafety?: boolean; defaultCategory?: string; fallbackOther?: boolean }
): { category: string; safety: SafetyReportCategoryDef | null; isSafetyReport: boolean } {
  const trimmed = String(raw || '')
    .trim()
    .toUpperCase();
  if (!trimmed) {
    if (opts?.requireSafety) {
      throw Object.assign(new Error('INVALID_ARGUMENT: Safety category is required.'), {
        status: 400,
        code: 'MISSING_SAFETY_CATEGORY',
      });
    }
    const fallback = String(opts?.defaultCategory || 'GENERAL').toUpperCase();
    return { category: fallback, safety: null, isSafetyReport: false };
  }

  const safety = resolveSafetyReportCategory(trimmed);
  if (safety) {
    // Bare "SAFETY" alias only counts as a safety report when safety is required
    // or the resolved id is a real safety category (alias SAFETY → OTHER_SAFETY).
    return { category: safety.id, safety, isSafetyReport: true };
  }

  if (opts?.requireSafety) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Unknown or missing safety report category.'), {
      status: 400,
      code: 'UNKNOWN_SAFETY_CATEGORY',
    });
  }

  if (isGeneralSupportCategory(trimmed)) {
    return { category: trimmed, safety: null, isSafetyReport: false };
  }

  if (opts?.fallbackOther) {
    return { category: 'OTHER', safety: null, isSafetyReport: false };
  }

  throw Object.assign(new Error('INVALID_ARGUMENT: Unknown support or safety category.'), {
    status: 400,
    code: 'UNKNOWN_CATEGORY',
  });
}

export function listSafetyReportCategoriesPayload() {
  return {
    categories: SAFETY_REPORT_CATEGORIES.map((c) => ({
      id: c.id,
      label: c.label,
      description: c.description,
      urgency: c.urgency,
      isEmergency: c.isEmergency,
    })),
    emergencyNumbers: [...SA_EMERGENCY_NUMBERS],
    emergencyDisclaimer: SAFETY_EMERGENCY_DISCLAIMER,
    privacyHint: SAFETY_REPORT_PRIVACY_HINT,
    emergencyDispatch: 'UNAVAILABLE' as const,
  };
}
