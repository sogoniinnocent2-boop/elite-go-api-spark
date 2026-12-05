import {
  SAFETY_REPORT_CATEGORIES,
  isSafetyReportCategoryId,
  resolveSafetyReportCategory,
  requireSafetyReportCategory,
  safetyReportCategoryLabel,
  normalizeSupportOrSafetyCategory,
  listSafetyReportCategoriesPayload,
  SA_EMERGENCY_NUMBERS,
  SAFETY_EMERGENCY_DISCLAIMER,
  validateSafetyDescriptionLength,
} from '../src/safety/safetyReportCategories';

describe('safetyReportCategories', () => {
  it('defines exactly nine canonical category IDs', () => {
    expect(SAFETY_REPORT_CATEGORIES).toHaveLength(9);
    const ids = SAFETY_REPORT_CATEGORIES.map((c) => c.id);
    expect(ids).toEqual([
      'PERSONAL_SAFETY',
      'HARASSMENT',
      'PHYSICAL_INCIDENT',
      'DANGEROUS_DRIVING',
      'VEHICLE_DRIVER_CONCERN',
      'ROUTE_TRIP_SAFETY',
      'THEFT_PROPERTY',
      'EMERGENCY',
      'OTHER_SAFETY',
    ]);
  });

  it('accepts all nine category IDs', () => {
    for (const cat of SAFETY_REPORT_CATEGORIES) {
      expect(isSafetyReportCategoryId(cat.id)).toBe(true);
      expect(requireSafetyReportCategory(cat.id).id).toBe(cat.id);
      expect(safetyReportCategoryLabel(cat.id)).toBe(cat.label);
    }
  });

  it('rejects unknown and missing category IDs', () => {
    expect(isSafetyReportCategoryId('NOT_A_REAL_CATEGORY')).toBe(false);
    expect(resolveSafetyReportCategory('NOT_A_REAL_CATEGORY')).toBeNull();
    expect(resolveSafetyReportCategory('')).toBeNull();
    expect(resolveSafetyReportCategory(undefined)).toBeNull();
    expect(() => requireSafetyReportCategory('FAKE')).toThrow(/Unknown or missing safety report category/);
    expect(() => requireSafetyReportCategory('')).toThrow(/Unknown or missing safety report category/);
    expect(() =>
      normalizeSupportOrSafetyCategory('FAKE', { requireSafety: true })
    ).toThrow(/Unknown or missing safety report category/);
    expect(() =>
      normalizeSupportOrSafetyCategory('', { requireSafety: true })
    ).toThrow(/Safety category is required/);
  });

  it('maps legacy SAFETY to OTHER_SAFETY without inventing IDs', () => {
    const resolved = resolveSafetyReportCategory('SAFETY');
    expect(resolved?.id).toBe('OTHER_SAFETY');
    expect(normalizeSupportOrSafetyCategory('SAFETY').isSafetyReport).toBe(true);
  });

  it('keeps GENERAL / LOST_ITEM as non-safety support categories', () => {
    expect(normalizeSupportOrSafetyCategory('GENERAL').isSafetyReport).toBe(false);
    expect(normalizeSupportOrSafetyCategory('LOST_ITEM').category).toBe('LOST_ITEM');
    expect(normalizeSupportOrSafetyCategory('LOST_ITEM').isSafetyReport).toBe(false);
  });

  it('resolves display labels correctly', () => {
    expect(safetyReportCategoryLabel('EMERGENCY')).toBe('Emergency');
    expect(safetyReportCategoryLabel('DANGEROUS_DRIVING')).toBe('Dangerous driving');
    expect(safetyReportCategoryLabel('PERSONAL_SAFETY')).toBe('Personal safety');
  });

  it('marks Emergency distinctly and keeps honest dispatch copy', () => {
    const emergency = requireSafetyReportCategory('EMERGENCY');
    expect(emergency.isEmergency).toBe(true);
    expect(emergency.urgency).toBe('EMERGENCY');
    const payload = listSafetyReportCategoriesPayload();
    expect(payload.emergencyDispatch).toBe('UNAVAILABLE');
    expect(payload.emergencyNumbers).toEqual([...SA_EMERGENCY_NUMBERS]);
    expect(payload.emergencyDisclaimer).toBe(SAFETY_EMERGENCY_DISCLAIMER);
    expect(payload.emergencyDisclaimer).toMatch(/10111/);
    expect(payload.emergencyDisclaimer).toMatch(/112/);
    expect(payload.emergencyDisclaimer).not.toMatch(/dispatched help/i);
    expect(SAFETY_EMERGENCY_DISCLAIMER).toMatch(/does not dispatch/i);
  });

  it('validates description length', () => {
    expect(() => validateSafetyDescriptionLength('short')).toThrow(/at least 10/);
    expect(validateSafetyDescriptionLength('This is a valid safety description.')).toContain('valid safety');
  });
});
