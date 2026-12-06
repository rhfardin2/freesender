/** D1 refuses every query once the free plan's daily reads or writes are used up (code 7500). */
export function isDatabaseLimit(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    if (/free tier daily|daily row (?:read|write) limit|\b7500\b/i.test(String((e as { message?: unknown }).message ?? e))) return true;
  }
  return false;
}
