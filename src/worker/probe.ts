/**
 * The address check (2026-12-02): a short hello from a throwaway inbox to each
 * lead that is about to get its first campaign email and whose address is not
 * published on its own website. A hard bounce (SMTP2GO webhook) suppresses the
 * address, marks it invalid and stops it in every campaign, so the campaign
 * inboxes never see that bounce. The planner and the sender hold a lead's first
 * email until its hello is `probeWaitHours` old (src/core/leads/probe.ts).
 *
 * Nothing goes out unless the owner switched it on in Settings and chose the inbox.
 */
import { leadVars, renderTemplate } from "../core/content/merge";
import { inProbeWindow } from "../core/leads/probe";
import type { Env } from "./env";
import { audit, claimProbe, getLead, getMailbox, getSettings, isSuppressed, probeCandidates, probeSendsSince, releaseProbe, type Database } from "./store";
import { sendTestEmail } from "./test-send";

const DAY = 86_400_000;
/** The cron runs this every few minutes; hellos are spread over an 8-hour daily window. */
export const PROBE_EVERY_MINUTES = 5;
const WINDOW_HOURS = 8;
/** Fast mode: the cron runs it every minute and each run sends up to this many. Each lead is claimed first, so overlapping runs never double up. */
export const FAST_PER_RUN = 25;

export async function runProbe(env: Env, db: Database, now: number): Promise<{ sent: number; note: string }> {
  const settings = await getSettings(db);
  if (!settings.probeEnabled || !settings.probeMailboxId) return { sent: 0, note: "off" };
  const fast = settings.probeFast;
  if (!fast && Math.floor(now / 60_000) % PROBE_EVERY_MINUTES !== 0) return { sent: 0, note: "not this minute" };
  const mailbox = await getMailbox(db, settings.probeMailboxId);
  if (!mailbox || mailbox.status !== "active") return { sent: 0, note: "the hello inbox is not switched on" };
  // Without bounce reports a bounced hello would look like a pass once the wait is over.
  if (!bounceReportsReady(env, mailbox.connector)) return { sent: 0, note: "SMTP2GO bounce reports are not connected" };

  const today = await probeSendsSince(db, mailbox.id, now - DAY);
  const left = settings.probeDailyCap - today.count;
  if (left <= 0) return { sent: 0, note: "daily cap reached" };
  // Spread the day's hellos evenly over the window instead of sending them in one burst.
  const perRun = fast ? FAST_PER_RUN : Math.max(1, Math.ceil((settings.probeDailyCap * PROBE_EVERY_MINUTES) / (WINDOW_HOURS * 60)));
  const gapMs = Math.max(mailbox.minGapSeconds * 1000, Math.floor((WINDOW_HOURS * 3_600_000) / settings.probeDailyCap) * perRun) - 30_000;
  if (!fast && today.lastAt !== null && now - today.lastAt < gapMs) return { sent: 0, note: "waiting for the gap" };

  let sent = 0;
  for (const candidate of (await probeCandidates(db, 200)).filter((c) => inProbeWindow(now, c.timezone))) {
    if (sent >= Math.min(perRun, left)) break;
    const lead = await getLead(db, candidate.id);
    if (!lead || lead.probedAt) continue;
    // Claimed before sending: another run that picked the same lead skips it.
    if (!(await claimProbe(db, lead.id, now))) continue;
    if (await isSuppressed(db, lead.email)) continue; // nothing to check: it will never be emailed
    const vars = leadVars(lead, { name: mailbox.fromName, address: mailbox.address });
    const result = await sendTestEmail(
      env,
      db,
      mailbox,
      { to: lead.email, subject: renderTemplate(settings.probeSubject, vars).text.trim(), text: renderTemplate(settings.probeBody, vars).text },
      { kind: "probe", leadId: lead.id },
    );
    if (!result.ok && result.kind === "permanent" && /auth|credential|api key|unauthori[sz]ed|forbidden/i.test(result.error)) {
      // A broken login would fail every hello: stop here and say so, without marking anyone.
      await releaseProbe(db, lead.id, now);
      await audit(db, { actor: "system", action: "probe.error", entity: "mailbox", entityId: mailbox.id, detail: { error: result.error.slice(0, 200) } });
      return { sent, note: "the hello inbox could not send" };
    }
    // Sent, or refused for this address: either way this lead has had its check (claimed above). A
    // refused address is suppressed by the provider's bounce event like any other.
    if (result.ok) sent += 1;
  }
  return { sent, note: sent ? "sent" : "nobody to check right now" };
}

/** SMTP2GO tells the app about bounces only through its webhook, which needs SMTP2GO_WEBHOOK_SECRET. Mailbox inboxes read their own bounce reports. */
export function bounceReportsReady(env: Pick<Env, "SMTP2GO_WEBHOOK_SECRET">, connector: string): boolean {
  return connector !== "smtp2go" || Boolean(env.SMTP2GO_WEBHOOK_SECRET);
}
