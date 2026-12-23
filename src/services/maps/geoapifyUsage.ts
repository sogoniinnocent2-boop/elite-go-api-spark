/**
 * In-process Geoapify credit accounting.
 * This is a safety brake, not a billing system. It resets on process restart
 * and on the UTC day boundary. Provider 429 responses still fail closed.
 */

export type GeoapifyUsageSnapshot = {
  dayUtc: string;
  creditsUsed: number;
  dailyLimit: number;
  alertThreshold: number;
  warning: boolean;
  exhausted: boolean;
  byKind: Record<string, number>;
};

const byKind: Record<string, number> = {};
let dayUtc = utcDay();
let creditsUsed = 0;

function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function rollDay() {
  const today = utcDay();
  if (today !== dayUtc) {
    dayUtc = today;
    creditsUsed = 0;
    for (const key of Object.keys(byKind)) delete byKind[key];
  }
}

export function geoapifyDailyLimit(): number {
  const raw = Number(process.env.GEOAPIFY_DAILY_CREDIT_LIMIT || 3000);
  return Number.isFinite(raw) && raw > 0 ? raw : 3000;
}

export function geoapifyAlertThreshold(): number {
  const raw = Number(process.env.GEOAPIFY_ALERT_THRESHOLD || 0.8);
  if (!Number.isFinite(raw) || raw <= 0 || raw >= 1) return 0.8;
  return raw;
}

export function geoapifyUsageSnapshot(): GeoapifyUsageSnapshot {
  rollDay();
  const dailyLimit = geoapifyDailyLimit();
  const alertThreshold = geoapifyAlertThreshold();
  return {
    dayUtc,
    creditsUsed: Math.round(creditsUsed * 100) / 100,
    dailyLimit,
    alertThreshold,
    warning: creditsUsed >= dailyLimit * alertThreshold,
    exhausted: creditsUsed >= dailyLimit,
    byKind: { ...byKind },
  };
}

export function reserveGeoapifyCredits(kind: string, credits: number): void {
  rollDay();
  const cost = Number(credits);
  if (!Number.isFinite(cost) || cost <= 0) return;
  const limit = geoapifyDailyLimit();
  if (creditsUsed + cost > limit) {
    const err = new Error('MAPS_QUOTA_EXHAUSTED');
    (err as Error & { code?: string }).code = 'MAPS_QUOTA_EXHAUSTED';
    throw err;
  }
  creditsUsed += cost;
  byKind[kind] = (byKind[kind] || 0) + cost;
}

export function __resetGeoapifyUsageForTests() {
  dayUtc = utcDay();
  creditsUsed = 0;
  for (const key of Object.keys(byKind)) delete byKind[key];
}
