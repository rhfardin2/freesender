/**
 * The last `n` calendar days on the owner's clock, oldest first. `key` is YYYY-MM-DD,
 * the same key the server groups reports by; the label is that date, so it never
 * shifts with the browser's own time zone. Steps back by calendar day, so a clock
 * change never skips or repeats a day.
 */
export function ownerDays(n: number, timezone: string | undefined, now = Date.now()): { key: string; label: string }[] {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(new Date(now));
  } catch {
    parts = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "numeric", day: "numeric" }).formatToParts(new Date(now));
  }
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const [y, m, d] = [get("year"), get("month"), get("day")];
  return Array.from({ length: n }, (_, i) => {
    const date = new Date(Date.UTC(y, m - 1, d - (n - 1 - i)));
    return { key: date.toISOString().slice(0, 10), label: date.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" }) };
  });
}

/** Every IANA time zone this browser knows, for a picker (empty on very old browsers). */
export const ZONES: string[] = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return [];
  }
})();
