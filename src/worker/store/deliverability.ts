/** Deliverability data: sending statistics, placement tests and warm-up. Part of the store. */
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { newId } from "../../core/ids";
import type { Database } from "./index";
import * as schema from "./schema";

export type PlacementResultRow = typeof schema.placementResults.$inferSelect;
export type WarmupRow = typeof schema.warmupMessages.$inferSelect;

const DAY = 24 * 60 * 60 * 1000;

// --- statistics ------------------------------------------------------------

export type SendStats = { key: string; sent: number; bounced: number; complained: number; replied: number };

/**
 * Sent / bounced / complained / replied per inbox since `since`. Only real
 * outreach counts (not tests or warm-up). With `sinceSwitchedOn`, each inbox
 * counts only from the last time the owner switched it on, so an inbox the
 * owner turned back on after an automatic pause is not paused again at once
 * by the same old numbers.
 */
export async function statsByMailbox(db: Database, since: number, opts: { sinceSwitchedOn?: boolean } = {}): Promise<SendStats[]> {
  const switchedOn = opts.sinceSwitchedOn
    ? sql`AND m.at >= coalesce((SELECT max(a.at) FROM audit_log a WHERE a.action = 'mailbox.active' AND a.actor LIKE 'user:%' AND a.entity_id = m.mailbox_id), 0)`
    : sql``;
  return db.all<SendStats>(sql`
    SELECT m.mailbox_id AS key, count(*) AS sent,
      sum(CASE WHEN m.delivery_status IN ('bounced_hard', 'rejected') THEN 1 ELSE 0 END) AS bounced,
      sum(CASE WHEN m.delivery_status = 'complained' THEN 1 ELSE 0 END) AS complained,
      sum(CASE WHEN EXISTS (SELECT 1 FROM messages r WHERE r.direction = 'in' AND r.kind = 'reply' AND r.matched_message_id = m.id) THEN 1 ELSE 0 END) AS replied
    FROM messages m
    WHERE m.direction = 'out' AND m.status = 'sent' AND m.kind IN ('campaign', 'manual') AND m.mailbox_id IS NOT NULL AND m.at >= ${since} ${switchedOn}
    GROUP BY m.mailbox_id
  `);
}

/**
 * Per running campaign, counting only sends since the owner last started or
 * resumed it: starting again after an automatic pause is the owner's call, and
 * the old numbers must not pause it again a minute later.
 */
export async function statsByCampaign(db: Database): Promise<SendStats[]> {
  return db.all<SendStats>(sql`
    SELECT m.campaign_id AS key, count(*) AS sent,
      sum(CASE WHEN m.delivery_status IN ('bounced_hard', 'rejected') THEN 1 ELSE 0 END) AS bounced,
      sum(CASE WHEN m.delivery_status = 'complained' THEN 1 ELSE 0 END) AS complained, 0 AS replied
    FROM messages m JOIN campaigns c ON c.id = m.campaign_id
    WHERE m.direction = 'out' AND m.status = 'sent' AND m.kind = 'campaign' AND c.status = 'active'
      AND m.at >= coalesce((SELECT max(a.at) FROM audit_log a WHERE a.action = 'campaign.start' AND a.actor LIKE 'user:%' AND a.entity_id = c.id), 0)
    GROUP BY m.campaign_id
  `);
}

export async function statsByDomain(db: Database, since: number): Promise<SendStats[]> {
  return db.all<SendStats>(sql`
    SELECT substr(m.from_address, instr(m.from_address, '@') + 1) AS key, count(*) AS sent,
      sum(CASE WHEN m.delivery_status IN ('bounced_hard', 'rejected') THEN 1 ELSE 0 END) AS bounced,
      sum(CASE WHEN m.delivery_status = 'complained' THEN 1 ELSE 0 END) AS complained, 0 AS replied
    FROM messages m
    WHERE m.direction = 'out' AND m.status = 'sent' AND m.kind IN ('campaign', 'legacy', 'manual') AND m.at >= ${since}
    GROUP BY 1
  `);
}

export async function listAllMailboxes(db: Database) {
  return db
    .select({ mailbox: schema.mailboxes, domain: schema.domains })
    .from(schema.mailboxes)
    .innerJoin(schema.domains, eq(schema.mailboxes.domainId, schema.domains.id))
    .orderBy(schema.mailboxes.address);
}

/** Whether this action was logged for this entity since the given time; used so a warning goes out once a day, not every run. */
export async function auditedSince(db: Database, action: string, entityId: string, since: number): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.action, action), eq(schema.auditLog.entityId, entityId), gte(schema.auditLog.at, new Date(since))))
    .limit(1);
  return Boolean(row);
}

export async function recentAudit(db: Database, actionPrefix: string, limit = 20) {
  return db
    .select()
    .from(schema.auditLog)
    .where(sql`${schema.auditLog.action} LIKE ${actionPrefix + "%"}`)
    .orderBy(desc(schema.auditLog.at))
    .limit(limit);
}

// --- placement tests -------------------------------------------------------

export async function createPlacementTest(db: Database, subject: string, bodyText: string): Promise<string> {
  const id = newId("plt");
  await db.insert(schema.placementTests).values({ id, subject, bodyText, createdAt: new Date() });
  return id;
}

export async function insertPlacementResult(db: Database, row: Omit<PlacementResultRow, "id" | "folder" | "spf" | "dkim" | "dmarc" | "arrivedAt">): Promise<void> {
  await db.insert(schema.placementResults).values({ ...row, id: newId("plr"), folder: null, spf: null, dkim: null, dmarc: null, arrivedAt: null });
}

export async function findPlacementByMessageId(db: Database, messageId: string, seedMailboxId: string): Promise<PlacementResultRow | null> {
  const [row] = await db
    .select()
    .from(schema.placementResults)
    .where(and(eq(schema.placementResults.messageId, messageId), eq(schema.placementResults.seedMailboxId, seedMailboxId)));
  return row ?? null;
}

export async function markPlacementArrived(db: Database, id: string, data: { folder: string | null; spf: string | null; dkim: string | null; dmarc: string | null }): Promise<void> {
  await db.update(schema.placementResults).set({ ...data, state: "arrived", arrivedAt: new Date() }).where(eq(schema.placementResults.id, id));
}

export async function placementResultsForSender(db: Database, testId: string, senderMailboxId: string): Promise<PlacementResultRow[]> {
  return db
    .select()
    .from(schema.placementResults)
    .where(and(eq(schema.placementResults.testId, testId), eq(schema.placementResults.senderMailboxId, senderMailboxId)));
}

export async function listPlacementTests(db: Database, limit = 10) {
  const tests = await db.select().from(schema.placementTests).orderBy(desc(schema.placementTests.createdAt)).limit(limit);
  if (tests.length === 0) return [];
  const results = await db.all<PlacementResultRow & { sender: string; seed: string }>(sql`
    SELECT r.id, r.test_id AS testId, r.sender_mailbox_id AS senderMailboxId, r.seed_mailbox_id AS seedMailboxId, r.state, r.folder, r.spf, r.dkim, r.dmarc, r.error,
           r.sent_at AS sentAt, r.arrived_at AS arrivedAt, s.address AS sender, d.address AS seed
    FROM placement_results r
    JOIN mailboxes s ON s.id = r.sender_mailbox_id
    JOIN mailboxes d ON d.id = r.seed_mailbox_id
    WHERE r.test_id IN (SELECT value FROM json_each(${JSON.stringify(tests.map((t) => t.id))}))
    ORDER BY s.address, d.address
  `);
  return tests.map((t) => ({ ...t, results: results.filter((r) => r.testId === t.id) }));
}

/** Folders of each sender's answered results in the most recent test that sender took part in. */
export async function latestPlacementFolders(db: Database): Promise<Map<string, (string | null)[]>> {
  const rows = await db.all<{ sender: string; folder: string | null; state: string }>(sql`
    SELECT r.sender_mailbox_id AS sender, r.folder, r.state FROM placement_results r
    WHERE r.test_id = (SELECT r2.test_id FROM placement_results r2 WHERE r2.sender_mailbox_id = r.sender_mailbox_id ORDER BY r2.sent_at DESC LIMIT 1)
  `);
  const map = new Map<string, (string | null)[]>();
  for (const row of rows) {
    if (row.state !== "arrived") continue;
    map.set(row.sender, [...(map.get(row.sender) ?? []), row.folder]);
  }
  return map;
}

// --- warm-up ---------------------------------------------------------------

export async function insertWarmup(db: Database, row: Omit<WarmupRow, "id" | "folder" | "replyDueAt" | "arrivedAt">): Promise<void> {
  await db.insert(schema.warmupMessages).values({ ...row, id: newId("wrm"), folder: null, replyDueAt: null, arrivedAt: null });
}

export async function findWarmupByMessageId(db: Database, messageId: string, toMailboxId: string): Promise<WarmupRow | null> {
  const [row] = await db
    .select()
    .from(schema.warmupMessages)
    .where(and(eq(schema.warmupMessages.messageId, messageId), eq(schema.warmupMessages.toMailboxId, toMailboxId)));
  return row ?? null;
}

export async function updateWarmup(db: Database, id: string, patch: Partial<Pick<WarmupRow, "state" | "folder" | "replyDueAt" | "arrivedAt">>): Promise<void> {
  await db.update(schema.warmupMessages).set(patch).where(eq(schema.warmupMessages.id, id));
}

export async function dueWarmupReplies(db: Database, now: number): Promise<WarmupRow[]> {
  return db
    .select()
    .from(schema.warmupMessages)
    .where(and(eq(schema.warmupMessages.state, "reply_due"), lte(schema.warmupMessages.replyDueAt, new Date(now))))
    .limit(10);
}

/** Warm-up emails each inbox started today (replies it wrote do not count toward its target). */
export async function warmupStartedSince(db: Database, since: number): Promise<Map<string, number>> {
  const rows = await db
    .select({ id: schema.warmupMessages.fromMailboxId, n: sql<number>`count(*)` })
    .from(schema.warmupMessages)
    .where(and(gte(schema.warmupMessages.sentAt, new Date(since)), sql`${schema.warmupMessages.inReplyTo} IS NULL`))
    .groupBy(schema.warmupMessages.fromMailboxId);
  return new Map(rows.map((r) => [r.id, r.n]));
}

export async function warmupSummary(db: Database, now: number) {
  return db.all<{ mailbox_id: string; sent: number; landed_spam: number; replied: number }>(sql`
    SELECT from_mailbox_id AS mailbox_id, count(*) AS sent,
      sum(CASE WHEN folder = 'spam' THEN 1 ELSE 0 END) AS landed_spam,
      sum(CASE WHEN state = 'replied' THEN 1 ELSE 0 END) AS replied
    FROM warmup_messages WHERE sent_at >= ${now - 14 * DAY} GROUP BY from_mailbox_id
  `);
}

export async function mailboxesByIds(db: Database, ids: string[]) {
  if (ids.length === 0) return [];
  return db.select().from(schema.mailboxes).where(inArray(schema.mailboxes.id, ids.slice(0, 90)));
}
