/**
 * Everything that protects inbox placement while the app runs: auto-pause
 * rules, placement tests against seed inboxes, own-pool warm-up, and fetching
 * mail for inboxes that are not fed by Email Routing.
 */
import type { OutboundMessage, SendResult } from "../core/connectors/types";
import { isTimezone } from "../core/leads/timezone";
import { domainOf } from "../core/content/html";
import { hash32, seededRandom } from "../core/content/spintax";
import { checkBlacklists } from "../core/deliverability/blacklist";
import { checkDomain, dohResolver, organizationalDomain, type DnsReport } from "../core/deliverability/dns";
import { bouncePause, complaintPause, complaintWarning, healthScore, parseAuthResults, placementRate } from "../core/deliverability/health";
import { isWarmupHour, warmupOpener, warmupReply, warmupTargetToday } from "../core/deliverability/warmup";
import { buildForward } from "../core/inbound/forward";
import { normalizeMessageId, parseInbound } from "../core/inbound/parse";
import { newMessageId } from "../core/ids";
import { localParts } from "../core/sequencing/windows";
import { OAuthError } from "../core/connectors/oauth";
import { MailTransportError } from "../core/connectors/smtp-imap";
import { connectorFor, POLLED_CONNECTORS } from "./connectors";
import type { Env } from "./env";
import { emitEvent } from "./events";
import { ingestInbound, registerSpecialInbound, type SpecialHandler } from "./inbound";
import { capToday, INBOX_PROBLEM } from "./sequencer";
import {
  audit,
  auditedSince,
  createPlacementTest,
  getDomain,
  saveDnsReport,
  dueWarmupReplies,
  findPlacementByMessageId,
  findWarmupByMessageId,
  getMailbox,
  getSettings,
  insertMessage,
  insertPlacementResult,
  insertWarmup,
  latestPlacementFolders,
  listAllMailboxes,
  mailboxesByIds,
  mailboxSendActivity,
  markPlacementArrived,
  placementResultsForSender,
  recentAudit,
  statsByCampaign,
  statsByDomain,
  statsByMailbox,
  updateCampaign,
  updateMailbox,
  advanceInboundCursor,
  claimInboundPoll,
  inboundProviderSeen,
  updateWarmup,
  warmupStartedSince,
  warmupSummary,
  type Database,
  type MailboxRow,
} from "./store";

const DAY = 24 * 60 * 60 * 1000;

// --- auto-pause ------------------------------------------------------------

/** Pauses campaigns, inboxes and whole sending domains whose numbers have crossed a limit. Returns what it paused. */
export async function runAutoPause(env: Env, db: Database, now: number): Promise<string[]> {
  const paused: string[] = [];
  const settings = await getSettings(db);

  for (const stat of await statsByCampaign(db)) {
    const decision = bouncePause(stat.sent, stat.bounced, settings.bouncePauseCampaignPct, 50);
    if (!decision.pause) continue;
    await updateCampaign(db, stat.key, { status: "paused", statusReason: `Paused automatically. ${decision.reason}` });
    await audit(db, { actor: "system", action: "auto_pause.campaign", entity: "campaign", entityId: stat.key, detail: { reason: decision.reason } });
    await emitEvent(env, db, { type: "paused", what: "campaign", name: stat.key, reason: decision.reason! });
    paused.push(`campaign:${stat.key}`);
  }

  const mailboxes = await listAllMailboxes(db);
  const active = mailboxes.filter((m) => m.mailbox.status === "active");
  const last24h = new Map((await statsByMailbox(db, now - DAY, { sinceSwitchedOn: true })).map((s) => [s.key, s]));
  for (const { mailbox } of active) {
    const stat = last24h.get(mailbox.id);
    if (!stat) continue;
    const decision = bouncePause(stat.sent, stat.bounced, settings.bouncePauseInboxPct, 20);
    if (!decision.pause) continue;
    await updateMailbox(db, mailbox.id, { status: "paused", statusReason: `Paused automatically. ${decision.reason}` });
    await audit(db, { actor: "system", action: "auto_pause.inbox", entity: "mailbox", entityId: mailbox.id, detail: { reason: decision.reason } });
    await emitEvent(env, db, { type: "paused", what: "inbox", name: mailbox.address, reason: decision.reason! });
    paused.push(`inbox:${mailbox.address}`);
  }

  for (const stat of await statsByDomain(db, now - 7 * DAY)) {
    const decision = complaintPause(stat.sent, stat.complained);
    if (!decision.pause) {
      const warning = complaintWarning(stat.sent, stat.complained);
      if (warning && !(await auditedSince(db, "warning.complaints", stat.key, now - DAY))) {
        await audit(db, { actor: "system", action: "warning.complaints", entity: "domain", entityId: stat.key, detail: { reason: warning } });
        await emitEvent(env, db, { type: "warning", subject: stat.key, detail: warning });
      }
      continue;
    }
    const onDomain = active.filter((m) => m.domain.name === stat.key && !paused.includes(`inbox:${m.mailbox.address}`));
    if (onDomain.length === 0) continue;
    for (const { mailbox } of onDomain) {
      await updateMailbox(db, mailbox.id, { status: "paused", statusReason: `Paused automatically. ${decision.reason}` });
    }
    await audit(db, { actor: "system", action: "auto_pause.domain", entity: "domain", detail: { domain: stat.key, reason: decision.reason, inboxes: onDomain.length } });
    await emitEvent(env, db, { type: "paused", what: "domain", name: stat.key, reason: decision.reason! });
    paused.push(`domain:${stat.key}`);
  }
  return paused;
}

// --- DNS --------------------------------------------------------------------

/** Checks a sending domain's records (and blocklists, best effort) and saves the report. */
export async function runDnsCheck(db: Database, mailbox: MailboxRow, resolver = dohResolver(fetch)): Promise<DnsReport> {
  const domain = await getDomain(db, mailbox.domainId);
  const report = await checkDomain(domainOf(mailbox.address), {
    resolve: resolver,
    connector: mailbox.connector as never,
    dkimSelector: domain?.dkimSelector,
    trackingHost: domain?.trackingHost,
  });
  // Best effort: these lists often refuse lookups made through public DNS, and say so when they do.
  report.checks.blocklists = await checkBlacklists(organizationalDomain(domainOf(mailbox.address)), resolver);
  if (report.checks.blocklists.status === "fail") report.overall = "fail";
  await saveDnsReport(db, mailbox.domainId, report);
  return report;
}

const AUTH_CHECKS = ["spf", "dkim"];

/**
 * Re-checks each sending domain about once a day. A domain that newly fails is
 * reported; if SPF or DKIM broke, its inboxes are paused, since every email
 * would then fail authentication.
 */
export async function recheckDns(env: Env, db: Database, now: number, limit = 3): Promise<string[]> {
  const byDomain = new Map<string, { mailbox: MailboxRow; report: DnsReport | null }>();
  for (const { mailbox, domain } of await listAllMailboxes(db)) {
    if (mailbox.status === "retired" || mailbox.isSeed || byDomain.has(domain.id)) continue;
    byDomain.set(domain.id, { mailbox, report: domain.dnsReport ?? null });
  }
  const due = [...byDomain.values()]
    .filter((d) => !d.report || now - d.report.checkedAt > 20 * 60 * 60 * 1000)
    .sort((a, b) => (a.report?.checkedAt ?? 0) - (b.report?.checkedAt ?? 0))
    .slice(0, limit);
  const checked: string[] = [];
  for (const { mailbox, report: before } of due) {
    const report = await runDnsCheck(db, mailbox);
    checked.push(report.domain);
    if (report.overall !== "fail" || before?.overall === "fail") continue;
    const failing = Object.entries(report.checks).filter(([, c]) => c.status === "fail");
    const detail = failing.map(([, c]) => `${c.title}: ${c.detail}`).join(" ").slice(0, 500);
    await audit(db, { actor: "system", action: "warning.dns", entity: "domain", entityId: report.domain, detail: { failing: failing.map(([k]) => k) } });
    await emitEvent(env, db, { type: "warning", subject: report.domain, detail: `The daily DNS check found a problem. ${detail}` });
    if (failing.some(([k]) => AUTH_CHECKS.includes(k))) {
      for (const { mailbox: m } of (await listAllMailboxes(db)).filter((x) => x.mailbox.domainId === mailbox.domainId && x.mailbox.status === "active")) {
        await updateMailbox(db, m.id, { status: "paused", statusReason: `Paused automatically: SPF or DKIM no longer passes. ${detail}`.slice(0, 300) });
      }
    }
  }
  return checked;
}

// --- sending helpers shared by placement tests and warm-up -----------------

async function sendInternal(env: Env, db: Database, from: MailboxRow, to: MailboxRow, kind: "placement" | "warmup", message: OutboundMessage): Promise<{ ok: boolean; error: string | null }> {
  let result;
  try {
    result = await (await connectorFor(env, db, from)).send(message);
  } catch (err) {
    result = { ok: false as const, kind: "permanent" as const, error: err instanceof Error ? err.message : String(err) };
  }
  await insertMessage(db, {
    direction: "out",
    mailboxId: from.id,
    fromAddress: from.address,
    toAddress: to.address,
    subject: message.subject,
    messageId: message.messageId,
    inReplyTo: message.inReplyTo ?? null,
    providerId: result.ok ? result.providerId : null,
    providerThreadId: null,
    // Stored so the inbox's daily cap counts it, but never shown as outreach or in reports.
    kind,
    status: result.ok ? "sent" : result.kind === "unknown" ? "unknown" : "failed",
    deliveryStatus: null,
    deliveryDetail: null,
    at: new Date(),
    bodyText: message.text,
    rawKey: null,
    matchedMessageId: null,
    legacyLeadId: null,
    source: from.connector === "dryrun" ? "dry-run" : null,
    error: result.ok ? null : result.error,
  });
  return { ok: result.ok, error: result.ok ? null : result.error };
}

// --- placement tests -------------------------------------------------------

export type PlacementStart = { ok: true; testId: string; sent: number; failed: number } | { ok: false; error: string };

/** Sends the given email from each sender to every seed inbox. These are real emails to the owner's own inboxes. */
export async function startPlacementTest(env: Env, db: Database, input: { senderIds: string[]; subject: string; bodyText: string }): Promise<PlacementStart> {
  const all = await listAllMailboxes(db);
  const seeds = all.map((m) => m.mailbox).filter((m) => m.isSeed && m.status !== "retired");
  const senders = (await mailboxesByIds(db, input.senderIds)).filter((m) => !m.isSeed && m.status !== "retired");
  if (seeds.length === 0) return { ok: false, error: "Mark at least one inbox as a seed first. A seed is an inbox of yours at Gmail or Outlook that the app can read." };
  if (senders.length === 0) return { ok: false, error: "Choose at least one sending inbox to test." };

  const testId = await createPlacementTest(db, input.subject, input.bodyText);
  let sent = 0;
  let failed = 0;
  for (const sender of senders) {
    for (const seed of seeds) {
      const messageId = newMessageId(domainOf(sender.address));
      const result = await sendInternal(env, db, sender, seed, "placement", {
        messageId,
        from: { address: sender.address, name: sender.fromName || undefined },
        to: { address: seed.address },
        subject: input.subject,
        text: input.bodyText,
      });
      await insertPlacementResult(db, { testId, senderMailboxId: sender.id, seedMailboxId: seed.id, messageId, state: result.ok ? "sent" : "failed", error: result.error, sentAt: new Date() });
      if (result.ok) sent += 1;
      else failed += 1;
    }
  }
  await audit(db, { actor: "system", action: "placement.start", entity: "placement_test", entityId: testId, detail: { senders: senders.length, seeds: seeds.length, sent, failed } });
  return { ok: true, testId, sent, failed };
}

async function onPlacementArrival(env: Env, db: Database, resultId: string, testId: string, senderId: string): Promise<void> {
  const results = await placementResultsForSender(db, testId, senderId);
  const answered = results.filter((r) => r.state === "arrived" && r.folder !== null);
  const spam = answered.filter((r) => r.folder === "spam").length;
  if (answered.length < 2 || spam / answered.length < 0.5) return;
  const sender = await getMailbox(db, senderId);
  if (!sender || sender.status !== "active") return;
  const reason = `${spam} of ${answered.length} placement-test emails landed in spam.`;
  await updateMailbox(db, sender.id, { status: "paused", statusReason: `Paused automatically. ${reason}` });
  await audit(db, { actor: "system", action: "auto_pause.inbox", entity: "mailbox", entityId: sender.id, detail: { reason, placementResult: resultId } });
  await emitEvent(env, db, { type: "paused", what: "inbox", name: sender.address, reason });
}

// --- warm-up ---------------------------------------------------------------

/** One warm-up step: answer what is due, then maybe start a new exchange from each warm-up inbox. */
export async function runWarmup(env: Env, db: Database, now: number): Promise<{ started: number; replied: number }> {
  const settings = await getSettings(db);
  const all = (await listAllMailboxes(db)).map((m) => m.mailbox);
  const byId = new Map(all.map((m) => [m.id, m]));
  let replied = 0;

  for (const due of await dueWarmupReplies(db, now)) {
    const from = byId.get(due.toMailboxId);
    const to = byId.get(due.fromMailboxId);
    if (!from || !to || from.status === "retired" || from.status === "error") {
      await updateWarmup(db, due.id, { state: "arrived" });
      continue;
    }
    const messageId = newMessageId(domainOf(from.address));
    const result = await sendInternal(env, db, from, to, "warmup", {
      messageId,
      from: { address: from.address, name: from.fromName || undefined },
      to: { address: to.address, name: to.fromName || undefined },
      subject: /^re:/i.test(due.subject) ? due.subject : `Re: ${due.subject}`,
      text: warmupReply(due.id, to.fromName.split(" ")[0] ?? "", from.fromName.split(" ")[0] ?? ""),
      inReplyTo: due.messageId,
      references: [due.messageId],
    });
    await updateWarmup(db, due.id, { state: result.ok ? "replied" : "arrived" });
    if (result.ok) {
      await insertWarmup(db, { fromMailboxId: from.id, toMailboxId: to.id, messageId, inReplyTo: due.messageId, subject: due.subject, state: "sent", sentAt: new Date(now) });
      replied += 1;
    }
  }

  // A zone saved before it was validated would throw here and stop warm-up for good.
  const local = localParts(now, isTimezone(settings.timezone) ? settings.timezone : "Etc/UTC");
  if (!isWarmupHour(local.weekday, local.minutes)) return { started: 0, replied };

  const senders = all.filter((m) => m.warmupEnabled && m.status === "active" && !m.isSeed);
  const pool = all.filter((m) => (m.warmupEnabled || m.isSeed) && m.status !== "retired" && m.status !== "error");
  if (senders.length === 0 || pool.length < 2) return { started: 0, replied };

  const dayStart = now - local.minutes * 60_000;
  const startedToday = await warmupStartedSince(db, dayStart);
  // Ten-minute slots left in the working day; each inbox sends in a slot with the chance that spreads its target evenly.
  const slotsLeft = Math.max(1, Math.ceil((17 * 60 + 30 - local.minutes) / 10));
  let started = 0;
  for (const from of senders) {
    const target = warmupTargetToday(from.warmupDailyTarget, from.warmupStartedAt ? from.warmupStartedAt.getTime() : null, now);
    const left = target - (startedToday.get(from.id) ?? 0);
    if (left <= 0) continue;
    const random = seededRandom(`${from.id}:${Math.floor(now / 600_000)}`);
    if (random() > left / slotsLeft) continue;
    const activity = await mailboxSendActivity(db, from.id, now);
    if (activity.sent24h >= capToday(from, now)) continue;
    const others = pool.filter((m) => m.id !== from.id);
    const to = others[Math.floor(random() * others.length)];
    if (!to) continue;
    const messageId = newMessageId(domainOf(from.address));
    const opener = warmupOpener(messageId, to.fromName.split(" ")[0] ?? "", from.fromName.split(" ")[0] ?? "");
    const result = await sendInternal(env, db, from, to, "warmup", {
      messageId,
      from: { address: from.address, name: from.fromName || undefined },
      to: { address: to.address, name: to.fromName || undefined },
      subject: opener.subject,
      text: opener.text,
    });
    if (result.ok) {
      await insertWarmup(db, { fromMailboxId: from.id, toMailboxId: to.id, messageId, inReplyTo: null, subject: opener.subject, state: "sent", sentAt: new Date(now) });
      started += 1;
    }
  }
  return { started, replied };
}

// --- recognising the app's own test and warm-up mail on arrival ------------

const internalMail: SpecialHandler = async ({ env, db, mailboxId, headers, input }) => {
  const messageId = normalizeMessageId(headers["message-id"]);
  if (!messageId || !mailboxId) return false;

  const placement = await findPlacementByMessageId(db, messageId, mailboxId);
  if (placement) {
    if (placement.state !== "arrived") {
      const auth = parseAuthResults(headers["authentication-results"]);
      await markPlacementArrived(db, placement.id, { folder: input.folder ?? null, ...auth });
      await onPlacementArrival(env, db, placement.id, placement.testId, placement.senderMailboxId);
    }
    return true;
  }

  const warmup = await findWarmupByMessageId(db, messageId, mailboxId);
  if (!warmup) return false;
  if (warmup.state !== "sent") return true;
  const settings = await getSettings(db);
  const now = input.receivedAt ?? Date.now();
  const folder = input.folder ?? null;
  // Treat it like a person would: open it, and pull it out of spam if it landed there.
  try {
    const mailbox = await getMailbox(db, mailboxId);
    if (mailbox && input.providerId) {
      const connector = await connectorFor(env, db, mailbox);
      await connector.markRead?.(input.providerId);
      if (folder === "spam") await connector.moveToInbox?.(input.providerId);
    }
  } catch (err) {
    console.error("warm-up mailbox action failed", err);
  }
  const random = seededRandom(`reply:${warmup.id}`);
  const willReply = !warmup.inReplyTo && random() * 100 < settings.warmupReplyPct;
  await updateWarmup(db, warmup.id, {
    state: willReply ? "reply_due" : "arrived",
    folder,
    arrivedAt: new Date(now),
    replyDueAt: willReply ? new Date(now + (20 + Math.round(random() * 100)) * 60_000) : null,
  });
  return true;
};
registerSpecialInbound(internalMail);

// --- fetching mail for API and IMAP inboxes --------------------------------

/**
 * Reads new mail for the API and IMAP inboxes, longest-waiting first, so every
 * inbox gets its turn (about every two minutes) however many there are.
 */
/** `connectorFor` is swapped in tests for a fake inbox; real runs use the stored credentials. */
export async function pollInbound(env: Env, db: Database, now: number, deps: { connectorFor?: typeof connectorFor } = {}): Promise<{ polled: number; messages: number }> {
  const due = (await listAllMailboxes(db))
    .map((m) => m.mailbox)
    .filter((m) => POLLED_CONNECTORS.has(m.connector) && m.status !== "retired" && m.status !== "error" && Boolean(m.credentials))
    .filter((m) => !m.lastPolledAt || now - m.lastPolledAt >= POLL_EVERY_MS)
    .sort((a, b) => (a.lastPolledAt ?? 0) - (b.lastPolledAt ?? 0));
  // IMAP holds a socket open per inbox, and a Worker may have six connections at once.
  let imapBudget = 4;
  let budget = 12;
  let polled = 0;
  let messages = 0;
  for (const mailbox of due) {
    if (budget === 0) break;
    if (mailbox.connector === "smtp_imap") {
      if (imapBudget === 0) continue;
      imapBudget -= 1;
    }
    budget -= 1;
    if (!(await claimInboundPoll(db, mailbox.id, now, POLL_EVERY_MS))) continue;
    try {
      const connector = await (deps.connectorFor ?? connectorFor)(env, db, mailbox);
      const result = await connector.fetchInbound(mailbox.inboundCursor);
      let failed = 0;
      for (const message of result.messages) {
        if (!message.raw) continue;
        try {
          // Already stored on an earlier try of this same batch (the duplicate check by Message-ID covers the rest).
          if (message.providerId && (await inboundProviderSeen(db, mailbox.id, message.providerId))) continue;
          const ingested = await ingestInbound(env, db, {
            raw: message.raw,
            envelopeTo: mailbox.address,
            envelopeFrom: message.from.address,
            receivedAt: message.receivedAt,
            source: mailbox.connector,
            providerId: message.providerId,
            providerThreadId: message.providerThreadId,
            folder: message.folder,
          });
          messages += 1;
          // Polled inboxes have no Email Routing to forward for them: send the owner a copy from the inbox itself.
          // Only what a person wrote: no auto-replies, bounce reports or delivery notices (`forwardToOwner`).
          if (ingested.stored && ingested.forwardTo && ingested.forward) {
            await forwardCopy(env, db, connector, mailbox, message.raw, ingested.forwardTo, message.receivedAt ?? Date.now());
          }
        } catch (err) {
          failed += 1;
          console.error("could not store an inbound email", mailbox.id, message.providerId, err);
        }
      }
      if (failed === 0) {
        if (result.cursor !== mailbox.inboundCursor || mailbox.inboundFailures > 0) await advanceInboundCursor(db, mailbox.id, mailbox.inboundCursor, result.cursor, 0);
      } else if (mailbox.inboundFailures + 1 < INBOUND_RETRIES) {
        // Most failures pass (a database or storage hiccup): keep the position and read the same batch again
        // next round. What was stored this time is recognised and skipped.
        await advanceInboundCursor(db, mailbox.id, mailbox.inboundCursor, mailbox.inboundCursor, mailbox.inboundFailures + 1);
        await updateMailbox(db, mailbox.id, { lastError: `${failed} new email${failed === 1 ? "" : "s"} could not be stored yet. Trying again.` });
      } else {
        // The same email failed round after round: it will not be read. Move on, so later replies still stop people.
        await advanceInboundCursor(db, mailbox.id, mailbox.inboundCursor, result.cursor, 0);
        await updateMailbox(db, mailbox.id, {
          lastError: `${failed} new email${failed === 1 ? "" : "s"} could not be read after ${INBOUND_RETRIES} tries and ${failed === 1 ? "was" : "were"} skipped. Check this inbox's own mailbox for them.`,
        });
      }
      polled += 1;
    } catch (err) {
      // Keep the old cursor so nothing is skipped; the next round tries again.
      const detail = `Could not read new mail: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
      if (isPermanentInboxProblem(err, detail)) {
        // Sign-in expired or revoked: replies would silently stop arriving. Switch it off and say so.
        await updateMailbox(db, mailbox.id, { status: "error", statusReason: detail, lastError: detail });
        await emitEvent(env, db, { type: "inbox_problem", inbox: mailbox.address, detail });
      } else {
        await updateMailbox(db, mailbox.id, { lastError: detail });
      }
    }
  }
  return { polled, messages };
}

const POLL_EVERY_MS = 110_000;
/**
 * Sends one stored inbound email on to the inbox's forward address. Never throws: the email is already
 * stored and acted on, so a failed copy is reported (inbox note + alert) rather than retried, which could
 * send the owner the same email twice.
 */
async function forwardCopy(
  env: Env,
  db: Database,
  connector: { send(message: OutboundMessage): Promise<SendResult> },
  mailbox: { id: string; address: string; fromName: string },
  raw: Uint8Array | ArrayBuffer | string,
  forwardTo: string,
  receivedAt: number,
): Promise<void> {
  let detail: string;
  let subject = "";
  try {
    const parsed = await parseInbound(raw);
    subject = parsed.subject;
    const copy = buildForward(parsed, { from: { address: mailbox.address, name: mailbox.fromName }, to: forwardTo, messageId: newMessageId(mailbox.address.split("@")[1] ?? ""), receivedAt });
    const sent = await connector.send(copy);
    if (sent.ok) return;
    detail = `Could not forward "${subject || "(no subject)"}" to ${forwardTo}: ${sent.error}.`;
  } catch (err) {
    detail = `Could not forward "${subject || "(no subject)"}" to ${forwardTo}: ${err instanceof Error ? err.message : String(err)}.`;
  }
  detail = `${detail} It is in Replies and in ${mailbox.address}.`.slice(0, 300);
  console.error("forward failed", mailbox.id, detail);
  await updateMailbox(db, mailbox.id, { lastError: detail });
  await emitEvent(env, db, { type: "warning", subject: mailbox.address, detail });
}

/** Rounds the same batch is tried again before an email that will not store is skipped. */
const INBOUND_RETRIES = 5;
/** Words of a problem that passes: a rate limit, a busy server, a timeout. Never a reason to switch an inbox off. */
// Gmail's IMAP sometimes answers a sign-in with "System Error (Failure)" and lets the next one through
// (2026-12-02: it switched gavin@ off overnight). That is Gmail's problem, not a wrong password.
const TRANSIENT = /rate.?limit|ratelimitexceeded|quota|limitexceeded|too many|throttl|temporar|try again|unavailable|system ?error|server ?error|timed? ?out|\b(408|429|5\d\d)\b|invalid_response|network|ECONNRESET|socket/i;

/**
 * Only a problem that will not go away by itself (a revoked sign-in, a wrong password)
 * switches an inbox off. A rate limit or a busy server does not, however it is worded.
 */
export function isPermanentInboxProblem(err: unknown, detail: string): boolean {
  if (err instanceof OAuthError) return err.permanent;
  if (err instanceof MailTransportError) return err.phase === "auth" && !TRANSIENT.test(err.message);
  return INBOX_PROBLEM.test(detail) && !TRANSIENT.test(detail);
}

// --- the Deliverability page -----------------------------------------------

export async function deliverabilityOverview(db: Database, now: number) {
  const [mailboxes, stats30, placement, warmup, domains7, pauses] = await Promise.all([
    listAllMailboxes(db),
    statsByMailbox(db, now - 30 * DAY),
    latestPlacementFolders(db),
    warmupSummary(db, now),
    statsByDomain(db, now - 7 * DAY),
    recentAudit(db, "auto_pause."),
  ]);
  const statFor = new Map(stats30.map((s) => [s.key, s]));
  const warmFor = new Map(warmup.map((w) => [w.mailbox_id, w]));
  return {
    inboxes: mailboxes.map(({ mailbox, domain }) => {
      const stat = statFor.get(mailbox.id) ?? { sent: 0, bounced: 0, complained: 0, replied: 0 };
      const inboxPlacement = placementRate(placement.get(mailbox.id) ?? []);
      return {
        id: mailbox.id,
        address: mailbox.address,
        connector: mailbox.connector,
        status: mailbox.status,
        statusReason: mailbox.statusReason,
        isSeed: mailbox.isSeed,
        dailyCap: mailbox.dailyCap,
        capToday: capToday(mailbox, now),
        rampStartedAt: mailbox.rampStartedAt,
        warmupEnabled: mailbox.warmupEnabled,
        warmupDailyTarget: mailbox.warmupDailyTarget,
        warmup: warmFor.get(mailbox.id) ?? null,
        stats: { sent: stat.sent, bounced: stat.bounced, complained: stat.complained, replied: stat.replied },
        inboxPlacement,
        dns: domain.dnsReport?.overall ?? "unknown",
        health: healthScore({ ...stat, dns: domain.dnsReport?.overall ?? "unknown", inboxPlacement, hasError: Boolean(mailbox.lastError) }),
      };
    }),
    domains: domains7.map((d) => ({ domain: d.key, sent: d.sent, bounced: d.bounced, complained: d.complained })),
    autoPauses: pauses.map((p) => ({ at: p.at, action: p.action, detail: p.detail })),
  };
}
