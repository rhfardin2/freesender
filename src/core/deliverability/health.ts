/** Inbox health score, auto-pause decisions, and reading the checks a receiving server ran. */

export type InboxStats = {
  /** Emails sent in the period (30 days). */
  sent: number;
  bounced: number;
  complained: number;
  replied: number;
  dns: "pass" | "warn" | "fail" | "unknown";
  /** Share of placement-test emails that reached an inbox (0..1), or null when none were run. */
  inboxPlacement: number | null;
  hasError: boolean;
};

export type Health = { score: number; grade: "good" | "watch" | "poor"; reasons: string[] };

/** 0–100. Starts at 100 and loses points for each signal that mail providers also watch. */
export function healthScore(stats: InboxStats): Health {
  let score = 100;
  const reasons: string[] = [];
  const rate = (n: number) => (stats.sent > 0 ? n / stats.sent : 0);

  if (stats.dns === "fail") {
    score -= 40;
    reasons.push("DNS check has failures.");
  } else if (stats.dns === "warn" || stats.dns === "unknown") {
    score -= 10;
    reasons.push(stats.dns === "unknown" ? "DNS has not been checked." : "DNS check has warnings.");
  }
  if (stats.sent >= 20) {
    const bounce = rate(stats.bounced);
    if (bounce >= 0.05) {
      score -= 35;
      reasons.push(`Bounce rate ${(bounce * 100).toFixed(1)}% (over 5%).`);
    } else if (bounce >= 0.02) {
      score -= 15;
      reasons.push(`Bounce rate ${(bounce * 100).toFixed(1)}% (aim for under 2%).`);
    }
    const complaint = rate(stats.complained);
    if (complaint >= 0.003) {
      score -= 40;
      reasons.push(`Spam complaints ${(complaint * 100).toFixed(2)}% (Gmail filters at 0.3%).`);
    } else if (complaint >= 0.001) {
      score -= 20;
      reasons.push(`Spam complaints ${(complaint * 100).toFixed(2)}% (keep under 0.1%).`);
    }
    if (stats.sent >= 100 && rate(stats.replied) < 0.005) {
      score -= 10;
      reasons.push("Almost nobody replies. Low engagement lowers placement over time.");
    }
  }
  if (stats.inboxPlacement !== null) {
    if (stats.inboxPlacement < 0.5) {
      score -= 40;
      reasons.push(`Only ${Math.round(stats.inboxPlacement * 100)}% of test emails reached an inbox.`);
    } else if (stats.inboxPlacement < 0.8) {
      score -= 15;
      reasons.push(`${Math.round(stats.inboxPlacement * 100)}% of test emails reached an inbox.`);
    }
  }
  if (stats.hasError) {
    score -= 10;
    reasons.push("The last send or connection check failed.");
  }
  score = Math.max(0, Math.min(100, score));
  return { score, grade: score >= 80 ? "good" : score >= 55 ? "watch" : "poor", reasons };
}

export type PauseDecision = { pause: boolean; reason: string | null };

/** Bounce-rate rule for a campaign (lifetime) or an inbox (last 24 hours). Needs a minimum sample so one bounce cannot trip it. */
export function bouncePause(sent: number, bounced: number, limitPct: number, minSample: number): PauseDecision {
  if (sent < minSample) return { pause: false, reason: null };
  const pct = (bounced / sent) * 100;
  return pct >= limitPct ? { pause: true, reason: `Bounce rate reached ${pct.toFixed(1)}% (${bounced} of ${sent}); the limit is ${limitPct}%.` } : { pause: false, reason: null };
}

/** Complaint rule for a sending domain: Gmail's hard line is 0.3%. */
export function complaintPause(sent: number, complained: number): PauseDecision {
  if (complained < 2 || sent < 50) return { pause: false, reason: null };
  const pct = (complained / sent) * 100;
  return pct >= 0.3 ? { pause: true, reason: `Spam complaints reached ${pct.toFixed(2)}% (${complained} of ${sent}). Gmail starts blocking at 0.3%.` } : { pause: false, reason: null };
}

/** An early warning below the pause line: Google asks bulk senders to stay under 0.1%. */
export function complaintWarning(sent: number, complained: number): string | null {
  if (complained < 1 || sent < 50) return null;
  const pct = (complained / sent) * 100;
  return pct >= 0.1 && pct < 0.3 ? `Spam complaints are at ${pct.toFixed(2)}% (${complained} of ${sent}). Google asks senders to stay under 0.1%; sending pauses at 0.3%.` : null;
}

export type AuthResults = { spf: string | null; dkim: string | null; dmarc: string | null };

/** Reads "spf=pass … dkim=pass … dmarc=pass" from an Authentication-Results header. */
export function parseAuthResults(header: string | null | undefined): AuthResults {
  const read = (key: string) => new RegExp(`\\b${key}=([a-z]+)`, "i").exec(header ?? "")?.[1]?.toLowerCase() ?? null;
  return { spf: read("spf"), dkim: read("dkim"), dmarc: read("dmarc") };
}

/** Share of answered placement results that landed somewhere a person looks. Promotions counts as half. */
export function placementRate(folders: (string | null)[]): number | null {
  const answered = folders.filter((f): f is string => f !== null);
  if (answered.length === 0) return null;
  const points = answered.reduce((sum, f) => sum + (f === "inbox" ? 1 : f === "promotions" || f === "updates" || f === "social" ? 0.5 : 0), 0);
  return points / answered.length;
}
