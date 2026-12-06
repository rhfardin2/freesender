/** Campaigns, sequences, per-lead state and send jobs. Part of the store: the only code that touches these tables. */
import { and, asc, count, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { newId } from "../../core/ids";
import { newTrackCode } from "../../core/tracking/tokens";
import type { Database } from "./index";
import * as schema from "./schema";
import type { CampaignSchedule, GuardSnapshot } from "./schema";

export type CampaignRow = typeof schema.campaigns.$inferSelect;
export type StepRow = typeof schema.campaignSteps.$inferSelect;
export type VariantRow = typeof schema.stepVariants.$inferSelect;
export type CampaignLeadRow = typeof schema.campaignLeads.$inferSelect;
export type SendJobRow = typeof schema.sendJobs.$inferSelect;
export type StepWithVariants = StepRow & { variants: VariantRow[] };

/** Jobs that still occupy a slot or may still go out. */
export const OPEN_JOB_STATES = ["needs_approval", "blocked", "scheduled", "claimed", "unknown"];

// --- campaigns -------------------------------------------------------------

export async function createCampaign(db: Database, name: string, schedule: CampaignSchedule): Promise<CampaignRow> {
  const now = new Date();
  const row: CampaignRow = {
    id: newId("cmp"),
    name: name.trim().slice(0, 120) || "Untitled campaign",
    status: "draft",
    statusReason: null,
    approvalMode: "every_wave",
    schedule,
    startAt: null,
    dailyNewLeads: 50,
    stopOnReply: "domain",
    trackOpens: false,
    trackClicks: false,
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(schema.campaigns).values(row);
  const stepId = newId("stp");
  await db.insert(schema.campaignSteps).values({ id: stepId, campaignId: row.id, position: 0, delayDays: 0, threadMode: "new", noLink: false });
  await db.insert(schema.stepVariants).values({ id: newId("var"), stepId, campaignId: row.id, label: "A", subject: "", body: "", weight: 1, active: true });
  return row;
}

export async function getCampaign(db: Database, id: string): Promise<CampaignRow | null> {
  const [row] = await db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id));
  return row ?? null;
}

export async function updateCampaign(db: Database, id: string, patch: Partial<Omit<CampaignRow, "id" | "createdAt">>): Promise<void> {
  await db.update(schema.campaigns).set({ ...patch, updatedAt: new Date() }).where(eq(schema.campaigns.id, id));
}

/**
 * Archiving ends a campaign for good: queued emails are cancelled and leads
 * still in it are stopped, so they can join another campaign.
 */
export async function archiveCampaign(db: Database, id: string): Promise<{ cancelled: number; stopped: number }> {
  const now = Date.now();
  const cancelled = await db.run(sql`
    UPDATE send_jobs SET state = 'cancelled', error = 'The campaign was archived.', updated_at = ${now}
    WHERE campaign_id = ${id} AND state IN ('needs_approval', 'scheduled', 'blocked')`);
  const stopped = await db.run(sql`
    UPDATE campaign_leads SET state = 'stopped', stop_reason = 'The campaign was archived.', updated_at = ${now}
    WHERE campaign_id = ${id} AND state IN ('active', 'paused')`);
  await updateCampaign(db, id, { status: "archived", statusReason: null });
  return { cancelled: cancelled.meta.changes ?? 0, stopped: stopped.meta.changes ?? 0 };
}

export async function listActiveCampaigns(db: Database): Promise<CampaignRow[]> {
  return db.select().from(schema.campaigns).where(eq(schema.campaigns.status, "active"));
}

export async function listCampaigns(db: Database) {
  const rows = await db.select().from(schema.campaigns).orderBy(desc(schema.campaigns.createdAt));
  const leadCounts = await db
    .select({ campaignId: schema.campaignLeads.campaignId, state: schema.campaignLeads.state, n: count() })
    .from(schema.campaignLeads)
    .groupBy(schema.campaignLeads.campaignId, schema.campaignLeads.state);
  const jobCounts = await db
    .select({ campaignId: schema.sendJobs.campaignId, state: schema.sendJobs.state, n: count() })
    .from(schema.sendJobs)
    .groupBy(schema.sendJobs.campaignId, schema.sendJobs.state);
  // Outcomes from the ledger: people who answered with interest, and campaign emails that bounced.
  const outcomes = await db.all<{ campaign_id: string; positive: number; bounced: number }>(sql`
    SELECT campaign_id,
      count(DISTINCT CASE WHEN direction = 'in' AND kind = 'reply' AND category IN ('interested', 'meeting_booked') THEN from_address END) AS positive,
      sum(CASE WHEN direction = 'out' AND kind = 'campaign' AND delivery_status IN ('bounced_hard', 'bounced_soft', 'rejected') THEN 1 ELSE 0 END) AS bounced
    FROM messages WHERE campaign_id IS NOT NULL GROUP BY campaign_id
  `);
  const byCampaign = new Map(outcomes.map((o) => [o.campaign_id, o]));
  return rows.map((c) => ({
    ...c,
    leads: Object.fromEntries(leadCounts.filter((l) => l.campaignId === c.id).map((l) => [l.state, l.n])),
    jobs: Object.fromEntries(jobCounts.filter((j) => j.campaignId === c.id).map((j) => [j.state, j.n])),
    positive: Number(byCampaign.get(c.id)?.positive ?? 0),
    bounced: Number(byCampaign.get(c.id)?.bounced ?? 0),
  }));
}

export async function campaignStats(db: Database, campaignId: string) {
  const leads = await db
    .select({ state: schema.campaignLeads.state, n: count() })
    .from(schema.campaignLeads)
    .where(eq(schema.campaignLeads.campaignId, campaignId))
    .groupBy(schema.campaignLeads.state);
  const jobs = await db
    .select({ state: schema.sendJobs.state, n: count() })
    .from(schema.sendJobs)
    .where(eq(schema.sendJobs.campaignId, campaignId))
    .groupBy(schema.sendJobs.state);
  const delivery = await db
    .select({ status: schema.messages.deliveryStatus, n: count() })
    .from(schema.messages)
    .where(and(eq(schema.messages.campaignId, campaignId), eq(schema.messages.direction, "out"), eq(schema.messages.status, "sent")))
    .groupBy(schema.messages.deliveryStatus);
  return {
    leads: Object.fromEntries(leads.map((l) => [l.state, l.n])) as Record<string, number>,
    jobs: Object.fromEntries(jobs.map((j) => [j.state, j.n])) as Record<string, number>,
    delivery: Object.fromEntries(delivery.map((d) => [d.status ?? "none", d.n])) as Record<string, number>,
  };
}

// --- sequence --------------------------------------------------------------

export async function getSequence(db: Database, campaignId: string): Promise<StepWithVariants[]> {
  const steps = await db.select().from(schema.campaignSteps).where(eq(schema.campaignSteps.campaignId, campaignId)).orderBy(asc(schema.campaignSteps.position));
  const variants = await db.select().from(schema.stepVariants).where(eq(schema.stepVariants.campaignId, campaignId)).orderBy(asc(schema.stepVariants.label));
  return steps.map((step) => ({ ...step, variants: variants.filter((v) => v.stepId === step.id) }));
}

export type StepInput = {
  delayDays: number;
  threadMode: "reply" | "new";
  noLink: boolean;
  variants: { label: string; subject: string; body: string; weight: number; active: boolean }[];
};

/**
 * Saves the whole sequence. Steps keep their id by position, so emails already
 * sent stay linked to the right step. A step that has been sent cannot be removed.
 */
export async function saveSequence(db: Database, campaignId: string, steps: StepInput[]): Promise<{ ok: true } | { ok: false; error: string }> {
  const existing = await getSequence(db, campaignId);
  if (steps.length < existing.length) {
    const removed = existing.slice(steps.length).map((s) => s.id);
    const [used] = await db.select({ n: count() }).from(schema.sendJobs).where(inArray(schema.sendJobs.stepId, removed));
    if ((used?.n ?? 0) > 0) return { ok: false, error: "A step that already has emails queued or sent cannot be removed. Empty its variants or pause the campaign instead." };
    await db.delete(schema.stepVariants).where(inArray(schema.stepVariants.stepId, removed));
    await db.delete(schema.campaignSteps).where(inArray(schema.campaignSteps.id, removed));
  }
  for (const [position, input] of steps.entries()) {
    const current = existing[position];
    const stepId = current?.id ?? newId("stp");
    const values = { delayDays: position === 0 ? 0 : input.delayDays, threadMode: position === 0 ? "new" : input.threadMode, noLink: input.noLink };
    if (current) await db.update(schema.campaignSteps).set(values).where(eq(schema.campaignSteps.id, stepId));
    else await db.insert(schema.campaignSteps).values({ id: stepId, campaignId, position, ...values });

    const oldVariants = current?.variants ?? [];
    const keep = new Set<string>();
    for (const variant of input.variants) {
      const label = variant.label.trim().slice(0, 8) || "A";
      const old = oldVariants.find((v) => v.label === label && !keep.has(v.id));
      const data = { label, subject: variant.subject, body: variant.body, weight: variant.weight, active: variant.active };
      if (old) {
        keep.add(old.id);
        await db.update(schema.stepVariants).set(data).where(eq(schema.stepVariants.id, old.id));
      } else {
        const id = newId("var");
        keep.add(id);
        await db.insert(schema.stepVariants).values({ id, stepId, campaignId, ...data });
      }
    }
    const drop = oldVariants.filter((v) => !keep.has(v.id)).map((v) => v.id);
    if (drop.length) await db.delete(schema.stepVariants).where(inArray(schema.stepVariants.id, drop));
  }
  await db.update(schema.campaigns).set({ updatedAt: new Date() }).where(eq(schema.campaigns.id, campaignId));
  return { ok: true };
}

// --- inboxes of a campaign -------------------------------------------------

/** Sets the inboxes a campaign sends from. Seed inboxes (placement tests) and retired ones are left out. Returns how many were kept. */
export async function setCampaignMailboxes(db: Database, campaignId: string, mailboxIds: string[]): Promise<number> {
  const unique = JSON.stringify([...new Set(mailboxIds)]);
  await db.delete(schema.campaignMailboxes).where(eq(schema.campaignMailboxes.campaignId, campaignId));
  // One statement with json_each: 2 bound parameters however many inboxes, so it cannot hit D1's limit of 100.
  const result = await db.run(sql`
    INSERT INTO campaign_mailboxes (campaign_id, mailbox_id)
    SELECT ${campaignId}, m.id FROM mailboxes m
    WHERE m.id IN (SELECT value FROM json_each(${unique})) AND m.is_seed = 0 AND m.status <> 'retired'
  `);
  return result.meta.changes ?? 0;
}

export async function getCampaignMailboxes(db: Database, campaignId: string) {
  const rows = await db
    .select({ mailbox: schema.mailboxes })
    .from(schema.campaignMailboxes)
    .innerJoin(schema.mailboxes, eq(schema.campaignMailboxes.mailboxId, schema.mailboxes.id))
    // Seed inboxes only receive placement tests; one ticked before this rule existed must still never send cold email.
    .where(and(eq(schema.campaignMailboxes.campaignId, campaignId), eq(schema.mailboxes.isSeed, false)));
  return rows.map((r) => r.mailbox);
}

// --- leads of a campaign ---------------------------------------------------

export type AddLeadsResult = { added: number; alreadyInCampaign: number; invalid: number; suppressed: number; alreadyEmailed: number; inOtherCampaign: number; risky: number };

/**
 * Enrols leads. Left out: addresses that failed the check (and, unless
 * allowed, risky ones such as catch-all domains), anyone on the
 * do-not-contact list (address or whole domain), anyone already in this
 * campaign or still in the middle of another one and, unless allowed,
 * anyone who has ever been emailed before.
 */
export async function addLeadsToCampaign(
  db: Database,
  campaignId: string,
  filter: { listId?: string; leadIds?: string[] },
  opts: { includeAlreadyEmailed: boolean; includeUnchecked: boolean; includeRisky?: boolean; now?: number },
): Promise<AddLeadsResult> {
  const now = opts.now ?? Date.now();
  const scope = filter.leadIds?.length
    ? sql`l.id IN (SELECT value FROM json_each(${JSON.stringify(filter.leadIds.slice(0, 5000))}))`
    : filter.listId
      ? sql`l.id IN (SELECT lead_id FROM lead_list_members WHERE list_id = ${filter.listId})`
      : sql`0`;
  const suppressed = sql`EXISTS (SELECT 1 FROM suppressions s WHERE (s.kind = 'email' AND s.value = l.email) OR (s.kind = 'domain' AND s.value = substr(l.email, instr(l.email, '@') + 1)))`;
  // A hello from the address check is not "emailed": it is a shadow (owner, 2026-12-02).
  const emailed = sql`EXISTS (SELECT 1 FROM messages m WHERE m.direction = 'out' AND m.status = 'sent' AND m.kind <> 'probe' AND m.to_address = l.email)`;
  const inCampaign = sql`EXISTS (SELECT 1 FROM campaign_leads cl WHERE cl.campaign_id = ${campaignId} AND cl.lead_id = l.id)`;
  const badAddress = opts.includeUnchecked ? sql`l.verification = 'invalid'` : sql`l.verification IN ('invalid', 'unchecked')`;
  const risky = sql`(${opts.includeRisky ? 0 : 1} = 1 AND l.verification = 'risky')`;
  // Two campaigns at once would send the same person two first emails.
  const elsewhere = sql`EXISTS (SELECT 1 FROM campaign_leads o WHERE o.lead_id = l.id AND o.campaign_id <> ${campaignId} AND o.state IN ('active', 'paused'))`;

  const tally = await db.all<{ total: number; in_campaign: number; invalid: number; risky: number; suppressed: number; elsewhere: number; emailed: number }>(sql`
    SELECT
      count(*) AS total,
      sum(CASE WHEN ${inCampaign} THEN 1 ELSE 0 END) AS in_campaign,
      sum(CASE WHEN NOT ${inCampaign} AND ${badAddress} THEN 1 ELSE 0 END) AS invalid,
      sum(CASE WHEN NOT ${inCampaign} AND NOT ${badAddress} AND ${risky} THEN 1 ELSE 0 END) AS risky,
      sum(CASE WHEN NOT ${inCampaign} AND NOT ${badAddress} AND NOT ${risky} AND ${suppressed} THEN 1 ELSE 0 END) AS suppressed,
      sum(CASE WHEN NOT ${inCampaign} AND NOT ${badAddress} AND NOT ${risky} AND NOT ${suppressed} AND ${elsewhere} THEN 1 ELSE 0 END) AS elsewhere,
      sum(CASE WHEN NOT ${inCampaign} AND NOT ${badAddress} AND NOT ${risky} AND NOT ${suppressed} AND NOT ${elsewhere} AND ${emailed} THEN 1 ELSE 0 END) AS emailed
    FROM leads l WHERE ${scope}
  `);
  const t = tally[0] ?? { total: 0, in_campaign: 0, invalid: 0, risky: 0, suppressed: 0, elsewhere: 0, emailed: 0 };
  const result = await db.run(sql`
    INSERT OR IGNORE INTO campaign_leads (id, campaign_id, lead_id, state, steps_sent, next_due_at, added_at, updated_at)
    SELECT 'cl_' || lower(hex(randomblob(10))), ${campaignId}, l.id, 'active', 0, ${now}, ${now}, ${now}
    FROM leads l
    WHERE ${scope} AND NOT ${inCampaign} AND NOT ${badAddress} AND NOT ${risky} AND NOT ${suppressed} AND NOT ${elsewhere}
      AND (${opts.includeAlreadyEmailed ? 1 : 0} = 1 OR NOT ${emailed})
  `);
  return {
    added: result.meta.changes ?? 0,
    alreadyInCampaign: t.in_campaign ?? 0,
    invalid: t.invalid ?? 0,
    risky: t.risky ?? 0,
    suppressed: t.suppressed ?? 0,
    inOtherCampaign: t.elsewhere ?? 0,
    alreadyEmailed: opts.includeAlreadyEmailed ? 0 : (t.emailed ?? 0),
  };
}

export async function listCampaignLeads(db: Database, campaignId: string, opts: { state?: string; search?: string; limit?: number; offset?: number } = {}) {
  const search = opts.search?.trim().toLowerCase().replace(/[%_\\]/g, "");
  const where = and(
    eq(schema.campaignLeads.campaignId, campaignId),
    opts.state ? eq(schema.campaignLeads.state, opts.state) : undefined,
    search
      ? sql`${schema.campaignLeads.leadId} IN (SELECT id FROM leads WHERE email LIKE ${`%${search}%`} OR lower(company) LIKE ${`%${search}%`} OR lower(first_name) LIKE ${`%${search}%`})`
      : undefined,
  );
  const rows = await db
    .select({
      id: schema.campaignLeads.id,
      leadId: schema.campaignLeads.leadId,
      email: schema.leads.email,
      firstName: schema.leads.firstName,
      company: schema.leads.company,
      state: schema.campaignLeads.state,
      stopReason: schema.campaignLeads.stopReason,
      stepsSent: schema.campaignLeads.stepsSent,
      nextDueAt: schema.campaignLeads.nextDueAt,
      resumable: sql<number>`(${schema.campaignLeads.state} = 'paused' OR (${schema.campaignLeads.state} = 'stopped' AND ${schema.campaignLeads.stopReason} IN (SELECT value FROM json_each(${JSON.stringify(OWNER_STOP_REASONS)}))))`,
    })
    .from(schema.campaignLeads)
    .innerJoin(schema.leads, eq(schema.campaignLeads.leadId, schema.leads.id))
    .where(where)
    .orderBy(asc(schema.leads.email))
    .limit(Math.min(Math.max(opts.limit ?? 50, 1), 200))
    .offset(Math.max(opts.offset ?? 0, 0));
  const [total] = await db.select({ n: count() }).from(schema.campaignLeads).where(where);
  return { leads: rows.map((r) => ({ ...r, resumable: Boolean(r.resumable) })), total: total?.n ?? 0 };
}

/** Why a lead was stopped by the owner's own hand. Only these (and an on-hold lead) can be resumed. */
export const OWNER_STOP = "Stopped by you.";
export const OWNER_STOP_REASONS = [OWNER_STOP, "Cancelled by you."];

/** Stops one lead in one campaign and cancels whatever of theirs is waiting. A job already taken for sending is left alone. */
export async function stopCampaignLead(db: Database, id: string, reason = OWNER_STOP): Promise<boolean> {
  const now = Date.now();
  const result = await db.run(sql`
    UPDATE campaign_leads SET state = 'stopped', stop_reason = ${reason}, updated_at = ${now}
    WHERE id = ${id} AND state IN ('active', 'paused')
  `);
  if ((result.meta.changes ?? 0) === 0) return false;
  await db.run(sql`
    UPDATE send_jobs SET state = 'cancelled', error = ${reason}, updated_at = ${now}
    WHERE campaign_lead_id = ${id} AND state IN ('needs_approval', 'blocked', 'scheduled')
  `);
  return true;
}

export type ResumeRefusal = "not_resumable" | "suppressed" | "answered" | "elsewhere" | "step_failed";

/**
 * Puts an on-hold lead, or one the owner stopped, back in the sequence. Refused when
 * the person has since answered, bounced or opted out, or is active in another
 * campaign. A cancelled email for the next step (never sent) is removed so the
 * planner can place that step again; a failed one is not, because it may have been
 * half-sent.
 */
export async function resumeCampaignLead(db: Database, id: string, now = Date.now()): Promise<{ ok: true } | { ok: false; why: ResumeRefusal }> {
  const [row] = await db.all<{ state: string; stop_reason: string | null; steps_sent: number; lead_id: string; email: string; added_at: number; campaign_id: string }>(sql`
    SELECT cl.state, cl.stop_reason, cl.steps_sent, cl.lead_id, l.email, cl.added_at, cl.campaign_id
    FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE cl.id = ${id}
  `);
  if (!row) return { ok: false, why: "not_resumable" };
  const ownerStopped = row.state === "stopped" && OWNER_STOP_REASONS.includes(row.stop_reason ?? "");
  if (row.state !== "paused" && !ownerStopped) return { ok: false, why: "not_resumable" };
  const domain = row.email.slice(row.email.indexOf("@") + 1);
  const [blockers] = await db.all<{ suppressed: number; answered: number; elsewhere: number; failed: number }>(sql`
    SELECT
      EXISTS (SELECT 1 FROM suppressions s WHERE (s.kind = 'email' AND s.value = ${row.email}) OR (s.kind = 'domain' AND s.value = ${domain})) AS suppressed,
      EXISTS (SELECT 1 FROM messages m WHERE m.direction = 'in' AND m.kind IN ('reply', 'bounce') AND m.from_address = ${row.email} AND m.at >= ${row.added_at}) AS answered,
      EXISTS (SELECT 1 FROM campaign_leads o WHERE o.lead_id = ${row.lead_id} AND o.campaign_id <> ${row.campaign_id} AND o.state IN ('active', 'paused')) AS elsewhere,
      EXISTS (SELECT 1 FROM send_jobs j WHERE j.campaign_lead_id = ${id} AND j.step_index = ${row.steps_sent} AND j.state NOT IN ('cancelled')) AS failed
  `);
  if (blockers?.suppressed) return { ok: false, why: "suppressed" };
  if (blockers?.answered) return { ok: false, why: "answered" };
  if (blockers?.elsewhere) return { ok: false, why: "elsewhere" };
  if (ownerStopped && blockers?.failed) return { ok: false, why: "step_failed" };
  const moved = await db.run(sql`
    UPDATE campaign_leads SET state = 'active', stop_reason = NULL, next_due_at = max(next_due_at, ${now}), updated_at = ${now}
    WHERE id = ${id} AND state = ${row.state} AND coalesce(stop_reason, '') = ${row.stop_reason ?? ""}
  `);
  if ((moved.meta.changes ?? 0) === 0) return { ok: false, why: "not_resumable" };
  await db.run(sql`
    DELETE FROM send_jobs
    WHERE campaign_lead_id = ${id} AND step_index = ${row.steps_sent} AND state = 'cancelled' AND message_row_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = send_jobs.id)
  `);
  return { ok: true };
}

/**
 * Campaign emails per inbox in 15-minute buckets (fine enough for zones like +05:45),
 * so the caller can group them by day in any time zone.
 */
export async function jobBuckets(db: Database, from: number, to: number) {
  const rows = await db.all<{ mailbox_id: string; bucket: number; state: string; n: number }>(sql`
    SELECT mailbox_id, (scheduled_at / 900000) AS bucket, state, count(*) AS n
    FROM send_jobs
    WHERE state IN ('needs_approval', 'scheduled', 'claimed', 'sent') AND scheduled_at >= ${from} AND scheduled_at < ${to}
    GROUP BY mailbox_id, bucket, state
  `);
  return rows.map((r) => ({ mailboxId: r.mailbox_id, at: Number(r.bucket) * 900_000, state: r.state, n: Number(r.n) }));
}

/** One row per lead in a campaign, for a spreadsheet. */
export async function campaignLeadsExport(db: Database, campaignId: string, limit = 50_000) {
  return db.all<Record<string, string | number | null>>(sql`
    SELECT l.email, l.first_name, l.last_name, l.company, l.website, l.country, cl.state, cl.stop_reason, cl.steps_sent,
      (SELECT max(m.at) FROM messages m WHERE m.campaign_lead_id = cl.id AND m.direction = 'out' AND m.status = 'sent') AS last_sent_at,
      (SELECT m.at FROM messages m WHERE m.direction = 'in' AND m.kind = 'reply' AND m.campaign_id = cl.campaign_id AND m.lead_id = cl.lead_id ORDER BY m.at DESC LIMIT 1) AS replied_at,
      (SELECT m.category FROM messages m WHERE m.direction = 'in' AND m.kind = 'reply' AND m.campaign_id = cl.campaign_id AND m.lead_id = cl.lead_id ORDER BY m.at DESC LIMIT 1) AS reply_category,
      EXISTS (SELECT 1 FROM events e JOIN send_jobs j ON j.id = e.job_id WHERE j.campaign_lead_id = cl.id AND e.type IN ('click', 'visit') AND e.automated = 0) AS clicked
    FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id
    WHERE cl.campaign_id = ${campaignId}
    ORDER BY l.email
    LIMIT ${limit}
  `);
}

export async function getCampaignLead(db: Database, id: string): Promise<CampaignLeadRow | null> {
  const [row] = await db.select().from(schema.campaignLeads).where(eq(schema.campaignLeads.id, id));
  return row ?? null;
}

export async function updateCampaignLead(db: Database, id: string, patch: Partial<Omit<CampaignLeadRow, "id" | "campaignId" | "leadId" | "addedAt">>): Promise<void> {
  await db.update(schema.campaignLeads).set({ ...patch, updatedAt: new Date() }).where(eq(schema.campaignLeads.id, id));
}

/** Active leads whose next step is due inside the horizon and that have no job waiting already. */
/**
 * `probeClearedBefore`: with the address check on, a lead gets its first email only when its own website
 * lists the address or its hello went out before this time (see src/core/leads/probe.ts).
 */
export async function dueCampaignLeads(db: Database, campaignId: string, until: number, limit: number, probeClearedBefore: number | null = null) {
  return db.all<{
    id: string;
    lead_id: string;
    steps_sent: number;
    next_due_at: number;
    mailbox_id: string | null;
    email: string;
    timezone: string | null;
    country: string;
    provider: string;
    verification: string;
  }>(sql`
    SELECT cl.id, cl.lead_id, cl.steps_sent, cl.next_due_at, cl.mailbox_id, l.email, l.timezone, l.country, l.provider, l.verification
    FROM campaign_leads cl
    JOIN leads l ON l.id = cl.lead_id
    WHERE cl.campaign_id = ${campaignId} AND cl.state = 'active' AND cl.next_due_at <= ${until}
      AND (${probeClearedBefore} IS NULL OR cl.steps_sent > 0
        OR (l.probed_at IS NOT NULL AND l.probed_at <= ${probeClearedBefore}))
      -- A follow-up pinned to an inbox that is off, or no longer in the campaign, cannot be placed. Leave it out,
      -- or those leads would fill every batch and starve the rest of the campaign.
      AND (cl.mailbox_id IS NULL OR EXISTS (
        SELECT 1 FROM campaign_mailboxes cm JOIN mailboxes b ON b.id = cm.mailbox_id
        WHERE cm.campaign_id = cl.campaign_id AND cm.mailbox_id = cl.mailbox_id AND b.status = 'active'
      ))
      AND NOT EXISTS (
        SELECT 1 FROM send_jobs j
        WHERE j.campaign_lead_id = cl.id
          AND (j.state IN ('needs_approval', 'blocked', 'scheduled', 'claimed', 'unknown') OR j.step_index = cl.steps_sent)
      )
    ORDER BY cl.steps_sent DESC, cl.next_due_at ASC
    LIMIT ${limit}
  `);
}

/**
 * A lead whose current step already has a cancelled or failed job can never get
 * that step again (one job per lead per step). Left active, it would sit in
 * the planner's way for ever, so it is stopped with the reason.
 */
export async function stopLeadsWithDeadStep(db: Database, campaignId: string): Promise<number> {
  const now = Date.now();
  const result = await db.run(sql`
    UPDATE campaign_leads SET state = 'stopped', updated_at = ${now},
      stop_reason = coalesce((
        SELECT j.error FROM send_jobs j WHERE j.campaign_lead_id = campaign_leads.id AND j.step_index = campaign_leads.steps_sent
      ), 'Its next email was cancelled.')
    WHERE campaign_id = ${campaignId} AND state = 'active'
      AND EXISTS (
        SELECT 1 FROM send_jobs j
        WHERE j.campaign_lead_id = campaign_leads.id AND j.step_index = campaign_leads.steps_sent AND j.state IN ('cancelled', 'failed')
      )
  `);
  return result.meta.changes ?? 0;
}

export async function countLeadsLeft(db: Database, campaignId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(schema.campaignLeads)
    .where(and(eq(schema.campaignLeads.campaignId, campaignId), inArray(schema.campaignLeads.state, ["active", "paused"])));
  return row?.n ?? 0;
}

/** True when a campaign that can still run sends leads into this one through a follow-up path. */
export async function isLiveTriggerTarget(db: Database, campaignId: string): Promise<boolean> {
  const row = await db.get<{ n: number }>(sql`
    SELECT count(*) AS n FROM campaign_triggers t JOIN campaigns c ON c.id = t.campaign_id
    WHERE t.target_campaign_id = ${campaignId} AND c.id <> ${campaignId} AND c.status IN ('draft', 'active', 'paused')`);
  return (row?.n ?? 0) > 0;
}

/** Stops every active sequence for an address (or a whole company domain) and cancels what is queued. */
export async function stopSequencesFor(
  db: Database,
  target: { email: string } | { domain: string; exceptWebmail: true },
  state: "replied" | "bounced" | "unsubscribed" | "stopped",
  reason: string,
  onlyCampaignIds?: string[],
): Promise<number> {
  const match = "email" in target ? sql`l.email = ${target.email.toLowerCase()}` : sql`substr(l.email, instr(l.email, '@') + 1) = ${target.domain.toLowerCase()}`;
  const campaignScope = onlyCampaignIds?.length ? sql`AND cl.campaign_id IN (SELECT value FROM json_each(${JSON.stringify(onlyCampaignIds)}))` : sql``;
  const rows = await db.all<{ id: string }>(sql`
    SELECT cl.id FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id
    WHERE ${match} AND cl.state IN ('active', 'paused') ${campaignScope}
  `);
  if (rows.length === 0) return 0;
  const ids = JSON.stringify(rows.map((r) => r.id));
  const now = Date.now();
  await db.run(sql`UPDATE campaign_leads SET state = ${state}, stop_reason = ${reason}, updated_at = ${now} WHERE id IN (SELECT value FROM json_each(${ids}))`);
  await db.run(sql`
    UPDATE send_jobs SET state = 'cancelled', error = ${reason}, updated_at = ${now}
    WHERE campaign_lead_id IN (SELECT value FROM json_each(${ids})) AND state IN ('needs_approval', 'blocked', 'scheduled')
  `);
  return rows.length;
}

// --- send jobs -------------------------------------------------------------

export type NewSendJob = Omit<SendJobRow, "id" | "createdAt" | "updatedAt" | "attempts" | "error" | "messageRowId" | "trackCode">;

/** False when a job for this lead and step already exists. */
export async function insertSendJob(db: Database, job: NewSendJob): Promise<boolean> {
  const now = new Date();
  const result = await db
    .insert(schema.sendJobs)
    .values({ ...job, id: newId("job"), attempts: 0, error: null, messageRowId: null, trackCode: newTrackCode(), createdAt: now, updatedAt: now })
    .onConflictDoNothing()
    .returning({ id: schema.sendJobs.id });
  return result.length > 0;
}

export async function getSendJob(db: Database, id: string): Promise<SendJobRow | null> {
  const [row] = await db.select().from(schema.sendJobs).where(eq(schema.sendJobs.id, id));
  return row ?? null;
}

export async function updateSendJob(db: Database, id: string, patch: Partial<Omit<SendJobRow, "id" | "createdAt">>): Promise<void> {
  await db.update(schema.sendJobs).set({ ...patch, updatedAt: new Date() }).where(eq(schema.sendJobs.id, id));
}

/** Updates a job only while it is still in one of `states`. False when it has moved on (approved, sent, cancelled) meanwhile. */
export async function updateSendJobIf(db: Database, id: string, states: string[], patch: Partial<Omit<SendJobRow, "id" | "createdAt">>): Promise<boolean> {
  const result = await db
    .update(schema.sendJobs)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(schema.sendJobs.id, id), inArray(schema.sendJobs.state, states)))
    .returning({ id: schema.sendJobs.id });
  return result.length > 0;
}

/** Booked send times per inbox, for capacity planning. Counts every campaign. */
export async function mailboxLoad(db: Database, mailboxIds: string[], from: number, to: number) {
  if (mailboxIds.length === 0) return [];
  return db.all<{ mailbox_id: string; scheduled_at: number }>(sql`
    SELECT mailbox_id, scheduled_at
    FROM send_jobs
    WHERE mailbox_id IN (SELECT value FROM json_each(${JSON.stringify(mailboxIds)}))
      AND state IN ('needs_approval', 'scheduled', 'claimed', 'sent', 'unknown')
      AND scheduled_at BETWEEN ${from} AND ${to}
    ORDER BY scheduled_at
  `);
}

export async function newLeadJobsByDay(db: Database, campaignId: string, fromDate: string) {
  return db.all<{ wave_date: string; n: number }>(sql`
    SELECT wave_date, count(*) AS n FROM send_jobs
    WHERE campaign_id = ${campaignId} AND step_index = 0 AND wave_date >= ${fromDate} AND state NOT IN ('cancelled', 'failed', 'blocked')
    GROUP BY wave_date
  `);
}

export async function nextDueJob(db: Database, mailboxId: string, now: number): Promise<SendJobRow | null> {
  const [row] = await db
    .select()
    .from(schema.sendJobs)
    .where(and(eq(schema.sendJobs.mailboxId, mailboxId), eq(schema.sendJobs.state, "scheduled"), lte(schema.sendJobs.scheduledAt, new Date(now))))
    .orderBy(asc(schema.sendJobs.scheduledAt))
    .limit(1);
  return row ?? null;
}

export async function nextScheduledAt(db: Database, mailboxId: string): Promise<number | null> {
  const [row] = await db
    .select({ at: schema.sendJobs.scheduledAt })
    .from(schema.sendJobs)
    .where(and(eq(schema.sendJobs.mailboxId, mailboxId), eq(schema.sendJobs.state, "scheduled")))
    .orderBy(asc(schema.sendJobs.scheduledAt))
    .limit(1);
  return row ? row.at.getTime() : null;
}

/**
 * Takes the inbox's send lock until `until`. Only one caller can hold it, so the
 * gap and daily-cap checks cannot be raced by a second timer or the cron.
 */
export async function takeSendLease(db: Database, mailboxId: string, now: number, until: number): Promise<boolean> {
  const result = await db.run(sql`
    UPDATE mailboxes SET send_lease_until = ${until}
    WHERE id = ${mailboxId} AND (send_lease_until IS NULL OR send_lease_until <= ${now})
  `);
  return (result.meta.changes ?? 0) > 0;
}

export async function releaseSendLease(db: Database, mailboxId: string, until: number): Promise<void> {
  await db.run(sql`UPDATE mailboxes SET send_lease_until = NULL WHERE id = ${mailboxId} AND send_lease_until = ${until}`);
}

/** Lead back to active after an unknown send was answered, only if nothing else (a reply, an opt-out) has stopped it meanwhile. */
export async function reactivateIfPaused(db: Database, campaignLeadId: string): Promise<boolean> {
  const result = await db.run(sql`
    UPDATE campaign_leads SET state = 'active', stop_reason = NULL, updated_at = ${Date.now()}
    WHERE id = ${campaignLeadId} AND state = 'paused'
  `);
  return (result.meta.changes ?? 0) > 0;
}

/** Takes the job for sending. Only one caller can win; everyone else gets false. */
export async function claimJob(db: Database, id: string): Promise<boolean> {
  const result = await db
    .update(schema.sendJobs)
    .set({ state: "claimed", updatedAt: new Date() })
    .where(and(eq(schema.sendJobs.id, id), eq(schema.sendJobs.state, "scheduled")))
    .returning({ id: schema.sendJobs.id });
  return result.length > 0;
}

export async function mailboxesWithDueJobs(db: Database, until: number): Promise<string[]> {
  const rows = await db
    .selectDistinct({ mailboxId: schema.sendJobs.mailboxId })
    .from(schema.sendJobs)
    .where(and(eq(schema.sendJobs.state, "scheduled"), lte(schema.sendJobs.scheduledAt, new Date(until))));
  return rows.map((r) => r.mailboxId);
}

export async function stuckClaimedJobs(db: Database, olderThan: number): Promise<SendJobRow[]> {
  return db
    .select()
    .from(schema.sendJobs)
    .where(and(eq(schema.sendJobs.state, "claimed"), lte(schema.sendJobs.updatedAt, new Date(olderThan))))
    .limit(50);
}

/**
 * Takes a stuck job for recovery: only one run may look it up and decide, so a
 * slow provider search in one run can never re-queue an email another run has
 * already found and recorded. The claim moves `updated_at`, so the job does not
 * look stuck again until a whole stuck period has passed.
 */
export async function claimStuckJob(db: Database, id: string, seenUpdatedAt: Date, now: number): Promise<boolean> {
  const result = await db
    .update(schema.sendJobs)
    .set({ updatedAt: new Date(now) })
    .where(and(eq(schema.sendJobs.id, id), eq(schema.sendJobs.state, "claimed"), eq(schema.sendJobs.updatedAt, seenUpdatedAt)))
    .returning({ id: schema.sendJobs.id });
  return result.length > 0;
}

/**
 * When this inbox last sent anything, how many it sent in the last 24 hours,
 * and how many campaign emails it sent on this UTC day: the number the daily
 * cap is checked against, counted the same way the planner books it.
 */
export async function mailboxSendActivity(db: Database, mailboxId: string, now: number) {
  const dayStart = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`);
  const [row] = await db
    .select({
      // Hellos do not count toward any cap; the gap since the inbox's last email (any kind) still applies.
      n: sql<number>`sum(CASE WHEN ${schema.messages.kind} <> 'probe' THEN 1 ELSE 0 END)`,
      last: sql<number | null>`max(${schema.messages.at})`,
      today: sql<number>`sum(CASE WHEN ${schema.messages.kind} = 'campaign' AND ${schema.messages.at} >= ${dayStart} THEN 1 ELSE 0 END)`,
    })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.mailboxId, mailboxId),
        eq(schema.messages.direction, "out"),
        eq(schema.messages.status, "sent"),
        gte(schema.messages.at, new Date(now - 24 * 60 * 60 * 1000)),
      ),
    );
  return { sent24h: Number(row?.n ?? 0), campaignToday: Number(row?.today ?? 0), lastSentAt: row?.last ?? null };
}

/**
 * Campaign emails sent in the last 24 hours from any inbox on one sending
 * domain, and to one recipient domain. Used for the per-domain daily caps.
 */
export async function domainSendCounts(db: Database, args: { sendingDomainId: string; recipientDomain: string | null }, now: number) {
  const since = now - 24 * 60 * 60 * 1000;
  const [row] = await db.all<{ fromDomain: number; toDomain: number }>(sql`
    SELECT
      (SELECT count(*) FROM messages m JOIN mailboxes b ON b.id = m.mailbox_id
        WHERE b.domain_id = ${args.sendingDomainId} AND m.direction = 'out' AND m.kind = 'campaign' AND m.status = 'sent' AND m.at >= ${since}) AS fromDomain,
      (SELECT count(*) FROM messages m
        WHERE ${args.recipientDomain} IS NOT NULL AND m.direction = 'out' AND m.kind = 'campaign' AND m.status = 'sent' AND m.at >= ${since}
          AND m.to_address LIKE '%@' || ${args.recipientDomain ?? ""}) AS toDomain
  `);
  return { fromDomain: Number(row?.fromDomain ?? 0), toDomain: Number(row?.toDomain ?? 0) };
}

export type QueueFilter = { campaignId?: string; states: string[]; limit?: number };

export async function listJobs(db: Database, filter: QueueFilter) {
  return db
    .select({
      id: schema.sendJobs.id,
      campaignId: schema.sendJobs.campaignId,
      state: schema.sendJobs.state,
      stepIndex: schema.sendJobs.stepIndex,
      scheduledAt: schema.sendJobs.scheduledAt,
      waveDate: schema.sendJobs.waveDate,
      toAddress: schema.sendJobs.toAddress,
      subject: schema.sendJobs.subject,
      bodyText: schema.sendJobs.bodyText,
      guard: schema.sendJobs.guard,
      error: schema.sendJobs.error,
      updatedAt: schema.sendJobs.updatedAt,
      mailbox: schema.mailboxes.address,
    })
    .from(schema.sendJobs)
    .innerJoin(schema.mailboxes, eq(schema.sendJobs.mailboxId, schema.mailboxes.id))
    .where(and(filter.campaignId ? eq(schema.sendJobs.campaignId, filter.campaignId) : undefined, inArray(schema.sendJobs.state, filter.states)))
    .orderBy(asc(schema.sendJobs.scheduledAt))
    .limit(Math.min(Math.max(filter.limit ?? 200, 1), 500));
}

/** Approves waiting jobs: all of a campaign's, one wave date, or chosen ids. Returns how many moved. */
export async function approveJobs(db: Database, campaignId: string, pick: { jobIds?: string[]; waveDate?: string; seenAt?: number }): Promise<number> {
  const result = await db
    .update(schema.sendJobs)
    .set({ state: "scheduled", updatedAt: new Date() })
    .where(
      and(
        eq(schema.sendJobs.campaignId, campaignId),
        eq(schema.sendJobs.state, "needs_approval"),
        pick.jobIds?.length ? inArray(schema.sendJobs.id, pick.jobIds.slice(0, 90)) : undefined,
        pick.waveDate ? eq(schema.sendJobs.waveDate, pick.waveDate) : undefined,
        // Only what the owner could have read: nothing prepared or edited after the queue was loaded.
        pick.seenAt ? lte(schema.sendJobs.updatedAt, new Date(pick.seenAt)) : undefined,
      ),
    )
    .returning({ id: schema.sendJobs.id });
  return result.length;
}

export async function waitingApprovalCounts(db: Database) {
  return db
    .select({ campaignId: schema.sendJobs.campaignId, name: schema.campaigns.name, state: schema.sendJobs.state, n: count() })
    .from(schema.sendJobs)
    .innerJoin(schema.campaigns, eq(schema.sendJobs.campaignId, schema.campaigns.id))
    .where(inArray(schema.sendJobs.state, ["needs_approval", "blocked", "unknown"]))
    .groupBy(schema.sendJobs.campaignId, schema.sendJobs.state);
}

export type { CampaignSchedule, GuardSnapshot };

/** Holds a lead's next email (and anything already queued for them) until `until`, if that is later than planned. */
export async function postponeLead(db: Database, campaignLeadId: string, until: number): Promise<void> {
  const now = Date.now();
  await db.run(sql`UPDATE campaign_leads SET next_due_at = max(next_due_at, ${until}), updated_at = ${now} WHERE id = ${campaignLeadId} AND state = 'active'`);
  await db.run(sql`
    UPDATE send_jobs SET scheduled_at = max(scheduled_at, ${until}), updated_at = ${now}
    WHERE campaign_lead_id = ${campaignLeadId} AND state IN ('needs_approval', 'blocked', 'scheduled')
  `);
}

// --- tracking events -------------------------------------------------------

export type EventRow = typeof schema.events.$inferSelect;

export async function getJobByTrackCode(db: Database, code: string): Promise<SendJobRow | null> {
  const [row] = await db.select().from(schema.sendJobs).where(eq(schema.sendJobs.trackCode, code)).limit(1);
  return row ?? null;
}

/** Records one event. At most 30 of a kind per email are kept, so a scanner loop cannot flood the table. */
/** True once a person (not a scanner) has clicked a link in this email or visited the site from it. */
export async function hadHumanClick(db: Database, jobId: string): Promise<boolean> {
  const [row] = await db
    .select({ n: count() })
    .from(schema.events)
    .where(and(eq(schema.events.jobId, jobId), inArray(schema.events.type, ["click", "visit"]), eq(schema.events.automated, false)));
  return (row?.n ?? 0) > 0;
}

export async function recordEvent(
  db: Database,
  event: { type: "click" | "open" | "visit" | "unsubscribe"; jobId: string | null; campaignId: string | null; leadId: string | null; url?: string | null; automated: boolean; userAgent?: string | null },
): Promise<boolean> {
  if (event.jobId) {
    const [existing] = await db.select({ n: count() }).from(schema.events).where(and(eq(schema.events.jobId, event.jobId), eq(schema.events.type, event.type)));
    if ((existing?.n ?? 0) >= 30) return false;
  }
  await db.insert(schema.events).values({
    id: newId("evt"),
    type: event.type,
    jobId: event.jobId,
    campaignId: event.campaignId,
    leadId: event.leadId,
    at: new Date(),
    url: event.url?.slice(0, 1000) ?? null,
    automated: event.automated,
    userAgent: event.userAgent?.slice(0, 300) ?? null,
  });
  return true;
}
