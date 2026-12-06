/** API keys, outbound webhooks, follow-up paths and A/B data. Part of the store. */
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { sha256Hex } from "../../core/crypto";
import { newId } from "../../core/ids";
import type { Database } from "./index";
import * as schema from "./schema";

// --- API keys --------------------------------------------------------------

export type ApiKeyRow = typeof schema.apiKeys.$inferSelect;

/** Creates a key and returns it in full. This is the only time the full key exists outside the caller. */
export async function createApiKey(db: Database, name: string): Promise<{ id: string; key: string; prefix: string }> {
  const key = `seq_${newId("k", 40).slice(2)}`;
  const id = newId("key");
  const prefix = key.slice(0, 10);
  await db.insert(schema.apiKeys).values({ id, name: name.trim().slice(0, 80) || "API key", prefix, hash: await sha256Hex(key), createdAt: new Date(), lastUsedAt: null, revokedAt: null });
  return { id, key, prefix };
}

export async function findApiKey(db: Database, key: string): Promise<ApiKeyRow | null> {
  const [row] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.hash, await sha256Hex(key)));
  if (!row || row.revokedAt) return null;
  // Touch at most once a minute so a busy client does not write on every request.
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
    await db.update(schema.apiKeys).set({ lastUsedAt: new Date() }).where(eq(schema.apiKeys.id, row.id));
  }
  return row;
}

export async function listApiKeys(db: Database) {
  return db
    .select({ id: schema.apiKeys.id, name: schema.apiKeys.name, prefix: schema.apiKeys.prefix, createdAt: schema.apiKeys.createdAt, lastUsedAt: schema.apiKeys.lastUsedAt, revokedAt: schema.apiKeys.revokedAt })
    .from(schema.apiKeys)
    .orderBy(desc(schema.apiKeys.createdAt));
}

export async function revokeApiKey(db: Database, id: string): Promise<boolean> {
  const result = await db.update(schema.apiKeys).set({ revokedAt: new Date() }).where(and(eq(schema.apiKeys.id, id), sql`${schema.apiKeys.revokedAt} IS NULL`)).returning({ id: schema.apiKeys.id });
  return result.length > 0;
}

// --- webhooks --------------------------------------------------------------

export type WebhookRow = typeof schema.webhooks.$inferSelect;
export type WebhookDeliveryRow = typeof schema.webhookDeliveries.$inferSelect;

export async function createWebhook(db: Database, url: string, events: string[]): Promise<{ id: string; secret: string }> {
  const id = newId("whk");
  const secret = `whsec_${newId("s", 32).slice(2)}`;
  await db.insert(schema.webhooks).values({ id, url, events, secret, active: true, createdAt: new Date() });
  return { id, secret };
}

export async function listWebhooks(db: Database) {
  const hooks = await db.select().from(schema.webhooks).orderBy(desc(schema.webhooks.createdAt));
  // The secret is shown once, when the webhook is created.
  return hooks.map(({ secret: _secret, ...rest }) => rest);
}

export async function activeWebhooksFor(db: Database, event: string): Promise<WebhookRow[]> {
  const hooks = await db.select().from(schema.webhooks).where(eq(schema.webhooks.active, true));
  return hooks.filter((h) => h.events.includes(event));
}

export async function getWebhook(db: Database, id: string): Promise<WebhookRow | null> {
  const [row] = await db.select().from(schema.webhooks).where(eq(schema.webhooks.id, id));
  return row ?? null;
}

export async function setWebhookActive(db: Database, id: string, active: boolean): Promise<boolean> {
  const result = await db.update(schema.webhooks).set({ active }).where(eq(schema.webhooks.id, id)).returning({ id: schema.webhooks.id });
  return result.length > 0;
}

export async function insertDelivery(db: Database, webhookId: string, event: string, payload: string): Promise<void> {
  const now = new Date();
  await db.insert(schema.webhookDeliveries).values({ id: newId("whd"), webhookId, event, payload, state: "pending", attempts: 0, nextAttemptAt: now, lastError: null, createdAt: now });
}

export async function dueDeliveries(db: Database, now: number, limit = 20): Promise<WebhookDeliveryRow[]> {
  return db
    .select()
    .from(schema.webhookDeliveries)
    .where(and(eq(schema.webhookDeliveries.state, "pending"), lte(schema.webhookDeliveries.nextAttemptAt, new Date(now))))
    .orderBy(schema.webhookDeliveries.nextAttemptAt)
    .limit(limit);
}

/**
 * Takes a due delivery for this run: pushes its next attempt out by `leaseMs`
 * only if nobody else has moved it. Two overlapping cron runs therefore never
 * post the same event twice, and a run that dies mid-post is retried later.
 */
export async function claimDelivery(db: Database, delivery: WebhookDeliveryRow, now: number, leaseMs = 5 * 60_000): Promise<boolean> {
  const result = await db
    .update(schema.webhookDeliveries)
    .set({ nextAttemptAt: new Date(now + leaseMs) })
    .where(and(eq(schema.webhookDeliveries.id, delivery.id), eq(schema.webhookDeliveries.state, "pending"), eq(schema.webhookDeliveries.nextAttemptAt, delivery.nextAttemptAt)))
    .returning({ id: schema.webhookDeliveries.id });
  return result.length > 0;
}

export async function updateDelivery(db: Database, id: string, patch: Partial<Pick<WebhookDeliveryRow, "state" | "attempts" | "nextAttemptAt" | "lastError">>): Promise<void> {
  await db.update(schema.webhookDeliveries).set(patch).where(eq(schema.webhookDeliveries.id, id));
}

export async function recentDeliveries(db: Database, webhookId: string, limit = 20) {
  return db
    .select({ id: schema.webhookDeliveries.id, event: schema.webhookDeliveries.event, state: schema.webhookDeliveries.state, attempts: schema.webhookDeliveries.attempts, lastError: schema.webhookDeliveries.lastError, createdAt: schema.webhookDeliveries.createdAt })
    .from(schema.webhookDeliveries)
    .where(eq(schema.webhookDeliveries.webhookId, webhookId))
    .orderBy(desc(schema.webhookDeliveries.createdAt))
    .limit(limit);
}

// --- follow-up paths -------------------------------------------------------

export async function getTriggers(db: Database, campaignId: string) {
  return db
    .select({ event: schema.campaignTriggers.event, targetCampaignId: schema.campaignTriggers.targetCampaignId, targetName: schema.campaigns.name })
    .from(schema.campaignTriggers)
    .innerJoin(schema.campaigns, eq(schema.campaignTriggers.targetCampaignId, schema.campaigns.id))
    .where(eq(schema.campaignTriggers.campaignId, campaignId));
}

export async function saveTriggers(db: Database, campaignId: string, triggers: { event: string; targetCampaignId: string }[]): Promise<void> {
  await db.delete(schema.campaignTriggers).where(eq(schema.campaignTriggers.campaignId, campaignId));
  const unique = [...new Map(triggers.filter((t) => t.targetCampaignId !== campaignId).map((t) => [t.event, t])).values()];
  if (unique.length) await db.insert(schema.campaignTriggers).values(unique.map((t) => ({ id: newId("trg"), campaignId, event: t.event, targetCampaignId: t.targetCampaignId })));
}

/**
 * Moves a lead into the follow-up campaign configured for this event, if any.
 * Never enrols someone on the do-not-contact list, and never twice.
 */
export async function applyTrigger(db: Database, campaignId: string | null, leadId: string | null, event: string): Promise<string | null> {
  if (!campaignId || !leadId) return null;
  const [trigger] = await db
    .select()
    .from(schema.campaignTriggers)
    .where(and(eq(schema.campaignTriggers.campaignId, campaignId), eq(schema.campaignTriggers.event, event)));
  if (!trigger) return null;
  // A finished or archived campaign never plans: a lead moved there would be stranded, and blocked from every other campaign.
  const [target] = await db.select({ status: schema.campaigns.status }).from(schema.campaigns).where(eq(schema.campaigns.id, trigger.targetCampaignId));
  if (!target || target.status === "finished" || target.status === "archived") return null;
  const now = Date.now();
  const result = await db.run(sql`
    INSERT OR IGNORE INTO campaign_leads (id, campaign_id, lead_id, state, steps_sent, next_due_at, added_at, updated_at)
    SELECT 'cl_' || lower(hex(randomblob(10))), ${trigger.targetCampaignId}, l.id, 'active', 0, ${now}, ${now}, ${now}
    FROM leads l
    WHERE l.id = ${leadId}
      AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE (s.kind = 'email' AND s.value = l.email) OR (s.kind = 'domain' AND s.value = substr(l.email, instr(l.email, '@') + 1)))
  `);
  if ((result.meta.changes ?? 0) === 0) return null;
  if (event === "click") {
    // A click moves the lead: the old sequence ends so they do not get both.
    const rows = await db.select({ id: schema.campaignLeads.id }).from(schema.campaignLeads).where(and(eq(schema.campaignLeads.campaignId, campaignId), eq(schema.campaignLeads.leadId, leadId), inArray(schema.campaignLeads.state, ["active", "paused"])));
    for (const row of rows) {
      await db.update(schema.campaignLeads).set({ state: "stopped", stopReason: "Moved to another sequence after a click.", updatedAt: new Date(now) }).where(eq(schema.campaignLeads.id, row.id));
      await db.run(sql`UPDATE send_jobs SET state = 'cancelled', error = 'Moved to another sequence.', updated_at = ${now} WHERE campaign_lead_id = ${row.id} AND state IN ('needs_approval', 'blocked', 'scheduled')`);
    }
  }
  return trigger.targetCampaignId;
}

// --- A/B -------------------------------------------------------------------

export async function variantStats(db: Database, stepId: string) {
  return db.all<{ id: string; sent: number; replied: number }>(sql`
    SELECT m.variant_id AS id, count(*) AS sent,
      -- A "no" is not a win: replies asking to stop, declining, or saying wrong person are left out.
      sum(CASE WHEN EXISTS (
        SELECT 1 FROM messages r WHERE r.direction = 'in' AND r.kind = 'reply' AND r.matched_message_id = m.id
          AND coalesce(r.category, '') NOT IN ('do_not_contact', 'not_interested', 'wrong_person')
      ) THEN 1 ELSE 0 END) AS replied
    FROM messages m
    WHERE m.step_id = ${stepId} AND m.direction = 'out' AND m.status = 'sent' AND m.variant_id IS NOT NULL
    GROUP BY m.variant_id
  `);
}

export async function deactivateVariants(db: Database, variantIds: string[]): Promise<void> {
  if (variantIds.length) await db.update(schema.stepVariants).set({ active: false }).where(inArray(schema.stepVariants.id, variantIds));
}
