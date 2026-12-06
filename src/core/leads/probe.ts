/**
 * The address check's rule for when a lead may get its first campaign email
 * (2026-12-02). Platform-free so the planner, the sender and tests share it.
 */

/** What the website check writes when the address is published on the business's own site. */
export const LISTED_ON_SITE = "Listed on their own website.";

export type ProbeSettings = { probeEnabled: boolean; probeWaitHours: number };
export type ProbeLead = { verificationDetail: string | null; probedAt: Date | number | null };

/**
 * May this lead get its first campaign email now? Always when the check is off; otherwise
 * only once its hello went out at least the wait ago (a hard bounce in the meantime has
 * already stopped the lead). Every lead gets a hello, even one whose address is on its own
 * website (2026-12-03: two such addresses bounced; owner: every email goes through the burner first).
 */
export function probeCleared(lead: ProbeLead, settings: ProbeSettings, now: number): boolean {
  if (!settings.probeEnabled) return true;
  if (lead.probedAt === null) return false;
  const at = typeof lead.probedAt === "number" ? lead.probedAt : lead.probedAt.getTime();
  return at <= now - settings.probeWaitHours * 3_600_000;
}

/** Hellos go out every day (weekends too, since 2026-12-05), 9:00 to 17:00 in the lead's own time zone. */
export function inProbeWindow(now: number, timezone: string | null): boolean {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone || "America/Chicago", hour: "numeric", hourCycle: "h23" }).formatToParts(new Date(now));
  } catch {
    return inProbeWindow(now, "America/Chicago");
  }
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  return hour >= 9 && hour < 17;
}
