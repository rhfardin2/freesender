/** A/B testing: deciding when one version of an email has clearly won. */

export type VariantStats = { id: string; sent: number; replied: number };

/** Two-sided 95%: the leader's reply rate must be this many standard errors above the runner-up's. */
const Z_95 = 1.96;

/**
 * The winning variant's id, or null while it is too early to say. Deliberately
 * cautious, because switching a version off is permanent and reply counts are
 * small and noisy: every version needs `minSends`, the leader needs at least
 * five good replies, and its lead over the runner-up must pass a two-proportion
 * z-test at 95%. (With 40 sends each, 4 replies against 0 is not enough.)
 */
export function pickWinner(variants: VariantStats[], minSends = 100): string | null {
  if (variants.length < 2 || variants.some((v) => v.sent < minSends)) return null;
  const rate = (v: VariantStats) => v.replied / v.sent;
  const ranked = [...variants].sort((a, b) => rate(b) - rate(a));
  const best = ranked[0]!;
  const second = ranked[1]!;
  if (best.replied < 5) return null;
  const pooled = (best.replied + second.replied) / (best.sent + second.sent);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / best.sent + 1 / second.sent));
  if (!(se > 0)) return null;
  return (rate(best) - rate(second)) / se >= Z_95 ? best.id : null;
}
