/**
 * Classify staging/test accounts without deleting records.
 * Confirmed tests are excluded from genuine business KPIs.
 * Uncertain records stay in the totals and are flagged for manual review.
 */

export type RecordClass = 'CONFIRMED_TEST' | 'MANUAL_REVIEW' | 'BUSINESS';

export interface ClassifiedRecord {
  classification: RecordClass;
  reasons: string[];
}

const REVIEW_EMAIL_PATTERNS = [
  /(^|\.)e2e(\.|$)/i,
  /^android\.(passenger|driver)@/i,
  /^driver\.online@/i,
  /^sogoniinnocent2@gmail\.com$/i,
];

export function classifyAccount(data: Record<string, unknown> | {
  email?: unknown;
  fullName?: unknown;
  dummyAccount?: unknown;
  dummyTag?: unknown;
  role?: unknown;
}): ClassifiedRecord {
  const email = String(data.email || '').trim().toLowerCase();
  const name = String(data.fullName || '').trim();
  const reasons: string[] = [];

  if (data.dummyAccount === true) reasons.push('dummyAccount');
  if (data.dummyTag) reasons.push(`dummyTag:${String(data.dummyTag)}`);
  if (email.endsWith('@elitego.test')) reasons.push('email:@elitego.test');
  if (email.endsWith('.test')) reasons.push('email:.test');
  if (/\bdummy\b/i.test(name)) reasons.push('name:dummy');
  if (/^dummy\./i.test(email)) reasons.push('email:dummy.*');

  if (reasons.length > 0) {
    return { classification: 'CONFIRMED_TEST', reasons };
  }

  const reviewReasons: string[] = [];
  if (/^staging\b/i.test(name)) reviewReasons.push('name:staging');
  if (REVIEW_EMAIL_PATTERNS.some((re) => re.test(email))) reviewReasons.push('email:review-pattern');
  if (!email) reviewReasons.push('missing-email');
  if (reviewReasons.length > 0) {
    return { classification: 'MANUAL_REVIEW', reasons: reviewReasons };
  }

  return { classification: 'BUSINESS', reasons: [] };
}

export function isConfirmedTest(data: Record<string, unknown>): boolean {
  return classifyAccount(data).classification === 'CONFIRMED_TEST';
}
