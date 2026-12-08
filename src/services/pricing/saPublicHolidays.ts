/**
 * South African public holidays (Public Holidays Act 36 of 1994).
 * A holiday falling on a Sunday is observed on the following Monday.
 * Once-off holidays declared by the President must be added via pricing config (`additionalHolidays`).
 */

const FIXED_MONTH_DAYS: Array<[number, number]> = [
  [1, 1], // New Year's Day
  [3, 21], // Human Rights Day
  [4, 27], // Freedom Day
  [5, 1], // Workers' Day
  [6, 16], // Youth Day
  [8, 9], // National Women's Day
  [9, 24], // Heritage Day
  [12, 16], // Day of Reconciliation
  [12, 25], // Christmas Day
  [12, 26], // Day of Goodwill
];

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Western (Gregorian) Easter Sunday — anonymous Gregorian algorithm. */
export function easterSunday(year: number): { month: number; day: number } {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}

function shiftDays(year: number, month: number, day: number, delta: number): string {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return isoDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

export function saPublicHolidays(year: number): Set<string> {
  const out = new Set<string>();
  for (const [month, day] of FIXED_MONTH_DAYS) {
    out.add(isoDate(year, month, day));
    if (new Date(Date.UTC(year, month - 1, day)).getUTCDay() === 0) {
      out.add(shiftDays(year, month, day, 1));
    }
  }
  const easter = easterSunday(year);
  out.add(shiftDays(year, easter.month, easter.day, -2)); // Good Friday
  out.add(shiftDays(year, easter.month, easter.day, 1)); // Family Day
  return out;
}

export function isSaPublicHoliday(localIsoDate: string, additionalHolidays: readonly string[] = []): boolean {
  if (additionalHolidays.includes(localIsoDate)) return true;
  const year = Number(localIsoDate.slice(0, 4));
  return Number.isInteger(year) && saPublicHolidays(year).has(localIsoDate);
}
