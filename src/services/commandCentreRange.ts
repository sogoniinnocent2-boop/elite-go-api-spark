/** South African business windows for Founder Control Room filters. */

export type CommandCentreRange = 'TODAY' | '7_DAYS' | '30_DAYS' | '90_DAYS' | 'ALL';

const TZ = 'Africa/Johannesburg';

export function parseCommandCentreRange(raw: unknown): CommandCentreRange {
  const value = String(raw || '7_DAYS').trim().toUpperCase();
  if (value === 'TODAY' || value === '7_DAYS' || value === '30_DAYS' || value === '90_DAYS' || value === 'ALL') {
    return value;
  }
  return '7_DAYS';
}

export function johannesburgYmd(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

/** Africa/Johannesburg has no daylight saving; midnight is UTC+2. */
export function johannesburgStartOfDayMs(ms: number): number {
  return Date.parse(`${johannesburgYmd(ms)}T00:00:00+02:00`);
}

export function johannesburgDayLabel(ms: number): string {
  return new Date(ms).toLocaleDateString('en-ZA', {
    timeZone: TZ,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

export function resolveCommandCentreWindow(
  range: CommandCentreRange,
  nowMs: number
): { startMs: number; endMs: number; rangeLabel: string } {
  const todayStart = johannesburgStartOfDayMs(nowMs);
  if (range === 'TODAY') {
    return { startMs: todayStart, endMs: nowMs, rangeLabel: 'Today (SAST)' };
  }
  if (range === '7_DAYS') {
    return { startMs: todayStart - 6 * 86400000, endMs: nowMs, rangeLabel: 'Last 7 SAST days' };
  }
  if (range === '30_DAYS') {
    return { startMs: todayStart - 29 * 86400000, endMs: nowMs, rangeLabel: 'Last 30 SAST days' };
  }
  if (range === '90_DAYS') {
    return { startMs: todayStart - 89 * 86400000, endMs: nowMs, rangeLabel: 'Last 90 SAST days' };
  }
  return { startMs: 0, endMs: nowMs, rangeLabel: 'All recorded time' };
}

export function tsMillis(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === 'object' && 'seconds' in (raw as object)) {
    return Number((raw as { seconds: number }).seconds) * 1000;
  }
  if (raw && typeof raw === 'object' && typeof (raw as { toMillis?: () => number }).toMillis === 'function') {
    return (raw as { toMillis: () => number }).toMillis();
  }
  return 0;
}
