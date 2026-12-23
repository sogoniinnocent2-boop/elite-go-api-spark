/**
 * Vehicle document extraction (OCR) — provider-independent architecture.
 *
 * HONEST STATUS: no OCR / document-AI engine is integrated or credentialled. The default provider reports
 * UNAVAILABLE and the result is a manual review. This module never produces text it was not given by a provider,
 * and nothing here can approve a vehicle: `autoApprove` is the literal `false` and the best outcome is REVIEW_REQUIRED.
 *
 * What is real and testable today: image-quality gating, plate / VIN / year parsing, comparison of extracted fields
 * to the declared vehicle (and the make/model catalogue), confidence thresholds, and fraud flags. What is NOT: reading
 * characters from a photo. That needs a provider adapter (see docs/ELITE_SCAN_OCR_SPEC.md).
 */

import { lookupVehicleCatalogue, normaliseCatalogueKey } from './vehicleCatalogue';

export type ExtractionDocumentKind = 'VEHICLE_REGISTRATION' | 'LICENCE_DISC' | 'VEHICLE_EXTERIOR_PLATE';

export interface ImageMeta {
  mimeType: string;
  bytes: number;
  width: number;
  height: number;
  /** 0..1 sharpness and brightness as measured by the capture client or provider; null when unmeasured. */
  sharpness?: number | null;
  brightness?: number | null;
}

export interface ExtractedField<T = string> {
  value: T | null;
  /** 0..1 as reported by the provider. */
  confidence: number;
}

export interface ProviderExtraction {
  registrationNumber?: ExtractedField;
  vin?: ExtractedField;
  make?: ExtractedField;
  model?: ExtractedField;
  year?: ExtractedField<number>;
  /** 0..1 provider estimate that the image was altered. Absent when the provider has no such check. */
  tamperScore?: number | null;
}

export type ProviderResult =
  | { status: 'OK'; extraction: ProviderExtraction }
  | { status: 'UNAVAILABLE'; reason: string }
  | { status: 'ERROR'; reason: string };

export interface ExtractionProvider {
  id: string;
  /** True only for a real, credentialled, explicitly enabled provider. */
  live: boolean;
  extract(input: { imageRef: string; kind: ExtractionDocumentKind }): Promise<ProviderResult>;
}

export class UnavailableExtractionProvider implements ExtractionProvider {
  id = 'NONE';
  live = false;
  async extract(): Promise<ProviderResult> {
    return { status: 'UNAVAILABLE', reason: 'No OCR / document extraction provider is configured.' };
  }
}

let registered: ExtractionProvider | null = null;

/** Adapters register themselves here. Nothing in this repository registers one. */
export function registerExtractionProvider(provider: ExtractionProvider | null): void {
  registered = provider;
}

/** A provider is used only when registered AND DOC_EXTRACTION_LIVE=1: credentials or code alone never enable it. */
export function resolveExtractionProvider(env: NodeJS.ProcessEnv = process.env): ExtractionProvider {
  if (registered && registered.live && env.DOC_EXTRACTION_LIVE === '1') return registered;
  // A non-live (sandbox/test) provider is honoured only on the local emulator pilot or under test.
  if (registered && !registered.live && (env.ELITE_ENV === 'EMULATOR_PILOT' || env.NODE_ENV === 'test')) return registered;
  return new UnavailableExtractionProvider();
}

export function extractionStatus(env: NodeJS.ProcessEnv = process.env) {
  const p = resolveExtractionProvider(env);
  return p.id === 'NONE'
    ? { provider: 'NONE', status: 'BLOCKED', note: 'No OCR provider is configured. Vehicle documents are reviewed by a person.' }
    : { provider: p.id, status: p.live ? 'LIVE' : 'SANDBOX', note: 'Extraction output is advisory and never approves a vehicle.' };
}

export const EXTRACTION_CONFIG = {
  allowedMime: ['image/jpeg', 'image/png'],
  minBytes: 40_000,
  maxBytes: 10_000_000,
  minWidth: 1000,
  minHeight: 700,
  minSharpness: 0.35,
  minBrightness: 0.2,
  maxBrightness: 0.9,
  minConfidence: { registrationNumber: 0.9, vin: 0.9, make: 0.8, model: 0.8, year: 0.85 },
  tamperReviewScore: 0.5,
} as const;

// ── Image quality ────────────────────────────────────────────────────────────

export type QualityIssue =
  | 'UNSUPPORTED_FORMAT'
  | 'FILE_TOO_SMALL'
  | 'FILE_TOO_LARGE'
  | 'RESOLUTION_TOO_LOW'
  | 'BLURRY'
  | 'TOO_DARK'
  | 'TOO_BRIGHT';

export function assessImageQuality(meta: ImageMeta, cfg = EXTRACTION_CONFIG): { ok: boolean; issues: QualityIssue[] } {
  const issues: QualityIssue[] = [];
  if (!(cfg.allowedMime as readonly string[]).includes(String(meta.mimeType).toLowerCase())) issues.push('UNSUPPORTED_FORMAT');
  if (meta.bytes < cfg.minBytes) issues.push('FILE_TOO_SMALL');
  if (meta.bytes > cfg.maxBytes) issues.push('FILE_TOO_LARGE');
  if (meta.width < cfg.minWidth || meta.height < cfg.minHeight) issues.push('RESOLUTION_TOO_LOW');
  if (typeof meta.sharpness === 'number' && meta.sharpness < cfg.minSharpness) issues.push('BLURRY');
  if (typeof meta.brightness === 'number') {
    if (meta.brightness < cfg.minBrightness) issues.push('TOO_DARK');
    if (meta.brightness > cfg.maxBrightness) issues.push('TOO_BRIGHT');
  }
  return { ok: issues.length === 0, issues };
}

// ── Parsers ──────────────────────────────────────────────────────────────────

export function normaliseRegistration(raw: unknown): string {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const PLATE_PATTERNS: RegExp[] = [
  /^[A-Z]{2,3}\d{3}[A-Z]{2}$/, // ABC 123 GP
  /^[A-Z]{2}\d{2}[A-Z]{2}[A-Z]{2}$/, // BX 12 AB GP
  /^[A-Z]{1,3}\d{3,6}$/, // CA 123-456, ND 123456, L 1234
];

/** Format plausibility only. A well-formed plate is not proof that the plate exists or belongs to this vehicle. */
export function isPlausibleRegistration(raw: unknown): boolean {
  const n = normaliseRegistration(raw);
  return PLATE_PATTERNS.some((p) => p.test(n));
}

export function isPlausibleVin(raw: unknown): boolean {
  const v = String(raw ?? '').toUpperCase().replace(/\s+/g, '');
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(v);
}

export function isPlausibleYear(year: unknown, now = new Date()): boolean {
  const y = Number(year);
  return Number.isInteger(y) && y >= 1980 && y <= now.getFullYear() + 1;
}

// ── Evaluation ───────────────────────────────────────────────────────────────

export interface DeclaredVehicle {
  registrationNumber?: string | null;
  vin?: string | null;
  make?: string | null;
  model?: string | null;
  year?: number | string | null;
}

export type FieldStatus = 'MATCH' | 'MISMATCH' | 'LOW_CONFIDENCE' | 'MISSING' | 'INVALID_FORMAT';

export type FraudFlagCode =
  | 'REGISTRATION_MISMATCH'
  | 'MAKE_MODEL_MISMATCH'
  | 'YEAR_MISMATCH'
  | 'INVALID_PLATE_FORMAT'
  | 'INVALID_VIN_FORMAT'
  | 'PLATE_ON_OTHER_ACCOUNT'
  | 'IMAGE_REUSED'
  | 'TAMPER_SUSPECTED';

export interface EvaluationContext {
  /** Other accounts already holding this registration (from the duplicate-vehicle scan). */
  otherAccountsWithRegistration?: number;
  /** True when this exact image hash was seen on another account. */
  imageSeenOnOtherAccount?: boolean;
}

export interface ExtractionAssessment {
  outcome: 'PROVIDER_UNAVAILABLE' | 'RETAKE_REQUIRED' | 'REVIEW_REQUIRED';
  /** Always false. Extraction can never approve a vehicle. */
  autoApprove: false;
  provider: string;
  qualityIssues: QualityIssue[];
  fields: Record<string, { status: FieldStatus; declared: string | null; extracted: string | null; confidence: number | null }>;
  flags: Array<{ code: FraudFlagCode; severity: 'MEDIUM' | 'HIGH' }>;
  reasons: string[];
}

function field(
  status: FieldStatus,
  declared: unknown,
  extracted: unknown,
  confidence: number | null
): ExtractionAssessment['fields'][string] {
  return {
    status,
    declared: declared == null || declared === '' ? null : String(declared),
    extracted: extracted == null || extracted === '' ? null : String(extracted),
    confidence,
  };
}

export function evaluateExtraction(params: {
  provider: ExtractionProvider;
  result: ProviderResult;
  quality: { ok: boolean; issues: QualityIssue[] };
  declared: DeclaredVehicle;
  context?: EvaluationContext;
  cfg?: typeof EXTRACTION_CONFIG;
}): ExtractionAssessment {
  const cfg = params.cfg ?? EXTRACTION_CONFIG;
  const base = { autoApprove: false as const, provider: params.provider.id };
  const flags: ExtractionAssessment['flags'] = [];
  const reasons: string[] = [];

  if (params.context?.otherAccountsWithRegistration && params.context.otherAccountsWithRegistration > 0) {
    flags.push({ code: 'PLATE_ON_OTHER_ACCOUNT', severity: 'HIGH' });
  }
  if (params.context?.imageSeenOnOtherAccount) flags.push({ code: 'IMAGE_REUSED', severity: 'HIGH' });

  if (!params.quality.ok) {
    return {
      ...base,
      outcome: 'RETAKE_REQUIRED',
      qualityIssues: params.quality.issues,
      fields: {},
      flags,
      reasons: ['The photo is not good enough to read. Ask the driver to retake it.'],
    };
  }
  if (params.result.status !== 'OK') {
    return {
      ...base,
      outcome: 'PROVIDER_UNAVAILABLE',
      qualityIssues: [],
      fields: {},
      flags,
      reasons: [`${params.result.reason} A person must read this document; nothing was inferred.`],
    };
  }

  const ex = params.result.extraction;
  const d = params.declared;
  const fields: ExtractionAssessment['fields'] = {};
  const check = (
    key: keyof typeof cfg.minConfidence,
    f: ExtractedField<any> | undefined,
    declared: unknown,
    equal: (a: unknown, b: unknown) => boolean,
    valid: (v: unknown) => boolean
  ) => {
    if (!f || f.value == null || f.value === '') {
      fields[key] = field('MISSING', declared, null, f?.confidence ?? null);
      return;
    }
    if (!valid(f.value)) {
      fields[key] = field('INVALID_FORMAT', declared, f.value, f.confidence);
      return;
    }
    if (f.confidence < cfg.minConfidence[key]) {
      fields[key] = field('LOW_CONFIDENCE', declared, f.value, f.confidence);
      return;
    }
    fields[key] = field(equal(f.value, declared) ? 'MATCH' : 'MISMATCH', declared, f.value, f.confidence);
  };

  check('registrationNumber', ex.registrationNumber, d.registrationNumber,
    (a, b) => normaliseRegistration(a) === normaliseRegistration(b), isPlausibleRegistration);
  check('vin', ex.vin, d.vin, (a, b) => String(a).toUpperCase().replace(/\s+/g, '') === String(b ?? '').toUpperCase().replace(/\s+/g, ''), isPlausibleVin);
  check('make', ex.make, d.make, (a, b) => normaliseCatalogueKey(a) === normaliseCatalogueKey(b), (v) => String(v).trim().length > 1);
  check('model', ex.model, d.model, (a, b) => normaliseCatalogueKey(a) === normaliseCatalogueKey(b), (v) => String(v).trim().length > 0);
  check('year', ex.year, d.year, (a, b) => Number(a) === Number(b), isPlausibleYear);

  if (fields.registrationNumber?.status === 'MISMATCH') flags.push({ code: 'REGISTRATION_MISMATCH', severity: 'HIGH' });
  if (fields.registrationNumber?.status === 'INVALID_FORMAT') flags.push({ code: 'INVALID_PLATE_FORMAT', severity: 'MEDIUM' });
  if (fields.vin?.status === 'INVALID_FORMAT') flags.push({ code: 'INVALID_VIN_FORMAT', severity: 'MEDIUM' });
  if (fields.make?.status === 'MISMATCH' || fields.model?.status === 'MISMATCH') {
    flags.push({ code: 'MAKE_MODEL_MISMATCH', severity: 'HIGH' });
  } else if (fields.make?.status === 'MATCH' && fields.model?.status === 'MATCH' && !lookupVehicleCatalogue(ex.make?.value, ex.model?.value)) {
    reasons.push('Make and model match what was declared but are not in the vehicle catalogue; manual verification applies.');
  }
  if (fields.year?.status === 'MISMATCH') flags.push({ code: 'YEAR_MISMATCH', severity: 'MEDIUM' });
  if (typeof ex.tamperScore === 'number' && ex.tamperScore >= cfg.tamperReviewScore) {
    flags.push({ code: 'TAMPER_SUSPECTED', severity: 'HIGH' });
  }

  const weak = Object.entries(fields).filter(([, f]) => f.status !== 'MATCH').map(([k]) => k);
  if (weak.length) reasons.push(`Fields needing a person's check: ${weak.join(', ')}.`);
  if (!flags.length && !weak.length) {
    reasons.push('Extracted fields agree with the declared vehicle. This is advisory; a reviewer still decides.');
  }
  return { ...base, outcome: 'REVIEW_REQUIRED', qualityIssues: [], fields, flags, reasons };
}

/** Convenience pipeline: quality gate, provider call, evaluation. A provider error becomes a manual review, never a pass. */
export async function assessVehicleDocument(params: {
  imageRef: string;
  kind: ExtractionDocumentKind;
  meta: ImageMeta;
  declared: DeclaredVehicle;
  context?: EvaluationContext;
  provider?: ExtractionProvider;
}): Promise<ExtractionAssessment> {
  const provider = params.provider ?? resolveExtractionProvider();
  const quality = assessImageQuality(params.meta);
  let result: ProviderResult;
  if (!quality.ok) {
    result = { status: 'UNAVAILABLE', reason: 'Skipped: image quality gate failed.' };
  } else {
    try {
      result = await provider.extract({ imageRef: params.imageRef, kind: params.kind });
    } catch (e) {
      result = { status: 'ERROR', reason: `Provider call failed (${e instanceof Error ? e.name : 'error'}).` };
    }
  }
  return evaluateExtraction({ provider, result, quality, declared: params.declared, context: params.context });
}
