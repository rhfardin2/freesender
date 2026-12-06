/**
 * The sequencer: plans the next email for every due lead, renders and guards
 * it, and (once approved) sends it at its second.
 *
 * Rules that must hold here, whatever else changes:
 *  - one job per lead per step, ever (unique index + conditional claim);
 *  - nothing is sent that the owner has not approved;
 *  - a send with an unknown result is never repeated automatically;
 *  - a suppressed address is never emailed.
 */
import type { OutboundMessage, SendResult } from "../core/connectors/types";
import { probeCleared } from "../core/leads/probe";
import { checkEmail, type GuardOptions } from "../core/content/guard";
import { domainOf } from "../core/content/html";
import { leadVars, renderTemplate } from "../core/content/merge";
import { hash32, seededRandom, spin } from "../core/content/spintax";
import { newMessageId } from "../core/ids";
import { observesUsHolidays } from "../core/leads/timezone";
import { isWebmail, verifyAddress } from "../core/leads/verify";
import { effectiveDailyCap, jitteredCap, retryDelayMs } from "../core/sequencing/pacing";
import { pickWinner } from "../core/sequencing/ab";
import { planSends, type MailboxLoad, type PlanMailbox } from "../core/sequencing/planner";
import { localParts, nextWindow, usHolidays } from "../core/sequencing/windows";
import type { Settings } from "../core/settings";
import { connectorFor } from "./connectors";
import type { Env } from "./env";
import { emitEvent } from "./events";
import { decorateOutbound } from "./outbound";
import {
  audit,
  claimJob,
  countLeadsLeft,
  deactivateVariants,
  domainSendCounts,
  dueCampaignLeads,
  getCampaign,
  getCampaignLead,
  getCampaignMailboxes,
  getLead,
  getMailbox,
  getSendJob,
  getSequence,
  getSettings,
  insertMessage,
  insertSendJob,
  isSuppressed,
  listActiveCampaigns,
  mailboxLoad,
  mailboxSendActivity,
  newLeadJobsByDay,
  nextDueJob,
  stopLeadsWithDeadStep,
  updateSendJobIf,
  takeSendLease,
  releaseSendLease,
  reactivateIfPaused,
  nextScheduledAt,
  stuckClaimedJobs,
  isLiveTriggerTarget,
  claimStuckJob,
  updateCampaign,
  updateCampaignLead,
  updateMailbox,
  updateSendJob,
  variantStats,
  type CampaignLeadRow,
  type CampaignRow,
  type CampaignSchedule,
  type Database,
  type GuardSnapshot,
  type LeadRow,
  type MailboxRow,
  type SendJobRow,
  type StepWithVariants,
  type VariantRow,
} from "./store";

const DAY = 24 * 60 * 60 * 1000;
/** Plan a day and a half ahead, so tomorrow's wave is in the review queue today. */
export const PLAN_HORIZON_MS = 36 * 60 * 60 * 1000;
const PLAN_BATCH = 80;
const STUCK_AFTER_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
/** How long one run holds an inbox's send lock. Longer than any single send; expires by itself if the Worker dies. */
const SEND_LEASE_MS = 2 * 60_000;
/** Minimum rest after a failed send before the inbox tries again. */
const FAILURE_REST_MS = 5 * 60_000;

// --- rendering -------------------------------------------------------------

export function guardOptions(settings: Settings, opts: { isFirstStep: boolean; noLink: boolean }): GuardOptions {
  return {
    isFirstStep: opts.isFirstStep,
    noLink: opts.noLink,
    maxLinks: settings.guardMaxLinks,
    blockPrices: settings.guardBlockPrices,
    bannedPhrases: settings.guardBannedPhrases.split("\n").map((p) => p.trim()).filter(Boolean),
    optOutLine: settings.optOutLine,
  };
}

/**
 * Adds the inbox signature, then the opt-out line and the postal address, each
 * only when the email does not already carry it.
 */
export function withFooter(body: string, settings: Settings, signature = ""): string {
  let out = body.trimEnd();
  const sig = signature.trim();
  if (sig && !out.toLowerCase().includes(sig.toLowerCase())) out += `\n\n${sig}`;
  const lower = out.toLowerCase();
  const optOut = settings.optOutLine.trim();
  if (optOut && !lower.includes(optOut.toLowerCase())) out += `\n\n${optOut}`;
  const address = settings.postalAddress.trim();
  if (address && !lower.includes(address.toLowerCase())) out += `\n${address}`;
  return out;
}

/** Weighted pick among the active variants that have a body. The same lead always gets the same variant. */
export function pickVariant(variants: VariantRow[], seed: string): VariantRow | null {
  const usable = variants.filter((v) => v.active && v.body.trim()).sort((a, b) => (a.label < b.label ? -1 : 1));
  if (usable.length === 0) return null;
  const total = usable.reduce((sum, v) => sum + Math.max(1, v.weight), 0);
  let roll = hash32(`variant:${seed}`) % total;
  for (const variant of usable) {
    roll -= Math.max(1, variant.weight);
    if (roll < 0) return variant;
  }
  return usable[0]!;
}

export type RenderedEmail = {
  variantId: string | null;
  subject: string;
  body: string;
  guard: GuardSnapshot;
  inReplyTo: string | null;
  references: string[];
};

export function renderStep(args: {
  settings: Settings;
  step: StepWithVariants;
  stepIndex: number;
  lead: LeadRow;
  mailbox: Pick<MailboxRow, "address" | "fromName"> & { signature?: string };
  thread: Pick<CampaignLeadRow, "lastMessageId" | "threadSubject" | "references"> | null;
}): RenderedEmail {
  const { settings, step, stepIndex, lead, mailbox, thread } = args;
  const seed = `${lead.id}:${step.id}`;
  const variant = pickVariant(step.variants, seed);
  if (!variant) {
    return {
      variantId: null,
      subject: "",
      body: "",
      guard: { blocks: [{ code: "no_content", message: `Step ${stepIndex + 1} has no email written yet.` }], warnings: [] },
      inReplyTo: null,
      references: [],
    };
  }
  const vars = leadVars(lead, { name: mailbox.fromName, address: mailbox.address });
  const isReply = stepIndex > 0 && step.threadMode === "reply" && Boolean(thread?.lastMessageId);
  const ownSubject = renderTemplate(spin(variant.subject, `${seed}:subject`), vars).text.trim();
  const subject = isReply ? `Re: ${(thread?.threadSubject ?? ownSubject).replace(/^(re:\s*)+/i, "")}` : ownSubject;
  // The signature may use merge tags too, such as {{sender_name}}.
  const signature = mailbox.signature ? renderTemplate(mailbox.signature, vars).text : "";
  const body = withFooter(renderTemplate(spin(variant.body, `${seed}:body`), vars).text, settings, signature);
  const guard = checkEmail(subject, body, guardOptions(settings, { isFirstStep: !isReply, noLink: step.noLink }));
  return {
    variantId: variant.id,
    subject,
    body,
    guard,
    inReplyTo: isReply ? thread!.lastMessageId : null,
    references: isReply ? [...(thread?.references ?? []), thread!.lastMessageId!].filter((v, i, a) => a.indexOf(v) === i).slice(-20) : [],
  };
}

// --- planning --------------------------------------------------------------

function holidaySet(schedule: CampaignSchedule, now: number): Set<string> | undefined {
  if (!schedule.skipUsHolidays) return undefined;
  const year = new Date(now).getUTCFullYear();
  return new Set([...usHolidays(year), ...usHolidays(year + 1)]);
}

function mailboxKind(connector: string): PlanMailbox["kind"] {
  return connector === "gmail" ? "google" : connector === "graph" ? "microsoft" : "other";
}

export function capToday(mailbox: Pick<MailboxRow, "id" | "dailyCap" | "rampStartedAt">, now: number): number {
  const ramped = effectiveDailyCap(mailbox.dailyCap, mailbox.rampStartedAt ? mailbox.rampStartedAt.getTime() : null, now);
  return jitteredCap(ramped, seededRandom(`${mailbox.id}:${new Date(now).toISOString().slice(0, 10)}`));
}

export type PlanSummary = {
  planned: number;
  blocked: number;
  finished: number;
  stopped: number;
  /** Why nothing (or not everything) was prepared, in words for the owner. */
  note: string | null;
};

const UNPLACED_NOTE: Record<string, string> = {
  outside_horizon: "The next sending window for the remaining leads is more than a day and a half away (weekends and holidays are skipped). Their emails will be prepared nearer the time.",
  no_capacity: "Every inbox is full for the next sending windows. More emails will be prepared as space frees up.",
  inbox_missing: "Some leads' follow-ups must come from an inbox that is off or no longer in this campaign. Switch it back on or add it to the campaign.",
  no_window: "The sending window has no usable hours or days. Check the campaign's schedule.",
};

export async function planCampaign(env: Env, db: Database, campaign: CampaignRow, now: number): Promise<PlanSummary> {
  const summary: PlanSummary = { planned: 0, blocked: 0, finished: 0, stopped: 0, note: null };
  if (campaign.status !== "active") return { ...summary, note: "The campaign is not running." };
  if (campaign.startAt && campaign.startAt.getTime() > now + PLAN_HORIZON_MS) {
    return { ...summary, note: `The campaign starts on ${campaign.startAt.toISOString().slice(0, 10)}. Emails are prepared about a day before.` };
  }

  summary.stopped += await stopLeadsWithDeadStep(db, campaign.id);
  const [settings, steps, allMailboxes] = await Promise.all([getSettings(db), getSequence(db, campaign.id), getCampaignMailboxes(db, campaign.id)]);
  const mailboxes = allMailboxes.filter((m) => m.status === "active");
  // With the address check on, a first email waits for the lead's hello (src/core/leads/probe.ts).
  const probeClearedBefore = settings.probeEnabled ? now - settings.probeWaitHours * 3_600_000 : null;
  const due = await dueCampaignLeads(db, campaign.id, now + PLAN_HORIZON_MS, PLAN_BATCH, probeClearedBefore);
  if (due.length === 0) {
    // A follow-up path's target stays open while its source can still move leads into it.
    if ((await countLeadsLeft(db, campaign.id)) === 0 && !(await isLiveTriggerTarget(db, campaign.id))) {
      await updateCampaign(db, campaign.id, { status: "finished", statusReason: "Every lead has been through the sequence." });
      return { ...summary, note: "Every lead has been through the sequence." };
    }
    return { ...summary, note: "No lead is due for its next email yet. Follow-ups are prepared when their wait is nearly over." };
  }
  if (mailboxes.length === 0) return { ...summary, note: "None of this campaign's inboxes is switched on." };

  const load: MailboxLoad = new Map();
  for (const row of await mailboxLoad(db, mailboxes.map((m) => m.id), now - DAY, now + PLAN_HORIZON_MS + DAY)) {
    load.set(row.mailbox_id, [...(load.get(row.mailbox_id) ?? []), Number(row.scheduled_at)]);
  }
  const today = localParts(now - DAY, "UTC").dateKey;
  const newLeadsByDay = new Map((await newLeadJobsByDay(db, campaign.id, today)).map((r) => [r.wave_date, r.n]));
  const notBefore = campaign.startAt ? campaign.startAt.getTime() : 0;

  const plan = planSends({
    now,
    horizonMs: PLAN_HORIZON_MS,
    schedule: { ...campaign.schedule, holidays: holidaySet(campaign.schedule, now) },
    dailyNewLeads: campaign.dailyNewLeads,
    newLeadsByDay,
    steps: steps.map((s) => ({ id: s.id })),
    leads: due.map((d) => ({
      campaignLeadId: d.id,
      leadId: d.lead_id,
      timezone: d.timezone,
      provider: d.provider,
      stepsSent: d.steps_sent,
      nextDueAt: Math.max(d.next_due_at, notBefore),
      mailboxId: d.mailbox_id,
      // The holiday list is American; a lead in London or Toronto works on US Thanksgiving.
      observesHolidays: observesUsHolidays(d.country, d.timezone),
    })),
    mailboxes: mailboxes.map((m) => ({ id: m.id, kind: mailboxKind(m.connector), dailyCap: capToday(m, now), minGapSeconds: m.minGapSeconds, maxGapSeconds: m.maxGapSeconds })),
    load,
    seed: `${campaign.id}:${Math.floor(now / 60_000)}`,
  });

  for (const id of plan.finished) {
    await updateCampaignLead(db, id, { state: "finished", stopReason: null });
    summary.finished += 1;
  }
  const reasons = new Set(plan.unplaced.map((u) => u.reason));
  const mainReason = (["inbox_missing", "no_window", "no_capacity", "outside_horizon"] as const).find((r) => reasons.has(r));
  if (mainReason) summary.note = UNPLACED_NOTE[mainReason] ?? null;

  const mailboxById = new Map(mailboxes.map((m) => [m.id, m]));
  for (const job of plan.jobs) {
    const [lead, campaignLead] = await Promise.all([getLead(db, job.leadId), getCampaignLead(db, job.campaignLeadId)]);
    const mailbox = mailboxById.get(job.mailboxId);
    const step = steps[job.stepIndex];
    if (!lead || !campaignLead || !mailbox || !step) continue;

    // Checked again here because the list can change between enrolment and planning.
    if (lead.verification === "invalid" || (await isSuppressed(db, lead.email))) {
      await updateCampaignLead(db, campaignLead.id, { state: "stopped", stopReason: lead.verification === "invalid" ? "The address failed its check." : "On the do-not-contact list." });
      summary.stopped += 1;
      continue;
    }

    const rendered = renderStep({ settings, step, stepIndex: job.stepIndex, lead, mailbox, thread: campaignLead });
    const blocked = rendered.guard.blocks.length > 0;
    const inserted = await insertSendJob(db, {
      campaignId: campaign.id,
      campaignLeadId: campaignLead.id,
      leadId: lead.id,
      stepId: step.id,
      stepIndex: job.stepIndex,
      variantId: rendered.variantId,
      mailboxId: mailbox.id,
      state: blocked ? "blocked" : campaign.approvalMode === "once" ? "scheduled" : "needs_approval",
      scheduledAt: new Date(job.scheduledAt),
      waveDate: job.dateKey,
      messageIdHeader: newMessageId(domainOf(mailbox.address)),
      toAddress: lead.email,
      subject: rendered.subject,
      bodyText: rendered.body,
      inReplyTo: rendered.inReplyTo,
      references: rendered.references,
      guard: rendered.guard,
    });
    if (!inserted) continue;
    if (!campaignLead.mailboxId) await updateCampaignLead(db, campaignLead.id, { mailboxId: mailbox.id });
    if (blocked) summary.blocked += 1;
    else summary.planned += 1;
  }
  return summary;
}

export async function planAll(env: Env, db: Database, now: number): Promise<PlanSummary> {
  const total: PlanSummary = { planned: 0, blocked: 0, finished: 0, stopped: 0, note: null };
  for (const campaign of await listActiveCampaigns(db)) {
    const s = await planCampaign(env, db, campaign, now);
    total.planned += s.planned;
    total.blocked += s.blocked;
    total.finished += s.finished;
    total.stopped += s.stopped;
  }
  return total;
}

/** Renders a blocked or waiting job again after its template or lead was fixed. */
export async function rerenderJob(db: Database, job: SendJobRow, by: "owner" | "api" = "owner"): Promise<GuardSnapshot | null> {
  if (!["blocked", "needs_approval"].includes(job.state)) return null;
  const [settings, steps, lead, campaignLead, mailbox, campaign] = await Promise.all([
    getSettings(db),
    getSequence(db, job.campaignId),
    getLead(db, job.leadId),
    getCampaignLead(db, job.campaignLeadId),
    getMailbox(db, job.mailboxId),
    getCampaign(db, job.campaignId),
  ]);
  const step = steps.find((s) => s.id === job.stepId);
  if (!lead || !campaignLead || !mailbox || !step || !campaign) return null;
  const rendered = renderStep({ settings, step, stepIndex: job.stepIndex, lead, mailbox, thread: campaignLead });
  const blocked = rendered.guard.blocks.length > 0;
  // Only the owner's own action can count as approval; a script's re-render always waits for the owner.
  const ready = campaign.approvalMode === "once" && by === "owner" ? "scheduled" : "needs_approval";
  // Conditional: if the job was approved or sent meanwhile, leave it alone rather than pull it back.
  const changed = await updateSendJobIf(db, job.id, ["blocked", "needs_approval"], {
    variantId: rendered.variantId,
    subject: rendered.subject,
    bodyText: rendered.body,
    guard: rendered.guard,
    inReplyTo: rendered.inReplyTo,
    references: rendered.references,
    state: blocked ? "blocked" : ready,
  });
  return changed ? rendered.guard : null;
}

// --- sending ---------------------------------------------------------------

async function finalizeSent(db: Database, job: SendJobRow, mailbox: MailboxRow, result: { providerId: string | null; providerThreadId?: string }, sentAt: number, finalBody: string): Promise<void> {
  const [steps, campaignLead] = await Promise.all([getSequence(db, job.campaignId), getCampaignLead(db, job.campaignLeadId)]);
  const row = await insertMessage(db, {
    direction: "out",
    mailboxId: mailbox.id,
    fromAddress: mailbox.address,
    toAddress: job.toAddress,
    subject: job.subject,
    messageId: job.messageIdHeader,
    inReplyTo: job.inReplyTo,
    providerId: result.providerId,
    providerThreadId: result.providerThreadId ?? null,
    kind: "campaign",
    status: "sent",
    deliveryStatus: null,
    deliveryDetail: null,
    at: new Date(sentAt),
    bodyText: finalBody,
    rawKey: null,
    matchedMessageId: null,
    legacyLeadId: null,
    source: mailbox.connector === "dryrun" ? "dry-run" : null,
    error: null,
    campaignId: job.campaignId,
    campaignLeadId: job.campaignLeadId,
    leadId: job.leadId,
    stepId: job.stepId,
    variantId: job.variantId,
  });
  await updateSendJob(db, job.id, { state: "sent", messageRowId: row.id, error: null });
  if (!campaignLead) return;

  const next = steps[job.stepIndex + 1];
  const startsThread = !job.inReplyTo;
  await updateCampaignLead(db, campaignLead.id, {
    stepsSent: job.stepIndex + 1,
    lastMessageId: job.messageIdHeader,
    references: startsThread ? [job.messageIdHeader] : [...(job.references ?? []), job.messageIdHeader].slice(-20),
    threadSubject: startsThread ? job.subject : campaignLead.threadSubject,
    providerThreadId: result.providerThreadId ?? (startsThread ? null : campaignLead.providerThreadId),
    mailboxId: mailbox.id,
    ...(next
      ? { nextDueAt: new Date(sentAt + Math.max(1, next.delayDays) * DAY) }
      : campaignLead.state === "active"
        ? { state: "finished", stopReason: null }
        : {}),
  });
}

export type ProcessResult = { sent: number; nextAt: number | null; note?: string };

/**
 * Sends at most `maxSends` due emails for one inbox and says when to wake up
 * next. Safe to call from several places at once: only one caller can claim a job.
 */
export async function processMailbox(env: Env, db: Database, mailboxId: string, now: number, maxSends = 1): Promise<ProcessResult> {
  const mailbox = await getMailbox(db, mailboxId);
  if (!mailbox) return { sent: 0, nextAt: null, note: "inbox not found" };
  if (mailbox.status !== "active") return { sent: 0, nextAt: null, note: "inbox is switched off" };

  // The inbox timer, the cron and an approval can all call this at once. Only one may send.
  const leaseUntil = now + SEND_LEASE_MS;
  if (!(await takeSendLease(db, mailboxId, now, leaseUntil))) return { sent: 0, nextAt: now + 30_000, note: "another run is sending for this inbox" };
  try {
    return await sendDue(env, db, mailbox, now, maxSends);
  } finally {
    await releaseSendLease(db, mailboxId, leaseUntil);
  }
}

/** Errors that mean the inbox itself cannot send (sign-in, key, stored secret), not that this one email is bad. */
export const INBOX_PROBLEM =/\b(401|403)\b|unauthori[sz]ed|authenticat|invalid_grant|invalid.?(api.?)?key|api key|credential|password|token.{0,20}(expired|revoked|invalid)|decrypt|not allowed to send|sender.{0,30}not (verified|allowed)|reconnect/i;

async function sendDue(env: Env, db: Database, mailbox: MailboxRow, now: number, maxSends: number): Promise<ProcessResult> {
  const mailboxId = mailbox.id;
  const settings = await getSettings(db);
  let sent = 0;
  for (let guardLoop = 0; guardLoop < maxSends + 20 && sent < maxSends; guardLoop++) {
    const job = await nextDueJob(db, mailboxId, now);
    if (!job) break;

    const activity = await mailboxSendActivity(db, mailboxId, now);
    const sinceLast = activity.lastSentAt === null ? Infinity : now - activity.lastSentAt;
    if (sinceLast < mailbox.minGapSeconds * 1000) {
      return { sent, nextAt: activity.lastSentAt! + mailbox.minGapSeconds * 1000, note: "waiting for the gap between sends" };
    }
    if (activity.campaignToday >= capToday(mailbox, now)) {
      await updateSendJob(db, job.id, { scheduledAt: new Date(now + 60 * 60 * 1000) });
      continue;
    }

    const [campaign, campaignLead, lead] = await Promise.all([getCampaign(db, job.campaignId), getCampaignLead(db, job.campaignLeadId), getLead(db, job.leadId)]);
    if (!campaign || !campaignLead || !lead) {
      await updateSendJob(db, job.id, { state: "cancelled", error: "The campaign or lead no longer exists." });
      continue;
    }
    if (campaign.status !== "active") {
      // A paused campaign keeps its queue; the job waits for the campaign to resume.
      await updateSendJob(db, job.id, { scheduledAt: new Date(now + 30 * 60 * 1000) });
      continue;
    }
    if (campaignLead.state !== "active") {
      await updateSendJob(db, job.id, { state: "cancelled", error: `The lead is ${campaignLead.state}.` });
      continue;
    }
    if (await isSuppressed(db, job.toAddress)) {
      await updateSendJob(db, job.id, { state: "cancelled", error: "On the do-not-contact list." });
      await updateCampaignLead(db, campaignLead.id, { state: "stopped", stopReason: "On the do-not-contact list." });
      continue;
    }
    // Last look before it goes: an address marked bad since planning (a later check, a bounce elsewhere), or one that
    // fails the checks that need no lookup, is never sent to.
    const quick = verifyAddress(job.toAddress, { mx: null });
    if (lead.verification === "invalid" || quick.status === "invalid") {
      const why = `The address failed its check: ${lead.verification === "invalid" ? (lead.verificationDetail ?? "marked invalid") : quick.detail}`;
      await updateSendJob(db, job.id, { state: "cancelled", error: why.slice(0, 300) });
      await updateCampaignLead(db, campaignLead.id, { state: "stopped", stopReason: why.slice(0, 300) });
      continue;
    }

    // Address check: a first email prepared before its hello went out (or before the check was switched on)
    // waits until the hello is old enough. A bounce in the meantime has stopped the lead, and it is cancelled above.
    if (job.stepIndex === 0 && !probeCleared(lead, settings, now)) {
      const helloAt = lead.probedAt ? lead.probedAt.getTime() + settings.probeWaitHours * 3_600_000 : now + 60 * 60 * 1000;
      await updateSendJob(db, job.id, { scheduledAt: new Date(Math.max(helloAt, now + 10 * 60 * 1000)) });
      continue;
    }

    // Still inside the recipient's window? A late job moves to the next window instead of going out at a bad hour.
    const timezone = campaign.schedule.timezoneMode === "recipient" && lead.timezone ? lead.timezone : campaign.schedule.timezone;
    const holidays = observesUsHolidays(lead.country, lead.timezone) ? holidaySet(campaign.schedule, now) : undefined;
    const window = nextWindow(now, { start: campaign.schedule.start, end: campaign.schedule.end, days: campaign.schedule.days, holidays, timezone });
    if (!window) {
      await updateSendJob(db, job.id, { state: "cancelled", error: "The campaign schedule has no sending time." });
      continue;
    }
    if (window.startMs > now) {
      const jitter = Math.round(seededRandom(job.id)() * 10 * 60_000);
      await updateSendJob(db, job.id, { scheduledAt: new Date(window.startMs + jitter), waveDate: window.dateKey });
      continue;
    }

    // Caps across inboxes: per sending domain, and per recipient company (webmail is not a company).
    if (settings.domainDailyCap > 0 || settings.companyDailyCap > 0) {
      const toDomain = domainOf(job.toAddress);
      const counts = await domainSendCounts(db, { sendingDomainId: mailbox.domainId, recipientDomain: toDomain && !isWebmail(toDomain) ? toDomain : null }, now);
      const domainFull = settings.domainDailyCap > 0 && counts.fromDomain >= settings.domainDailyCap;
      const companyFull = settings.companyDailyCap > 0 && counts.toDomain >= settings.companyDailyCap;
      if (domainFull || companyFull) {
        await updateSendJob(db, job.id, {
          scheduledAt: new Date(now + 60 * 60 * 1000),
          error: domainFull ? "Waiting: the sending domain reached its daily limit." : `Waiting: ${settings.companyDailyCap} emails already went to ${toDomain} today.`,
        });
        continue;
      }
    }

    if (!(await claimJob(db, job.id))) continue;

    let result: SendResult;
    let message: OutboundMessage | null = null;
    let inboxProblem = false;
    try {
      message = await decorateOutbound(env, db, { job, mailbox, campaign, lead, campaignLead });
    } catch (err) {
      result = { ok: false, kind: "permanent", error: err instanceof Error ? err.message : String(err) };
    }
    if (message) {
      try {
        const connector = await connectorFor(env, db, mailbox);
        result = await connector.send(message);
      } catch (err) {
        // Opening the connector failed (credentials missing or unreadable), so nothing left the app.
        result = { ok: false, kind: "permanent", error: err instanceof Error ? err.message : String(err) };
        inboxProblem = true;
      }
    }
    result ??= { ok: false, kind: "permanent", error: "The email could not be built." };
    if (!result.ok && result.kind === "permanent" && INBOX_PROBLEM.test(result.error)) inboxProblem = true;

    if (!result.ok && inboxProblem) {
      // The inbox is broken, not the lead. Put the email back, switch the inbox off and tell the owner.
      // Every other lead on this inbox keeps its place instead of being stopped one by one.
      await updateSendJob(db, job.id, { state: "scheduled", error: result.error, scheduledAt: new Date(now + 10 * 60_000) });
      await updateMailbox(db, mailbox.id, { status: "error", statusReason: `Sending failed: ${result.error}`.slice(0, 300), lastError: result.error.slice(0, 300) });
      await audit(db, { actor: "system", action: "mailbox.error", entity: "mailbox", entityId: mailbox.id, detail: { error: result.error.slice(0, 300) } });
      await emitEvent(env, db, { type: "inbox_problem", inbox: mailbox.address, detail: result.error.slice(0, 300) });
      return { sent, nextAt: null, note: "inbox switched off after a sign-in or credentials error" };
    }

    if (result.ok) {
      await finalizeSent(db, job, mailbox, result, now, message?.text ?? job.bodyText);
      if (mailbox.lastError) await updateMailbox(db, mailbox.id, { lastError: null });
      await emitEvent(env, db, { type: "sent", to: job.toAddress, campaign: campaign.name, step: job.stepIndex + 1 });
      sent += 1;
      continue;
    }
    if (result.kind === "retryable" && job.attempts + 1 < MAX_ATTEMPTS) {
      await updateSendJob(db, job.id, { state: "scheduled", attempts: job.attempts + 1, error: result.error, scheduledAt: new Date(now + retryDelayMs(job.attempts + 1)) });
    } else if (result.kind === "unknown") {
      await updateSendJob(db, job.id, { state: "unknown", attempts: job.attempts + 1, error: result.error });
      await updateCampaignLead(db, campaignLead.id, { state: "paused", stopReason: "A send got no clear answer. Check whether it arrived." });
      await audit(db, { actor: "system", action: "send.unknown", entity: "send_job", entityId: job.id, detail: { error: result.error } });
    } else {
      await updateSendJob(db, job.id, { state: "failed", attempts: job.attempts + 1, error: result.error });
      await updateCampaignLead(db, campaignLead.id, { state: "stopped", stopReason: `Send failed: ${result.error}`.slice(0, 300) });
    }
    await updateMailbox(db, mailbox.id, { lastError: result.error.slice(0, 300) });
    // After any failure, rest at least a few minutes: a provider that is refusing must not be hit once a second.
    const next = await nextScheduledAt(db, mailboxId);
    return { sent, nextAt: next === null ? null : Math.max(next, now + FAILURE_REST_MS), note: "resting after a failed send" };
  }
  return { sent, nextAt: await nextScheduledAt(db, mailboxId) };
}

/**
 * A job left in "claimed" means the Worker stopped mid-send. Ask the provider
 * whether the email exists; if it cannot say, hand the question to the owner.
 */
export async function recoverStuck(env: Env, db: Database, now: number): Promise<number> {
  const stuck = await stuckClaimedJobs(db, now - STUCK_AFTER_MS);
  let recovered = 0;
  for (const job of stuck) {
    if (!(await claimStuckJob(db, job.id, job.updatedAt, now))) continue; // another run has it
    recovered += 1;
    const mailbox = await getMailbox(db, job.mailboxId);
    let found: boolean | null = null;
    try {
      if (mailbox) found = (await (await connectorFor(env, db, mailbox)).findSent?.(job.messageIdHeader)) ?? null;
    } catch {
      found = null;
    }
    if (found === true && mailbox) {
      await finalizeSent(db, job, mailbox, { providerId: null }, job.updatedAt.getTime(), job.bodyText);
    } else if (found === false) {
      await updateSendJobIf(db, job.id, ["claimed"], { state: "scheduled", attempts: job.attempts + 1, scheduledAt: new Date(now + 60_000) });
    } else {
      if (!(await updateSendJobIf(db, job.id, ["claimed"], { state: "unknown", error: "The send was interrupted and the provider cannot say whether it went out." }))) continue;
      await updateCampaignLead(db, job.campaignLeadId, { state: "paused", stopReason: "A send was interrupted. Check whether it arrived." });
      await audit(db, { actor: "system", action: "send.unknown", entity: "send_job", entityId: job.id, detail: { interrupted: true } });
    }
  }
  return recovered;
}

/** The owner's answer for a job whose result was unknown. */
export async function resolveUnknownJob(db: Database, jobId: string, outcome: "sent" | "not_sent", now: number): Promise<boolean> {
  const job = await getSendJob(db, jobId);
  if (!job || job.state !== "unknown") return false;
  const mailbox = await getMailbox(db, job.mailboxId);
  if (!mailbox) return false;
  // A reply, bounce or opt-out may have stopped the lead while this was open. Never undo that.
  const resumed = await reactivateIfPaused(db, job.campaignLeadId);
  if (outcome === "sent") {
    // Recorded either way (it did go out); finalizeSent only finishes or schedules an active lead.
    await finalizeSent(db, job, mailbox, { providerId: null }, job.updatedAt.getTime(), job.bodyText);
  } else if (resumed) {
    await updateSendJob(db, job.id, { state: "needs_approval", scheduledAt: new Date(now + 5 * 60_000), error: null });
  } else {
    await updateSendJob(db, job.id, { state: "cancelled", error: "Not sent, and the lead was stopped meanwhile." });
  }
  return true;
}

/** Switches off the losing versions of any step where one version has clearly won. Returns how many steps were decided. */
export async function runAbWinners(db: Database): Promise<number> {
  let decided = 0;
  for (const campaign of await listActiveCampaigns(db)) {
    for (const step of await getSequence(db, campaign.id)) {
      const live = step.variants.filter((v) => v.active && v.body.trim());
      if (live.length < 2) continue;
      const stats = await variantStats(db, step.id);
      const winner = pickWinner(live.map((v) => ({ id: v.id, sent: stats.find((s) => s.id === v.id)?.sent ?? 0, replied: stats.find((s) => s.id === v.id)?.replied ?? 0 })));
      if (!winner) continue;
      await deactivateVariants(db, live.filter((v) => v.id !== winner).map((v) => v.id));
      await audit(db, { actor: "system", action: "ab.winner", entity: "campaign", entityId: campaign.id, detail: { step: step.position + 1, winner: live.find((v) => v.id === winner)?.label } });
      decided += 1;
    }
  }
  return decided;
}
