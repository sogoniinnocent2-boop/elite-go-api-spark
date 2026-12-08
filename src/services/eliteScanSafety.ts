import type { EliteScanDecision } from './eliteScanService';

/** Canonical vehicle safety inspection outcome (maps from legacy review decisions). */
export type InspectionOutcome = 'PASS' | 'CONDITIONAL' | 'FAIL';

export const CRITICAL_FAILURE_CODES = [
  'STRUCTURAL_DAMAGE',
  'BRAKE_FAILURE',
  'UNSAFE_TYRES',
  'STEERING_SUSPENSION',
  'FUEL_LEAK',
  'UNSAFE_DOORS_SEATBELTS',
  'ELECTRICAL_HAZARD',
  'EXPIRED_COMPLIANCE_DOCS',
] as const;

export type CriticalFailureCode = (typeof CRITICAL_FAILURE_CODES)[number];

export type SafetyCheckItemStatus = 'ok' | 'fail' | 'na';

export interface SafetyChecklistItem {
  id: string;
  label: string;
  status: SafetyCheckItemStatus;
  notes?: string;
}

export interface SafetyChecklistCategory {
  category: 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H';
  title: string;
  items: SafetyChecklistItem[];
}

export function reviewStatusToInspectionOutcome(decision: EliteScanDecision): InspectionOutcome {
  if (decision === 'APPROVED') return 'PASS';
  if (decision === 'CORRECTIONS_REQUESTED') return 'CONDITIONAL';
  return 'FAIL';
}

export function inspectionOutcomeToReviewStatus(outcome: InspectionOutcome): EliteScanDecision | null {
  if (outcome === 'PASS') return 'APPROVED';
  if (outcome === 'CONDITIONAL') return 'CORRECTIONS_REQUESTED';
  if (outcome === 'FAIL') return 'REJECTED';
  return null;
}

const CRITICAL_SET = new Set<string>(CRITICAL_FAILURE_CODES);

export function normalizeCriticalFailures(raw: unknown): CriticalFailureCode[] {
  if (!Array.isArray(raw)) return [];
  const out: CriticalFailureCode[] = [];
  for (const entry of raw) {
    const code = String(entry || '').trim().toUpperCase();
    if (CRITICAL_SET.has(code)) {
      out.push(code as CriticalFailureCode);
    }
  }
  return [...new Set(out)];
}

export function hasCriticalFailures(codes: CriticalFailureCode[]): boolean {
  return codes.length > 0;
}

export function resolveInspectionOutcome(params: {
  decision: EliteScanDecision;
  criticalFailures: CriticalFailureCode[];
  approvedWithAuthorisedReinspection: boolean;
}): InspectionOutcome {
  if (params.criticalFailures.length > 0) {
    if (params.decision === 'APPROVED' && params.approvedWithAuthorisedReinspection) {
      return 'PASS';
    }
    return 'FAIL';
  }
  return reviewStatusToInspectionOutcome(params.decision);
}

export function assertCanApproveWithCriticalFailures(params: {
  decision: EliteScanDecision;
  criticalFailures: CriticalFailureCode[];
  authorisedReinspectionId?: string | null;
  reinspectionAuditReason?: string | null;
}): void {
  if (params.decision !== 'APPROVED' || params.criticalFailures.length === 0) return;
  const reinspectionId = String(params.authorisedReinspectionId || '').trim();
  const auditReason = String(params.reinspectionAuditReason || '').trim();
  if (!reinspectionId || !auditReason) {
    throw Object.assign(
      new Error(
        'Critical safety failures are recorded. Approval requires authorisedReinspectionId and reinspectionAuditReason documenting the follow-up reinspection.'
      ),
      { status: 400, code: 'ELITE_SCAN_CRITICAL_REINSPECTION_REQUIRED' }
    );
  }
}

/** Default mandatory checklist template — persisted on elite_scans.safetyChecklist at review time. */
export function defaultSafetyChecklist(): SafetyChecklistCategory[] {
  return [
    {
      category: 'A',
      title: 'Exterior & body',
      items: [
        { id: 'A1', label: 'No visible structural damage affecting safety', status: 'na', notes: '' },
        { id: 'A2', label: 'Panels and bumpers secure — no sharp protrusions', status: 'na', notes: '' },
        { id: 'A3', label: 'Windscreen and windows free of critical obstruction', status: 'na', notes: '' },
      ],
    },
    {
      category: 'B',
      title: 'Tyres & wheels',
      items: [
        { id: 'B1', label: 'Tread depth legally adequate on all road wheels', status: 'na', notes: '' },
        { id: 'B2', label: 'No cord exposure, bulges or illegal repairs', status: 'na', notes: '' },
        { id: 'B3', label: 'Wheel nuts / rims appear secure', status: 'na', notes: '' },
      ],
    },
    {
      category: 'C',
      title: 'Brakes (visual / reported)',
      items: [
        { id: 'C1', label: 'No visible brake fluid leaks at wheels', status: 'na', notes: '' },
        { id: 'C2', label: 'Brake hoses and lines appear intact', status: 'na', notes: '' },
        { id: 'C3', label: 'No evidence contradicting working service brakes', status: 'na', notes: '' },
      ],
    },
    {
      category: 'D',
      title: 'Engine bay & fluids',
      items: [
        { id: 'D1', label: 'No active fuel leak visible', status: 'na', notes: '' },
        { id: 'D2', label: 'Battery secured and terminals reasonable', status: 'na', notes: '' },
        { id: 'D3', label: 'No severe fluid loss under vehicle', status: 'na', notes: '' },
      ],
    },
    {
      category: 'E',
      title: 'Suspension & steering',
      items: [
        { id: 'E1', label: 'No visibly broken suspension components', status: 'na', notes: '' },
        { id: 'E2', label: 'Steering linkage appears intact', status: 'na', notes: '' },
        { id: 'E3', label: 'Vehicle sits level — no collapse', status: 'na', notes: '' },
      ],
    },
    {
      category: 'F',
      title: 'Lights & signals',
      items: [
        { id: 'F1', label: 'Headlights and tail lights present and aligned', status: 'na', notes: '' },
        { id: 'F2', label: 'Indicators and brake lights evidenced', status: 'na', notes: '' },
        { id: 'F3', label: 'Number plate lamp visible', status: 'na', notes: '' },
      ],
    },
    {
      category: 'G',
      title: 'Passenger safety',
      items: [
        { id: 'G1', label: 'Seatbelts present for passenger seats', status: 'na', notes: '' },
        { id: 'G2', label: 'Door latches appear functional', status: 'na', notes: '' },
        { id: 'G3', label: 'Child-lock / egress not obviously blocked', status: 'na', notes: '' },
      ],
    },
    {
      category: 'H',
      title: 'Cabin & compliance',
      items: [
        { id: 'H1', label: 'Driver controls unobstructed', status: 'na', notes: '' },
        { id: 'H2', label: 'No active mechanical warning evident in cabin photos', status: 'na', notes: '' },
        { id: 'H3', label: 'Licence disc / compliance docs not clearly expired', status: 'na', notes: '' },
      ],
    },
  ];
}

const ITEM_STATUS = new Set<SafetyCheckItemStatus>(['ok', 'fail', 'na']);

export function normalizeSafetyChecklist(raw: unknown): SafetyChecklistCategory[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return defaultSafetyChecklist();
  }
  const defaults = defaultSafetyChecklist();
  const byCat = new Map(defaults.map((c) => [c.category, c]));
  for (const cat of raw) {
    if (!cat || typeof cat !== 'object') continue;
    const category = String((cat as any).category || '').charAt(0) as SafetyChecklistCategory['category'];
    const base = byCat.get(category);
    if (!base) continue;
    base.title = String((cat as any).title || base.title);
    const items = Array.isArray((cat as any).items) ? (cat as any).items : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const id = String((item as any).id || '').trim();
      const target = base.items.find((i) => i.id === id);
      if (!target) continue;
      const status = String((item as any).status || 'na').toLowerCase() as SafetyCheckItemStatus;
      target.status = ITEM_STATUS.has(status) ? status : 'na';
      target.notes = String((item as any).notes || '').slice(0, 500);
    }
  }
  return [...byCat.values()];
}
