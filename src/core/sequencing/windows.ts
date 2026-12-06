/** Send windows in the recipient's own time zone, with weekdays and holidays respected. */

export type WindowSchedule = {
  /** "HH:MM", 24-hour, local to `timezone`. */
  start: string;
  end: string;
  /** 0 = Sunday … 6 = Saturday. */
  days: number[];
  timezone: string;
  /** Local dates ("YYYY-MM-DD") with no sending. */
  holidays?: ReadonlySet<string>;
};

export type LocalParts = { year: number; month: number; day: number; weekday: number; minutes: number; dateKey: string };

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timezone: string): Intl.DateTimeFormat {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(timezone, f);
  }
  return f;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const pad = (n: number) => String(n).padStart(2, "0");

export function localParts(ms: number, timezone: string): LocalParts {
  const parts: Record<string, string> = {};
  for (const p of formatter(timezone).formatToParts(new Date(ms))) parts[p.type] = p.value;
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  return {
    year,
    month,
    day,
    weekday: WEEKDAYS[parts.weekday ?? "Sun"] ?? 0,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    dateKey: `${year}-${pad(month)}-${pad(day)}`,
  };
}

/** The UTC instant at which the wall clock in `timezone` shows this date and time. */
export function zonedTimeToUtc(year: number, month: number, day: number, minutes: number, timezone: string): number {
  const wall = Date.UTC(year, month - 1, day, 0, minutes);
  let guess = wall;
  // Two rounds settle every real zone, including the hours around a clock change.
  for (let i = 0; i < 3; i++) {
    const p = localParts(guess, timezone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, 0, p.minutes);
    const diff = wall - shown;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function parseClock(value: string): number {
  const [h, m] = value.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/**
 * The earliest stretch of sending time that has not ended at `afterMs`.
 * `startMs` is never before `afterMs`. Null when no day in the next 30 fits.
 */
export function nextWindow(afterMs: number, schedule: WindowSchedule): { startMs: number; endMs: number; dateKey: string } | null {
  const startMin = parseClock(schedule.start);
  const endMin = parseClock(schedule.end);
  if (endMin <= startMin || schedule.days.length === 0) return null;
  const first = localParts(afterMs, schedule.timezone);
  for (let offset = 0; offset < 30; offset++) {
    // Noon UTC of the calendar day avoids skipping or repeating a date around clock changes.
    const probe = new Date(Date.UTC(first.year, first.month - 1, first.day + offset, 12));
    const y = probe.getUTCFullYear();
    const m = probe.getUTCMonth() + 1;
    const d = probe.getUTCDate();
    const dateKey = `${y}-${pad(m)}-${pad(d)}`;
    if (!schedule.days.includes(probe.getUTCDay()) || schedule.holidays?.has(dateKey)) continue;
    const startMs = zonedTimeToUtc(y, m, d, startMin, schedule.timezone);
    const endMs = zonedTimeToUtc(y, m, d, endMin, schedule.timezone);
    if (endMs <= afterMs) continue;
    return { startMs: Math.max(startMs, afterMs), endMs, dateKey };
  }
  return null;
}

function nthWeekday(year: number, month: number, weekday: number, n: number): number {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
}

function lastWeekday(year: number, month: number, weekday: number): number {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const last = new Date(Date.UTC(year, month - 1, lastDay)).getUTCDay();
  return lastDay - ((last - weekday + 7) % 7);
}

/** US days when cold email is ignored: federal holidays plus the days around Thanksgiving, Christmas and New Year. */
export function usHolidays(year: number): string[] {
  const key = (m: number, d: number) => `${year}-${pad(m)}-${pad(d)}`;
  // A fixed-date holiday on a weekend is observed on the Friday before or the Monday after.
  const fixed = (m: number, d: number) => {
    const weekday = new Date(Date.UTC(year, m - 1, d)).getUTCDay();
    const shift = weekday === 6 ? -1 : weekday === 0 ? 1 : 0;
    const observed = new Date(Date.UTC(year, m - 1, d + shift));
    return shift === 0 || observed.getUTCFullYear() !== year ? [key(m, d)] : [key(m, d), key(observed.getUTCMonth() + 1, observed.getUTCDate())];
  };
  const thanksgiving = nthWeekday(year, 11, 4, 4);
  const days = [
    ...fixed(1, 1),
    key(1, nthWeekday(year, 1, 1, 3)),
    key(2, nthWeekday(year, 2, 1, 3)),
    key(5, lastWeekday(year, 5, 1)),
    ...fixed(6, 19),
    ...fixed(7, 4),
    key(9, nthWeekday(year, 9, 1, 1)),
    key(10, nthWeekday(year, 10, 1, 2)),
    ...fixed(11, 11),
    key(11, thanksgiving),
    key(11, thanksgiving + 1),
    key(12, 24),
    ...fixed(12, 25),
    key(12, 31), // also covers next year's New Year's Day observed on a Friday
  ];
  return [...new Set(days)].sort();
}
