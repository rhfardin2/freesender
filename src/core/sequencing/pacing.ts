/** Volume and gap rules: the ramp for new inboxes, and uneven spacing between sends. */

const DAY = 24 * 60 * 60 * 1000;

export type RampOptions = { startCap: number; stepPerDay: number };
export const DEFAULT_RAMP: RampOptions = { startCap: 8, stepPerDay: 3 };

/**
 * How many emails an inbox may send today. A new inbox starts low and climbs a
 * little every day until it reaches its own ceiling.
 */
export function effectiveDailyCap(baseCap: number, rampStartedAt: number | null, now: number, ramp: RampOptions = DEFAULT_RAMP): number {
  if (rampStartedAt === null) return baseCap;
  const days = Math.max(0, Math.floor((now - rampStartedAt) / DAY));
  return Math.max(1, Math.min(baseCap, ramp.startCap + ramp.stepPerDay * days));
}

/**
 * The day's cap lowered by up to 15%, so the daily total is never the same
 * round number. Never raised: the cap the owner set is a ceiling.
 */
export function jitteredCap(cap: number, random: () => number): number {
  if (cap <= 3) return cap;
  return Math.max(1, Math.min(cap, Math.round(cap * (0.85 + random() * 0.15))));
}

/** A gap in milliseconds between min and max seconds. */
export function gapMs(minSeconds: number, maxSeconds: number, random: () => number): number {
  const lo = Math.max(1, minSeconds);
  const hi = Math.max(lo, maxSeconds);
  return Math.round((lo + random() * (hi - lo)) * 1000);
}

/** Wait before retrying a send the provider refused: 5, 15, 45, 135 minutes. */
export function retryDelayMs(attempt: number): number {
  return 5 * 60 * 1000 * 3 ** Math.max(0, attempt - 1);
}
