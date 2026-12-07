/**
 * The only module that touches the database. Routes and jobs call these
 * functions and never import drizzle tables themselves.
 */
import { LISTED_ON_SITE } from "../../core/leads/probe";
import { and, asc, count, desc, eq, gte, inArray, like, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { domainOf } from "../../core/content/html";
import type { DnsReport } from "../../core/deliverability/dns";
import { newId } from "../../core/ids";
import type { LeadInput } from "../../core/leads/mapping";
import { guessTimezone } from "../../core/leads/timezone";
import { isWebmail, VERIFY_VERSION, type VerifyResult } from "../../core/leads/verify";
import { defaultSettings, settingsSchema, type Settings } from "../../core/settings";
import * as schema from "./schema";

export function createDb(d1: D1Database) {
  return drizzle(d1, { schema });
}

export type Database = ReturnType<typeof createDb>;
export { schema };

// --- users -----------------------------------------------------------------

export async function countUsers(db: Database): Promise<number> {
  const [row] = await db.select({ n: count() }).from(schema.user);
  return row?.n ?? 0;
}

// --- settings --------------------------------------------------------------

const SETTINGS_KEY = "app";

export async function getSettings(db: Database): Promise<Settings> {
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.key, SETTINGS_KEY));
  if (!row) return defaultSettings();
  // Stored values are re-validated so a field added later picks up its default.
  const parsed = settingsSchema.safeParse(row.value);
  return parsed.success ? parsed.data : defaultSettings();
}

export async function saveSettings(db: Database, next: Settings): Promise<Settings> {
  const now = new Date();
  await db
    .insert(schema.settings)
    .values({ key: SETTINGS_KEY, value: next, updatedAt: now })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: next, updatedAt: now } });
  return next;
}

// The app's own public address, for installs without APP_URL. Its own row, so saving the settings
// form can never overwrite it. Written at most once per Worker instance unless the address changes.
const APP_ORIGIN_KEY = "app_origin";
let knownAppOrigin: string | null = null;

export async function getAppOrigin(db: Database): Promise<string | null> {
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.key, APP_ORIGIN_KEY));
  const origin = (row?.value as { origin?: unknown } | undefined)?.origin;
  return typeof origin === "string" ? origin : null;
}

export async function rememberAppOrigin(db: Database, origin: string): Promise<void> {
  if (!/^https:\/\//.test(origin) || /localhost|127\.0\.0\.1/.test(origin) || origin === knownAppOrigin) return;
  const now = new Date();
  await db
    .insert(schema.settings)
    .values({ key: APP_ORIGIN_KEY, value: { origin }, updatedAt: now })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: { origin }, updatedAt: now } });
  knownAppOrigin = origin;
}

// --- audit log -------------------------------------------------------------

export type AuditEntry = {
  actor: string;
  action: string;
  entity?: string;
  entityId?: string;
  detail?: Record<string, unknown>;
};

export async function audit(db: Database, entry: AuditEntry): Promise<void> {
  await db.insert(schema.auditLog).values({
    id: newId("aud"),
    at: new Date(),
    actor: entry.actor,
    action: entry.action,
    entity: entry.entity ?? null,
    entityId: entry.entityId ?? null,
    detail: entry.detail ?? null,
  });
}

export async function listAudit(db: Database, limit = 100) {
  const capped = Math.min(Math.max(limit, 1), 500);
  return db.select().from(schema.auditLog).orderBy(desc(schema.auditLog.at)).limit(capped);
}

// --- domains ---------------------------------------------------------------

export type DomainRow = typeof schema.domains.$inferSelect;

export async function getOrCreateDomain(db: Database, name: string): Promise<DomainRow> {
  const clean = name.trim().toLowerCase();
  const [existing] = await db.select().from(schema.domains).where(eq(schema.domains.name, clean));
  if (existing) return existing;
  const row = { id: newId("dom"), name: clean, dkimSelector: null, trackingHost: null, dnsReport: null, dnsCheckedAt: null, createdAt: new Date() };
  await db.insert(schema.domains).values(row);
  return row;
}

export async function getDomain(db: Database, id: string): Promise<DomainRow | null> {
  const [row] = await db.select().from(schema.domains).where(eq(schema.domains.id, id));
  return row ?? null;
}

export async function setDkimSelector(db: Database, id: string, selector: string | null): Promise<void> {
  await db.update(schema.domains).set({ dkimSelector: selector }).where(eq(schema.domains.id, id));
}

export async function setTrackingHost(db: Database, id: string, host: string | null): Promise<void> {
  await db.update(schema.domains).set({ trackingHost: host }).where(eq(schema.domains.id, id));
}

export async function saveDnsReport(db: Database, id: string, report: DnsReport): Promise<void> {
  await db
    .update(schema.domains)
    .set({ dnsReport: report, dnsCheckedAt: new Date(report.checkedAt) })
    .where(eq(schema.domains.id, id));
}

// --- mailboxes -------------------------------------------------------------

export type MailboxRow = typeof schema.mailboxes.$inferSelect;
export type MailboxStatus = "active" | "paused" | "retired" | "error";

/** What the browser may see: everything except the encrypted credentials. */
export type MailboxView = Omit<MailboxRow, "credentials"> & {
  hasCredentials: boolean;
  domain: Pick<DomainRow, "id" | "name" | "dkimSelector" | "trackingHost" | "dnsReport">;
  sentLast24h: number;
};

export async function getMailbox(db: Database, id: string): Promise<MailboxRow | null> {
  const [row] = await db.select().from(schema.mailboxes).where(eq(schema.mailboxes.id, id));
  return row ?? null;
}

/**
 * Takes this inbox's turn to fetch mail. Only one run wins: a slow run that overlaps the next
 * minute's cannot poll the same inbox again from the same position.
 */
export async function claimInboundPoll(db: Database, mailboxId: string, now: number, every: number): Promise<boolean> {
  const result = await db.run(sql`
    UPDATE mailboxes SET last_polled_at = ${now}
    WHERE id = ${mailboxId} AND coalesce(last_polled_at, 0) <= ${now - every}
  `);
  return (result.meta.changes ?? 0) > 0;
}

/** Moves the inbound position on, only from the one this run started at (an older, slower run cannot move it back). */
export async function advanceInboundCursor(db: Database, mailboxId: string, from: string | null, to: string | null, failures: number): Promise<void> {
  await db.run(sql`
    UPDATE mailboxes SET inbound_cursor = ${to}, inbound_failures = ${failures}, updated_at = ${Date.now()}
    WHERE id = ${mailboxId} AND inbound_cursor IS ${from}
  `);
}

/** True when this inbox already has this provider message stored (for emails that carry no Message-ID). */
export async function inboundProviderSeen(db: Database, mailboxId: string, providerId: string): Promise<boolean> {
  const [row] = await db.all<{ n: number }>(sql`
    SELECT 1 AS n FROM messages WHERE mailbox_id = ${mailboxId} AND direction = 'in' AND provider_id = ${providerId} LIMIT 1
  `);
  return Boolean(row);
}

export async function getMailboxByAddress(db: Database, address: string): Promise<MailboxRow | null> {
  const [row] = await db.select().from(schema.mailboxes).where(eq(schema.mailboxes.address, address.trim().toLowerCase()));
  return row ?? null;
}

export async function listMailboxViews(db: Database, now = Date.now()): Promise<MailboxView[]> {
  const rows = await db
    .select({ mailbox: schema.mailboxes, domain: schema.domains })
    .from(schema.mailboxes)
    .innerJoin(schema.domains, eq(schema.mailboxes.domainId, schema.domains.id))
    .orderBy(schema.mailboxes.address);
  const since = new Date(now - 24 * 60 * 60 * 1000);
  const counts = await db
    .select({ mailboxId: schema.messages.mailboxId, n: count() })
    .from(schema.messages)
    .where(and(eq(schema.messages.direction, "out"), eq(schema.messages.status, "sent"), gte(schema.messages.at, since), notShadow()))
    .groupBy(schema.messages.mailboxId);
  const byMailbox = new Map(counts.map((c) => [c.mailboxId, c.n]));
  return rows.map(({ mailbox, domain }) => {
    const { credentials, ...rest } = mailbox;
    return {
      ...rest,
      hasCredentials: Boolean(credentials),
      domain: { id: domain.id, name: domain.name, dkimSelector: domain.dkimSelector, trackingHost: domain.trackingHost, dnsReport: domain.dnsReport },
      sentLast24h: byMailbox.get(mailbox.id) ?? 0,
    };
  });
}

export type NewMailbox = {
  address: string;
  fromName: string;
  connector: string;
  credentials: string | null;
  replyTo: string | null;
  forwardTo: string | null;
  dailyCap: number;
  minGapSeconds: number;
  maxGapSeconds: number;
};

export async function createMailbox(db: Database, input: NewMailbox): Promise<MailboxRow> {
  const address = input.address.trim().toLowerCase();
  const domain = await getOrCreateDomain(db, domainOf(address));
  const now = new Date();
  const row: MailboxRow = {
    id: newId("mbx"),
    address,
    fromName: input.fromName,
    domainId: domain.id,
    connector: input.connector,
    credentials: input.credentials,
    // New inboxes start switched off. Turning one on needs a clean DNS check.
    status: "paused",
    statusReason: "New inbox. Run the DNS check, then switch it on.",
    replyTo: input.replyTo,
    forwardTo: input.forwardTo,
    dailyCap: input.dailyCap,
    minGapSeconds: input.minGapSeconds,
    maxGapSeconds: input.maxGapSeconds,
    signature: "",
    lastError: null,
    lastPolledAt: null,
    inboundFailures: 0,
    sendLeaseUntil: null,
    rampStartedAt: null,
    inboundCursor: null,
    isSeed: false,
    warmupEnabled: false,
    warmupDailyTarget: 10,
    warmupStartedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(schema.mailboxes).values(row);
  return row;
}

export async function updateMailbox(
  db: Database,
  id: string,
  patch: Partial<Omit<MailboxRow, "id" | "address" | "domainId" | "createdAt">>,
): Promise<void> {
  await db.update(schema.mailboxes).set({ ...patch, updatedAt: new Date() }).where(eq(schema.mailboxes.id, id));
}

// --- messages --------------------------------------------------------------

export type MessageRow = typeof schema.messages.$inferSelect;
type MessageLinks = "campaignId" | "campaignLeadId" | "leadId" | "stepId" | "variantId" | "category" | "readAt" | "snoozedUntil";
export type NewMessage = Omit<MessageRow, "id" | "createdAt" | MessageLinks> & Partial<Pick<MessageRow, MessageLinks>> & { id?: string };

export async function insertMessage(db: Database, input: NewMessage): Promise<MessageRow> {
  const row: MessageRow = {
    campaignId: null,
    campaignLeadId: null,
    leadId: null,
    stepId: null,
    variantId: null,
    category: null,
    readAt: null,
    snoozedUntil: null,
    ...input,
    id: input.id ?? newId("msg"),
    createdAt: new Date(),
  };
  await db.insert(schema.messages).values(row);
  return row;
}

/** The outbound message with any of these Message-IDs (newest first). */
export async function findOutboundByMessageIds(db: Database, messageIds: string[]): Promise<MessageRow | null> {
  const ids = [...new Set(messageIds)].slice(0, 50);
  if (ids.length === 0) return null;
  const [row] = await db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.direction, "out"), inArray(schema.messages.messageId, ids)))
    .orderBy(desc(schema.messages.at))
    .limit(1);
  return row ?? null;
}

export async function findLatestOutboundTo(db: Database, toAddress: string): Promise<MessageRow | null> {
  const [row] = await db
    .select()
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.direction, "out"),
        eq(schema.messages.status, "sent"),
        eq(schema.messages.toAddress, toAddress.trim().toLowerCase()),
      ),
    )
    .orderBy(desc(schema.messages.at))
    .limit(1);
  return row ?? null;
}

export async function findInboundDuplicate(db: Database, mailboxId: string | null, messageId: string): Promise<boolean> {
  const rows = await db
    .select({ id: schema.messages.id, mailboxId: schema.messages.mailboxId })
    .from(schema.messages)
    .where(and(eq(schema.messages.direction, "in"), eq(schema.messages.messageId, messageId)))
    .limit(20);
  return rows.some((r) => r.mailboxId === mailboxId);
}

export async function findOutboundByProvider(
  db: Database,
  providerId: string | null,
  messageId: string | null,
): Promise<MessageRow | null> {
  const conditions = [];
  if (providerId) conditions.push(eq(schema.messages.providerId, providerId));
  if (messageId) conditions.push(eq(schema.messages.messageId, messageId));
  if (conditions.length === 0) return null;
  const [row] = await db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.direction, "out"), or(...conditions)))
    .orderBy(desc(schema.messages.at))
    .limit(1);
  return row ?? null;
}

const DELIVERY_RANK: Record<string, number> = { delivered: 1, bounced_soft: 2, rejected: 3, bounced_hard: 4, complained: 5 };

/** A later, weaker event never overwrites a stronger one (delivered after a complaint stays "complained"). */
export async function applyDeliveryStatus(db: Database, message: MessageRow, status: string, detail: string | null): Promise<boolean> {
  if ((DELIVERY_RANK[message.deliveryStatus ?? ""] ?? 0) >= (DELIVERY_RANK[status] ?? 0)) return false;
  await db
    .update(schema.messages)
    .set({ deliveryStatus: status, deliveryDetail: detail?.slice(0, 500) ?? null })
    .where(eq(schema.messages.id, message.id));
  return true;
}

/** How many emails to this address came back with a temporary failure. */
export async function softBounceCount(db: Database, address: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(schema.messages)
    .where(and(eq(schema.messages.direction, "out"), eq(schema.messages.toAddress, address.trim().toLowerCase()), eq(schema.messages.deliveryStatus, "bounced_soft")));
  return row?.n ?? 0;
}

export async function listMessages(db: Database, opts: { direction?: "in" | "out"; limit?: number } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  return db
    .select({
      id: schema.messages.id,
      direction: schema.messages.direction,
      fromAddress: schema.messages.fromAddress,
      toAddress: schema.messages.toAddress,
      subject: schema.messages.subject,
      kind: schema.messages.kind,
      status: schema.messages.status,
      deliveryStatus: schema.messages.deliveryStatus,
      at: schema.messages.at,
      error: schema.messages.error,
    })
    .from(schema.messages)
    .where(opts.direction ? eq(schema.messages.direction, opts.direction) : undefined)
    .orderBy(desc(schema.messages.at))
    .limit(limit);
}

export async function ledgerCounts(db: Database) {
  const rows = await db
    .select({ direction: schema.messages.direction, kind: schema.messages.kind, n: count() })
    .from(schema.messages)
    .groupBy(schema.messages.direction, schema.messages.kind);
  const [sup] = await db.select({ n: count() }).from(schema.suppressions);
  const [contacted] = await db
    .select({ n: sql<number>`count(distinct ${schema.messages.toAddress})` })
    .from(schema.messages)
    .where(and(eq(schema.messages.direction, "out"), eq(schema.messages.status, "sent"), notShadow()));
  return { byKind: rows.filter((r) => !SHADOW_LIST.includes(r.kind)), suppressions: sup?.n ?? 0, addressesEmailed: contacted?.n ?? 0 };
}

// --- suppressions ----------------------------------------------------------

export type SuppressionRow = typeof schema.suppressions.$inferSelect;
export type SuppressionReason = "opt_out" | "bounce" | "complaint" | "replied" | "manual";
export type NewSuppression = {
  kind: "email" | "domain";
  value: string;
  reason: SuppressionReason;
  note?: string | null;
  source?: string | null;
};

/** Reasons that mean "never write again, even by hand". They outrank `replied` and `manual`. */
export const HARD_SUPPRESSION_REASONS = ["opt_out", "bounce", "complaint"] as const;
const hardReasonList = sql.raw(HARD_SUPPRESSION_REASONS.map((r) => `'${r}'`).join(", "));

/**
 * Adds one entry. An address or domain already on the list keeps its entry, except
 * that a hard reason (opt-out, bounce, complaint) replaces a soft one (replied,
 * manual), so a later "stop" is never hidden behind an older "replied". True when
 * the entry is new or was upgraded.
 */
export async function addSuppression(db: Database, input: NewSuppression): Promise<boolean> {
  const value = input.value.trim().toLowerCase();
  if (!value) return false;
  const note = input.note?.slice(0, 500) ?? null;
  const source = input.source?.slice(0, 200) ?? null;
  const result = await db.run(sql`
    INSERT INTO suppressions (id, kind, value, reason, note, source, created_at)
    VALUES (${newId("sup")}, ${input.kind}, ${value}, ${input.reason}, ${note}, ${source}, ${Date.now()})
    ON CONFLICT (kind, value) DO UPDATE SET reason = excluded.reason, note = excluded.note, source = excluded.source
    WHERE excluded.reason IN (${hardReasonList}) AND suppressions.reason NOT IN (${hardReasonList})
  `);
  return (result.meta.changes ?? 0) > 0;
}

/** True when the address itself or its whole domain is on the list. */
export async function isSuppressed(db: Database, address: string): Promise<SuppressionRow | null> {
  const email = address.trim().toLowerCase();
  const [row] = await db
    .select()
    .from(schema.suppressions)
    .where(
      or(
        and(eq(schema.suppressions.kind, "email"), eq(schema.suppressions.value, email)),
        and(eq(schema.suppressions.kind, "domain"), eq(schema.suppressions.value, domainOf(email))),
      ),
    )
    // When the address and its domain are both listed, the hard reason is the one that counts.
    .orderBy(sql`CASE WHEN ${schema.suppressions.reason} IN (${hardReasonList}) THEN 0 ELSE 1 END`)
    .limit(1);
  return row ?? null;
}

export async function listSuppressions(db: Database, opts: { search?: string; limit?: number } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const search = opts.search?.trim().toLowerCase().replace(/[%_\\]/g, "");
  return db
    .select()
    .from(schema.suppressions)
    .where(search ? like(schema.suppressions.value, `%${search}%`) : undefined)
    .orderBy(desc(schema.suppressions.createdAt))
    .limit(limit);
}

/** The whole list, oldest first, for the CSV export. */
export async function allSuppressions(db: Database) {
  return db.select().from(schema.suppressions).orderBy(schema.suppressions.createdAt);
}

export async function removeSuppression(db: Database, id: string): Promise<boolean> {
  const result = await db.delete(schema.suppressions).where(eq(schema.suppressions.id, id)).returning({ id: schema.suppressions.id });
  return result.length > 0;
}

// --- bulk import (history from the old scripts) ----------------------------

export type LegacyMessage = {
  id: string;
  fromAddress: string;
  toAddress: string;
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  providerId: string | null;
  at: number;
  legacyLeadId: string | null;
  source: string;
};

/**
 * One statement per batch with the rows passed as a single JSON parameter
 * (D1 allows 100 bound parameters per query). Rows whose id already exists
 * are skipped, so running an import twice adds nothing.
 */
export async function importLegacyMessages(db: Database, rows: LegacyMessage[], now = Date.now()): Promise<number> {
  if (rows.length === 0) return 0;
  const result = await db.run(sql`
    INSERT OR IGNORE INTO messages
      (id, direction, from_address, to_address, subject, message_id, in_reply_to, provider_id,
       kind, status, at, legacy_lead_id, source, created_at)
    SELECT
      json_extract(value, '$.id'), 'out',
      lower(json_extract(value, '$.fromAddress')), lower(json_extract(value, '$.toAddress')),
      json_extract(value, '$.subject'), json_extract(value, '$.messageId'),
      json_extract(value, '$.inReplyTo'), json_extract(value, '$.providerId'),
      'legacy', 'sent', json_extract(value, '$.at'),
      json_extract(value, '$.legacyLeadId'), json_extract(value, '$.source'), ${now}
    FROM json_each(${JSON.stringify(rows)})
  `);
  return result.meta.changes ?? 0;
}

export async function importSuppressions(db: Database, rows: NewSuppression[], now = Date.now()): Promise<number> {
  if (rows.length === 0) return 0;
  const withIds = rows.map((r) => ({
    id: newId("sup"),
    kind: r.kind,
    value: r.value.trim().toLowerCase(),
    reason: r.reason,
    note: r.note?.slice(0, 500) ?? null,
    source: r.source?.slice(0, 200) ?? null,
  }));
  // As addSuppression: a hard reason replaces a soft one already on the list.
  const result = await db.run(sql`
    INSERT INTO suppressions (id, kind, value, reason, note, source, created_at)
    SELECT
      json_extract(value, '$.id'), json_extract(value, '$.kind'), json_extract(value, '$.value'),
      json_extract(value, '$.reason'), json_extract(value, '$.note'), json_extract(value, '$.source'), ${now}
    FROM json_each(${JSON.stringify(withIds)})
    WHERE json_extract(value, '$.value') <> ''
    ON CONFLICT (kind, value) DO UPDATE SET reason = excluded.reason, note = excluded.note, source = excluded.source
    WHERE excluded.reason IN (${hardReasonList}) AND suppressions.reason NOT IN (${hardReasonList})
  `);
  return result.meta.changes ?? 0;
}

// --- leads -----------------------------------------------------------------

export type LeadRow = typeof schema.leads.$inferSelect;
export type LeadListRow = typeof schema.leadLists.$inferSelect;

export async function createLeadList(db: Database, name: string): Promise<LeadListRow> {
  const row = { id: newId("lst"), name: name.trim().slice(0, 120) || "Untitled list", createdAt: new Date() };
  await db.insert(schema.leadLists).values(row);
  return row;
}

export async function listLeadLists(db: Database) {
  return db
    .select({ id: schema.leadLists.id, name: schema.leadLists.name, createdAt: schema.leadLists.createdAt, leads: count(schema.leadListMembers.leadId) })
    .from(schema.leadLists)
    .leftJoin(schema.leadListMembers, eq(schema.leadListMembers.listId, schema.leadLists.id))
    .groupBy(schema.leadLists.id)
    .orderBy(desc(schema.leadLists.createdAt));
}

export type ImportLeadsResult = { added: number; updated: number; alreadyThere: number };

/**
 * New addresses are inserted. Addresses already in the app are left alone
 * unless `updateExisting` is set, in which case non-empty incoming values
 * replace the old ones and custom fields are merged.
 */
export async function importLeads(
  db: Database,
  rows: LeadInput[],
  opts: { listId: string | null; updateExisting: boolean; now?: number },
): Promise<ImportLeadsResult> {
  if (rows.length === 0) return { added: 0, updated: 0, alreadyThere: 0 };
  const now = opts.now ?? Date.now();
  const payload = JSON.stringify(
    rows.map((r) => ({
      id: newId("led"),
      email: r.email.trim().toLowerCase(),
      firstName: r.firstName ?? "",
      lastName: r.lastName ?? "",
      company: r.company ?? "",
      website: r.website ?? "",
      phone: r.phone ?? "",
      city: r.city ?? "",
      state: r.state ?? "",
      country: r.country ?? "",
      timezone: guessTimezone({ country: r.country, state: r.state, city: r.city, hint: r.timezone }),
      custom: r.custom ?? {},
    })),
  );
  const inserted = await db.run(sql`
    INSERT OR IGNORE INTO leads
      (id, email, first_name, last_name, company, website, phone, city, state, country, timezone, custom, list_id, created_at, updated_at)
    SELECT
      json_extract(value, '$.id'), json_extract(value, '$.email'), json_extract(value, '$.firstName'),
      json_extract(value, '$.lastName'), json_extract(value, '$.company'), json_extract(value, '$.website'),
      json_extract(value, '$.phone'), json_extract(value, '$.city'), json_extract(value, '$.state'),
      json_extract(value, '$.country'), json_extract(value, '$.timezone'), json_extract(value, '$.custom'),
      ${opts.listId}, ${now}, ${now}
    FROM json_each(${payload})
  `);
  const added = inserted.meta.changes ?? 0;
  let updated = 0;
  if (opts.updateExisting && added < rows.length) {
    const pick = (column: string, key: string) =>
      sql.raw(`${column} = CASE WHEN json_extract(j.value, '$.${key}') <> '' THEN json_extract(j.value, '$.${key}') ELSE leads.${column} END`);
    const result = await db.run(sql`
      UPDATE leads SET
        ${pick("first_name", "firstName")}, ${pick("last_name", "lastName")}, ${pick("company", "company")},
        ${pick("website", "website")}, ${pick("phone", "phone")}, ${pick("city", "city")}, ${pick("state", "state")},
        ${pick("country", "country")},
        timezone = COALESCE(json_extract(j.value, '$.timezone'), leads.timezone),
        custom = json_patch(leads.custom, json_extract(j.value, '$.custom')),
        updated_at = ${now}
      FROM json_each(${payload}) AS j
      WHERE leads.email = json_extract(j.value, '$.email') AND leads.created_at < ${now}
    `);
    updated = result.meta.changes ?? 0;
  }
  // Every row joins the list, new or not, so "add this list to a campaign" means everyone in the sheet.
  if (opts.listId) {
    await db.run(sql`
      INSERT OR IGNORE INTO lead_list_members (list_id, lead_id, added_at)
      SELECT ${opts.listId}, l.id, ${now} FROM leads l
      WHERE l.email IN (SELECT json_extract(value, '$.email') FROM json_each(${payload}))
    `);
  }
  return { added, updated, alreadyThere: rows.length - added - updated };
}

/** Lead is on the list (a lead can be on several). */
const inList = (listId: string) => sql`${schema.leads.id} IN (SELECT lead_id FROM lead_list_members WHERE list_id = ${listId})`;

export type LeadFilter = { listId?: string; search?: string; verification?: string; limit?: number; offset?: number };

function leadWhere(filter: LeadFilter) {
  const search = filter.search?.trim().toLowerCase().replace(/[%_\\]/g, "");
  return and(
    filter.listId ? inList(filter.listId) : undefined,
    filter.verification ? eq(schema.leads.verification, filter.verification) : undefined,
    search
      ? or(like(schema.leads.email, `%${search}%`), like(sql`lower(${schema.leads.company})`, `%${search}%`), like(sql`lower(${schema.leads.firstName})`, `%${search}%`))
      : undefined,
  );
}

export async function listLeads(db: Database, filter: LeadFilter = {}) {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const where = leadWhere(filter);
  const rows = await db
    .select({
      id: schema.leads.id,
      email: schema.leads.email,
      firstName: schema.leads.firstName,
      lastName: schema.leads.lastName,
      company: schema.leads.company,
      city: schema.leads.city,
      state: schema.leads.state,
      country: schema.leads.country,
      timezone: schema.leads.timezone,
      provider: schema.leads.provider,
      verification: schema.leads.verification,
      verificationDetail: schema.leads.verificationDetail,
      listId: schema.leads.listId,
      timesEmailed: sql<number>`(SELECT count(*) FROM messages m WHERE m.direction = 'out' AND m.status = 'sent' AND m.kind <> 'probe' AND m.to_address = ${schema.leads.email})`,
      suppressed: sql<number>`EXISTS (SELECT 1 FROM suppressions s WHERE (s.kind = 'email' AND s.value = ${schema.leads.email}) OR (s.kind = 'domain' AND s.value = substr(${schema.leads.email}, instr(${schema.leads.email}, '@') + 1)))`,
    })
    .from(schema.leads)
    .where(where)
    .orderBy(desc(schema.leads.createdAt), schema.leads.email)
    .limit(limit)
    .offset(Math.max(filter.offset ?? 0, 0));
  const [total] = await db.select({ n: count() }).from(schema.leads).where(where);
  return { leads: rows.map((r) => ({ ...r, suppressed: Boolean(r.suppressed) })), total: total?.n ?? 0 };
}

/**
 * Of these addresses, the ones in progress in a started campaign that sends without a
 * per-day approval ("once"). Their data feeds emails nobody reviews again, so an API
 * key may not change it.
 */
export async function emailsInUnreviewedCampaigns(db: Database, emails: string[]): Promise<Set<string>> {
  if (emails.length === 0) return new Set();
  const rows = await db.all<{ email: string }>(sql`
    SELECT DISTINCT l.email FROM leads l
    JOIN campaign_leads cl ON cl.lead_id = l.id AND cl.state IN ('active', 'paused')
    JOIN campaigns c ON c.id = cl.campaign_id AND c.approval_mode = 'once' AND c.status <> 'draft'
    WHERE l.email IN (SELECT value FROM json_each(${JSON.stringify(emails.map((e) => e.trim().toLowerCase()))}))
  `);
  return new Set(rows.map((r) => r.email));
}

/** Ids of every lead matching the filter, newest first, at most `cap`. For "select all that match". */
export async function leadIdsMatching(db: Database, filter: LeadFilter, cap = 5000): Promise<{ ids: string[]; total: number }> {
  const where = leadWhere(filter);
  const rows = await db.select({ id: schema.leads.id }).from(schema.leads).where(where).orderBy(desc(schema.leads.createdAt), schema.leads.email).limit(cap);
  const [total] = await db.select({ n: count() }).from(schema.leads).where(where);
  return { ids: rows.map((r) => r.id), total: total?.n ?? 0 };
}

/** Puts existing leads on a list. Already there is not an error. */
export async function addLeadsToList(db: Database, listId: string, leadIds: string[], now = Date.now()): Promise<number> {
  if (leadIds.length === 0) return 0;
  const result = await db.run(sql`
    INSERT OR IGNORE INTO lead_list_members (list_id, lead_id, added_at)
    SELECT ${listId}, l.id, ${now} FROM leads l WHERE l.id IN (SELECT value FROM json_each(${JSON.stringify(leadIds)}))
  `);
  return result.meta.changes ?? 0;
}

export async function getLeadList(db: Database, id: string): Promise<LeadListRow | null> {
  const [row] = await db.select().from(schema.leadLists).where(eq(schema.leadLists.id, id));
  return row ?? null;
}

/**
 * Puts the chosen leads on the do-not-contact list and stops their sequences.
 * Returns how many addresses were newly added and how many sequences stopped.
 */
export async function suppressLeads(db: Database, leadIds: string[], note: string, now = Date.now()): Promise<{ added: number; stopped: number }> {
  if (leadIds.length === 0) return { added: 0, stopped: 0 };
  const ids = JSON.stringify(leadIds);
  const emails = await db.all<{ email: string }>(sql`SELECT email FROM leads WHERE id IN (SELECT value FROM json_each(${ids}))`);
  const added = await importSuppressions(db, emails.map((e) => ({ kind: "email", value: e.email, reason: "manual", note, source: "dashboard" })), now);
  const rows = await db.all<{ id: string }>(sql`
    SELECT id FROM campaign_leads WHERE lead_id IN (SELECT value FROM json_each(${ids})) AND state IN ('active', 'paused')
  `);
  if (rows.length > 0) {
    const cl = JSON.stringify(rows.map((r) => r.id));
    await db.run(sql`UPDATE campaign_leads SET state = 'unsubscribed', stop_reason = ${note}, updated_at = ${now} WHERE id IN (SELECT value FROM json_each(${cl})) AND state IN ('active', 'paused')`);
    await db.run(sql`
      UPDATE send_jobs SET state = 'cancelled', error = ${note}, updated_at = ${now}
      WHERE campaign_lead_id IN (SELECT value FROM json_each(${cl})) AND state IN ('needs_approval', 'blocked', 'scheduled')
    `);
  }
  return { added, stopped: rows.length };
}

/** Leads matching the filter with every column, for a spreadsheet. */
export async function leadsForExport(db: Database, filter: LeadFilter, cap = 50_000) {
  return db.select().from(schema.leads).where(leadWhere(filter)).orderBy(desc(schema.leads.createdAt), schema.leads.email).limit(cap);
}

export async function getLead(db: Database, id: string): Promise<LeadRow | null> {
  const [row] = await db.select().from(schema.leads).where(eq(schema.leads.id, id));
  return row ?? null;
}

export async function getLeadByEmail(db: Database, email: string): Promise<LeadRow | null> {
  const [row] = await db.select().from(schema.leads).where(eq(schema.leads.email, email.trim().toLowerCase()));
  return row ?? null;
}

/** Everything sent to or received from one address, newest first. */
export async function leadTimeline(db: Database, email: string, limit = 50) {
  return db
    .select({
      id: schema.messages.id,
      direction: schema.messages.direction,
      kind: schema.messages.kind,
      status: schema.messages.status,
      deliveryStatus: schema.messages.deliveryStatus,
      subject: schema.messages.subject,
      bodyText: schema.messages.bodyText,
      fromAddress: schema.messages.fromAddress,
      at: schema.messages.at,
    })
    .from(schema.messages)
    .where(and(or(eq(schema.messages.toAddress, email), eq(schema.messages.fromAddress, email)), notShadow()))
    .orderBy(desc(schema.messages.at))
    .limit(limit);
}

export async function updateLead(
  db: Database,
  id: string,
  patch: Partial<Pick<LeadRow, "firstName" | "lastName" | "company" | "website" | "phone" | "city" | "state" | "country" | "timezone" | "notes" | "custom">>,
): Promise<void> {
  await db.update(schema.leads).set({ ...patch, updatedAt: new Date() }).where(eq(schema.leads.id, id));
}

/**
 * Addresses for the verifier, at most `maxDomains` distinct domains (for Gmail
 * and the like, distinct websites, since each one's site is read). Unchecked
 * ones always; with `stale`, also ones an older checker version passed, so a
 * stricter checker reaches lists uploaded before it (invalid ones stay invalid).
 * Leads waiting for their first email in a running campaign go first.
 */
export async function nextUnverified(db: Database, maxDomains: number, listId?: string, opts: { stale?: boolean } = {}) {
  const due = opts.stale
    ? // An unchecked address has never been saved, so its verify_version is below the current one too: this
      // form lets the leads_verify_version_idx index skip everything already checked (it runs every minute).
      and(lt(schema.leads.verifyVersion, VERIFY_VERSION), ne(schema.leads.verification, "invalid"))
    : eq(schema.leads.verification, "unchecked");
  const waiting = sql<number>`CASE WHEN EXISTS (
    SELECT 1 FROM campaign_leads cl JOIN campaigns c ON c.id = cl.campaign_id
    WHERE cl.lead_id = ${schema.leads.id} AND cl.state = 'active' AND cl.steps_sent = 0 AND c.status = 'active'
  ) THEN 0 ELSE 1 END`;
  const rows = await db
    .select({ id: schema.leads.id, email: schema.leads.email, website: schema.leads.website, verification: schema.leads.verification })
    .from(schema.leads)
    .where(and(due, listId ? inList(listId) : undefined))
    // Least recently tried first: a lookup that failed goes to the back, so a domain whose DNS keeps failing
    // cannot hold the front of the queue for ever.
    .orderBy(waiting, asc(schema.leads.updatedAt), schema.leads.email)
    .limit(400);
  const keys = new Set<string>();
  const picked: typeof rows = [];
  for (const row of rows) {
    const domain = domainOf(row.email);
    // Gmail-type addresses need no DNS lookup, but their website (if any) is read: count those by website.
    const key = isWebmail(domain) ? (row.website.trim() ? `site:${row.website.trim().toLowerCase()}` : "") : domain;
    if (key && !keys.has(key) && keys.size >= maxDomains) continue;
    if (key) keys.add(key);
    picked.push(row);
  }
  return picked;
}

/**
 * An address flagged by a later check is held before its first email: in every
 * running campaign where nothing has been sent to it yet, the lead is stopped
 * with the reason, and its first email, if already prepared, is cancelled. Leads
 * already written to are left alone (their thread continues). Returns how many
 * campaign leads were held. The owner can resume one from the campaign's Leads tab.
 */
export async function holdBeforeFirstEmail(db: Database, holds: { leadId: string; reason: string }[]): Promise<number> {
  if (holds.length === 0) return 0;
  const now = Date.now();
  const items = JSON.stringify(holds.map((h) => ({ id: h.leadId, reason: `Held before the first email: ${h.reason}`.slice(0, 300) })));
  await db.run(sql`
    UPDATE send_jobs SET state = 'cancelled', error = json_extract(j.value, '$.reason'), updated_at = ${now}
    FROM json_each(${items}) AS j
    WHERE send_jobs.lead_id = json_extract(j.value, '$.id') AND send_jobs.step_index = 0
      AND send_jobs.state IN ('scheduled', 'needs_approval', 'blocked')
      AND send_jobs.campaign_lead_id IN (SELECT id FROM campaign_leads WHERE state = 'active' AND steps_sent = 0)
  `);
  const result = await db.run(sql`
    UPDATE campaign_leads SET state = 'stopped', stop_reason = json_extract(j.value, '$.reason'), updated_at = ${now}
    FROM json_each(${items}) AS j
    WHERE campaign_leads.lead_id = json_extract(j.value, '$.id') AND campaign_leads.state = 'active' AND campaign_leads.steps_sent = 0
  `);
  return result.meta.changes ?? 0;
}

/**
 * After a hard bounce: the address is marked invalid with the reason, so it is
 * never picked again. When the bounce says the whole domain is gone, the other
 * addresses there are queued for a fresh check instead of being guessed at.
 */
export async function markBounced(db: Database, email: string, detail: string, domainGone: boolean): Promise<void> {
  const now = Date.now();
  const address = email.trim().toLowerCase();
  await db.run(sql`
    UPDATE leads SET verification = 'invalid', verification_detail = ${`It bounced: ${detail}`.slice(0, 300)},
      verify_version = ${VERIFY_VERSION}, verified_at = ${now}, updated_at = ${now}
    WHERE email = ${address}
  `);
  if (domainGone) {
    const domain = domainOf(address);
    await db.run(sql`
      UPDATE leads SET verify_version = 0, updated_at = ${now}
      WHERE email LIKE ${`%@${domain}`} AND email != ${address} AND verification != 'invalid'
    `);
  }
}

/** Leads whose address check could not finish this time: tried again later, after the others. */
export async function markLookupFailed(db: Database, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.run(sql`
    UPDATE leads SET updated_at = ${Date.now()},
      verification_detail = CASE WHEN verification = 'unchecked' THEN 'The mail server lookup failed. It will be tried again.' ELSE verification_detail END
    WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
  `);
}

export async function countUnverified(db: Database, listId?: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(schema.leads)
    .where(and(eq(schema.leads.verification, "unchecked"), listId ? inList(listId) : undefined));
  return row?.n ?? 0;
}

export async function saveVerifications(db: Database, results: ({ id: string } & VerifyResult)[]): Promise<void> {
  if (results.length === 0) return;
  await db.run(sql`
    UPDATE leads SET
      verification = json_extract(j.value, '$.status'),
      provider = json_extract(j.value, '$.provider'),
      verification_detail = json_extract(j.value, '$.detail'),
      verify_version = ${VERIFY_VERSION},
      verified_at = ${Date.now()},
      updated_at = ${Date.now()}
    FROM json_each(${JSON.stringify(results)}) AS j
    WHERE leads.id = json_extract(j.value, '$.id')
  `);
}

export async function leadCounts(db: Database) {
  const rows = await db.select({ verification: schema.leads.verification, n: count() }).from(schema.leads).groupBy(schema.leads.verification);
  const byVerification: Record<string, number> = {};
  for (const r of rows) byVerification[r.verification] = r.n;
  return { total: rows.reduce((a, r) => a + r.n, 0), byVerification };
}

export * from "./campaigns";
export * from "./deliverability";
export * from "./platform";

// --- replies inbox ---------------------------------------------------------

export async function getMessage(db: Database, id: string): Promise<MessageRow | null> {
  const [row] = await db.select().from(schema.messages).where(eq(schema.messages.id, id));
  return row ?? null;
}

export async function updateMessage(db: Database, id: string, patch: Partial<Pick<MessageRow, "category" | "readAt" | "snoozedUntil" | "deliveryStatus" | "deliveryDetail" | "kind">>): Promise<void> {
  await db.update(schema.messages).set(patch).where(eq(schema.messages.id, id));
}

export type InboxFilter = {
  view?: "replies" | "unread" | "auto" | "bounces" | "other" | "snoozed" | "all";
  category?: string;
  campaignId?: string;
  search?: string;
  limit?: number;
  offset?: number;
  now?: number;
};

const snoozed = (now: number) => sql`coalesce(${schema.messages.snoozedUntil}, 0) > ${now}`;
/** Never opened, or opened before a snooze that has since run out. */
const unread = (now: number) =>
  sql`(${schema.messages.readAt} IS NULL OR (${schema.messages.snoozedUntil} IS NOT NULL AND ${schema.messages.snoozedUntil} <= ${now} AND ${schema.messages.readAt} < ${schema.messages.snoozedUntil}))`;

function inboxWhere(filter: InboxFilter) {
  const view = filter.view ?? "replies";
  const now = filter.now ?? Date.now();
  const search = filter.search?.trim().toLowerCase().replace(/[%_\\]/g, "");
  return and(
    eq(schema.messages.direction, "in"),
    // Hello mail is a shadow: never in any view, "all" included.
    notShadow(),
    view === "snoozed" ? snoozed(now) : sql`NOT ${snoozed(now)}`,
    view === "replies" ? eq(schema.messages.kind, "reply") : undefined,
    view === "unread" ? and(eq(schema.messages.kind, "reply"), unread(now)) : undefined,
    view === "auto" ? eq(schema.messages.kind, "auto_reply") : undefined,
    view === "bounces" ? eq(schema.messages.kind, "bounce") : undefined,
    view === "other" ? eq(schema.messages.kind, "other") : undefined,
    filter.category ? eq(schema.messages.category, filter.category) : undefined,
    filter.campaignId ? eq(schema.messages.campaignId, filter.campaignId) : undefined,
    search ? or(like(schema.messages.fromAddress, `%${search}%`), like(sql`lower(${schema.messages.subject})`, `%${search}%`)) : undefined,
  );
}

export async function listInbox(db: Database, filter: InboxFilter = {}) {
  const where = inboxWhere(filter);
  const rows = await db
    .select({
      id: schema.messages.id,
      fromAddress: schema.messages.fromAddress,
      toAddress: schema.messages.toAddress,
      subject: schema.messages.subject,
      kind: schema.messages.kind,
      category: schema.messages.category,
      unread: sql<number>`${unread(filter.now ?? Date.now())}`,
      readAt: schema.messages.readAt,
      at: schema.messages.at,
      snoozedUntil: schema.messages.snoozedUntil,
      snippet: sql<string>`substr(coalesce(${schema.messages.bodyText}, ''), 1, 200)`,
      campaignId: schema.messages.campaignId,
      campaignName: schema.campaigns.name,
    })
    .from(schema.messages)
    .leftJoin(schema.campaigns, eq(schema.messages.campaignId, schema.campaigns.id))
    .where(where)
    // A reply whose snooze has run out comes back at the top, as if it had just arrived.
    .orderBy(desc(sql`max(${schema.messages.at}, coalesce(${schema.messages.snoozedUntil}, 0))`))
    .limit(Math.min(Math.max(filter.limit ?? 50, 1), 200))
    .offset(Math.max(filter.offset ?? 0, 0));
  const [total] = await db.select({ n: count() }).from(schema.messages).where(where);
  return { messages: rows.map((r) => ({ ...r, unread: Boolean(r.unread) })), total: total?.n ?? 0 };
}

/** Per kind: how many and how many unread, snoozed ones left out. `snoozed` counts those still asleep. */
export async function inboxCounts(db: Database, now = Date.now()) {
  const rows = await db
    .select({
      kind: schema.messages.kind,
      unread: sql<number>`sum(CASE WHEN ${unread(now)} AND NOT ${snoozed(now)} THEN 1 ELSE 0 END)`,
      n: sql<number>`sum(CASE WHEN NOT ${snoozed(now)} THEN 1 ELSE 0 END)`,
      asleep: sql<number>`sum(CASE WHEN ${snoozed(now)} THEN 1 ELSE 0 END)`,
      all: count(),
    })
    .from(schema.messages)
    .where(and(eq(schema.messages.direction, "in"), notShadow()))
    .groupBy(schema.messages.kind);
  // `all` counts snoozed ones too: it only grows when new mail arrives, so the app can tell new mail from a snooze or a mark-unread.
  const out = Object.fromEntries(rows.map((r) => [r.kind, { total: Number(r.n ?? 0), unread: Number(r.unread ?? 0), all: Number(r.all ?? 0) }])) as Record<string, { total: number; unread: number; all?: number }>;
  out.snoozed = { total: rows.reduce((a, r) => a + Number(r.asleep ?? 0), 0), unread: 0 };
  return out;
}

/** The whole conversation with one address, oldest first. */
export async function conversationWith(db: Database, address: string, limit = 100) {
  const email = address.trim().toLowerCase();
  return db
    .select({
      id: schema.messages.id,
      direction: schema.messages.direction,
      kind: schema.messages.kind,
      fromAddress: schema.messages.fromAddress,
      toAddress: schema.messages.toAddress,
      subject: schema.messages.subject,
      bodyText: schema.messages.bodyText,
      status: schema.messages.status,
      deliveryStatus: schema.messages.deliveryStatus,
      deliveryDetail: schema.messages.deliveryDetail,
      category: schema.messages.category,
      at: schema.messages.at,
      campaignName: schema.campaigns.name,
      stepPosition: schema.campaignSteps.position,
    })
    .from(schema.messages)
    .leftJoin(schema.campaigns, eq(schema.messages.campaignId, schema.campaigns.id))
    .leftJoin(schema.campaignSteps, eq(schema.messages.stepId, schema.campaignSteps.id))
    .where(and(or(eq(schema.messages.toAddress, email), eq(schema.messages.fromAddress, email)), notShadow()))
    .orderBy(asc(schema.messages.at))
    .limit(limit);
}

export type ConversationRow = {
  /** The latest matching inbound message from this person: the one the conversation opens on. */
  id: string;
  fromAddress: string;
  toAddress: string;
  subject: string;
  kind: string;
  category: string | null;
  at: number;
  snoozedUntil: number | null;
  unread: boolean;
  /** Unread messages from this person in this view. */
  unreadCount: number;
  messages: number;
  snippet: string;
  campaignId: string | null;
  campaignName: string | null;
  leadId: string | null;
  name: string;
  company: string;
  website: string;
  /** The last word in the conversation, whoever wrote it. */
  last: { direction: "in" | "out"; at: number; snippet: string };
  /** The owner starred this person: pinned above the rest. */
  starred: boolean;
};

/** Starred people (lower-cased addresses), pinned at the top of the conversation list. */
export type StarFilter = { starred?: readonly string[]; starredOnly?: boolean };

/**
 * The replies inbox as conversations, like a messaging app: one row per person,
 * opened on their latest message in the view, newest first. The last word may be
 * the owner's own answer, so that is looked up too.
 */
export async function listConversations(db: Database, filter: InboxFilter & StarFilter = {}): Promise<{ conversations: ConversationRow[]; total: number }> {
  const now = filter.now ?? Date.now();
  const search = filter.search?.trim().toLowerCase().replace(/[%_\\]/g, "");
  const starredJson = JSON.stringify([...new Set((filter.starred ?? []).map((a) => a.trim().toLowerCase()))]);
  const isStarred = sql`lower(${schema.messages.fromAddress}) IN (SELECT value FROM json_each(${starredJson}))`;
  const where = and(
    inboxWhere({ ...filter, search: undefined }),
    filter.starredOnly ? isStarred : undefined,
    search
      ? or(
          like(schema.messages.fromAddress, `%${search}%`),
          like(sql`lower(${schema.messages.subject})`, `%${search}%`),
          sql`${schema.messages.fromAddress} IN (SELECT email FROM leads WHERE lower(first_name || ' ' || last_name || ' ' || company) LIKE ${`%${search}%`})`,
        )
      : undefined,
  );
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const offset = Math.max(filter.offset ?? 0, 0);
  const sortAt = sql`max(${schema.messages.at}, coalesce(${schema.messages.snoozedUntil}, 0))`;
  type Raw = {
    id: string; from_address: string; to_address: string; subject: string; kind: string; category: string | null; at: number; snoozed_until: number | null;
    unread: number; unread_n: number; n: number; snippet: string; starred: number; campaign_id: string | null; campaign_name: string | null; lead_id: string | null; first_name: string | null; last_name: string | null; company: string | null; website: string | null;
  };
  const rows = await db.all<Raw>(sql`
    WITH m AS (
      SELECT ${schema.messages.id} AS id, ${schema.messages.fromAddress} AS from_address, ${schema.messages.toAddress} AS to_address,
        ${schema.messages.subject} AS subject, ${schema.messages.kind} AS kind, ${schema.messages.category} AS category,
        ${schema.messages.at} AS at, ${schema.messages.snoozedUntil} AS snoozed_until, ${schema.messages.campaignId} AS campaign_id,
        substr(coalesce(${schema.messages.bodyText}, ''), 1, 240) AS snippet,
        ${sortAt} AS sort_at,
        CASE WHEN ${isStarred} THEN 1 ELSE 0 END AS starred,
        CASE WHEN ${unread(now)} THEN 1 ELSE 0 END AS unread,
        row_number() OVER (PARTITION BY ${schema.messages.fromAddress} ORDER BY ${sortAt} DESC, ${schema.messages.id} DESC) AS rn,
        count(*) OVER (PARTITION BY ${schema.messages.fromAddress}) AS n,
        sum(CASE WHEN ${unread(now)} THEN 1 ELSE 0 END) OVER (PARTITION BY ${schema.messages.fromAddress}) AS unread_n
      FROM ${schema.messages} WHERE ${where}
    )
    SELECT m.id, m.from_address, m.to_address, m.subject, m.kind, m.category, m.at, m.snoozed_until, m.unread, m.unread_n, m.n, m.snippet, m.campaign_id, m.starred,
      c.name AS campaign_name, l.id AS lead_id, l.first_name, l.last_name, l.company, l.website
    FROM m LEFT JOIN campaigns c ON c.id = m.campaign_id LEFT JOIN leads l ON l.email = m.from_address
    WHERE m.rn = 1 ORDER BY m.starred DESC, m.sort_at DESC, m.id DESC LIMIT ${limit} OFFSET ${offset}
  `);
  const [total] = await db.all<{ n: number }>(sql`SELECT count(DISTINCT ${schema.messages.fromAddress}) AS n FROM ${schema.messages} WHERE ${where}`);
  const addresses = rows.map((r) => r.from_address);
  // The owner's latest answer to each person (SQLite keeps the other columns from the max(at) row).
  const outs = addresses.length
    ? await db.all<{ address: string; at: number; snippet: string }>(sql`
        SELECT to_address AS address, max(at) AS at, substr(coalesce(body_text, ''), 1, 240) AS snippet FROM messages
        WHERE direction = 'out' AND to_address IN (SELECT value FROM json_each(${JSON.stringify(addresses)})) AND kind NOT IN ('probe', 'probe_reply', 'probe_bounce') AND status IN ('sent', 'unknown')
        GROUP BY to_address
      `)
    : [];
  const lastOut = new Map(outs.map((o) => [o.address, o]));
  return {
    total: Number(total?.n ?? 0),
    conversations: rows.map((r) => {
      const out = lastOut.get(r.from_address);
      const at = Number(r.at);
      return {
        id: r.id,
        fromAddress: r.from_address,
        toAddress: r.to_address,
        subject: r.subject,
        kind: r.kind,
        category: r.category,
        at,
        snoozedUntil: r.snoozed_until === null ? null : Number(r.snoozed_until),
        unread: Boolean(r.unread),
        unreadCount: Number(r.unread_n ?? 0),
        messages: Number(r.n ?? 0),
        snippet: r.snippet,
        campaignId: r.campaign_id,
        campaignName: r.campaign_name,
        leadId: r.lead_id,
        name: [r.first_name, r.last_name].filter(Boolean).join(" "),
        company: r.company ?? "",
        website: r.website ?? "",
        last: out && Number(out.at) > at ? { direction: "out" as const, at: Number(out.at), snippet: out.snippet } : { direction: "in" as const, at, snippet: r.snippet },
        starred: Boolean(r.starred),
      };
    }),
  };
}

/**
 * Opening a conversation reads every message in it from that person, not just the
 * newest. Ones still snoozed are left alone; they come back on their own.
 */
export async function markConversationRead(db: Database, address: string, now = Date.now()): Promise<number> {
  const email = address.trim().toLowerCase();
  const res = await db.run(sql`
    UPDATE messages SET read_at = ${now}
    WHERE direction = 'in' AND from_address = ${email} AND kind NOT IN ('probe', 'probe_reply', 'probe_bounce')
      AND coalesce(snoozed_until, 0) <= ${now}
      AND (read_at IS NULL OR (snoozed_until IS NOT NULL AND read_at < snoozed_until))
  `);
  return res.meta?.changes ?? 0;
}

/**
 * Snoozes a whole conversation: every message from that person that is showing now.
 * Only the newest comes back unread when the snooze runs out; the older ones are
 * marked read as of that moment, so the person shows once, with one new message.
 * `until` null wakes the conversation now.
 */
export async function snoozeConversation(db: Database, address: string, until: number | null, newestId: string, now = Date.now()): Promise<number> {
  const email = address.trim().toLowerCase();
  const mine = sql`direction = 'in' AND from_address = ${email} AND kind NOT IN ('probe', 'probe_reply', 'probe_bounce')`;
  if (until === null) {
    const res = await db.run(sql`UPDATE messages SET snoozed_until = NULL WHERE ${mine} AND snoozed_until > ${now}`);
    return res.meta?.changes ?? 0;
  }
  // Messages showing now and ones already asleep (picking a new time for a snoozed conversation moves them all).
  const res = await db.run(sql`
    UPDATE messages SET snoozed_until = ${until}, read_at = CASE WHEN id = ${newestId} THEN read_at ELSE ${until} END
    WHERE ${mine}
  `);
  return res.meta?.changes ?? 0;
}

/** Every campaign a lead is in, with where they are in it. */
export async function leadCampaigns(db: Database, leadId: string) {
  const rows = await db.all<{ campaign_id: string; name: string; status: string; state: string; stop_reason: string | null; steps_sent: number; steps: number; next_due_at: number }>(sql`
    SELECT cl.campaign_id, c.name, c.status, cl.state, cl.stop_reason, cl.steps_sent, cl.next_due_at,
      (SELECT count(*) FROM campaign_steps s WHERE s.campaign_id = cl.campaign_id) AS steps
    FROM campaign_leads cl JOIN campaigns c ON c.id = cl.campaign_id
    WHERE cl.lead_id = ${leadId} ORDER BY cl.added_at DESC
  `);
  return rows.map((r) => ({
    campaignId: r.campaign_id,
    name: r.name,
    campaignStatus: r.status,
    state: r.state,
    stopReason: r.stop_reason,
    stepsSent: Number(r.steps_sent),
    steps: Number(r.steps),
    nextDueAt: Number(r.next_due_at),
  }));
}

/** Emails this app sent through SMTP2GO inboxes since `since` (tests and warm-up included: SMTP2GO counts them too). */
export async function smtp2goSentSince(db: Database, since: number): Promise<number> {
  const [row] = await db.all<{ n: number }>(sql`
    SELECT count(*) AS n FROM messages m JOIN mailboxes b ON b.id = m.mailbox_id
    WHERE b.connector = 'smtp2go' AND m.direction = 'out' AND m.status IN ('sent', 'unknown') AND m.at >= ${since}
  `);
  return Number(row?.n ?? 0);
}

// --- address check (hello emails, 2026-12-02) ---------------------------------

/**
 * Leads waiting for their first campaign email that still need a hello: in a running
 * campaign, nothing sent yet, address not already bad, and no hello yet. Soonest-due first.
 */
export async function probeCandidates(db: Database, limit: number) {
  return db.all<{ id: string; email: string; timezone: string | null }>(sql`
    SELECT l.id, l.email, l.timezone FROM leads l
    WHERE l.probed_at IS NULL AND l.verification IN ('valid', 'risky')
      AND EXISTS (
        SELECT 1 FROM campaign_leads cl JOIN campaigns c ON c.id = cl.campaign_id
        WHERE cl.lead_id = l.id AND cl.state = 'active' AND cl.steps_sent = 0 AND c.status IN ('active', 'paused')
      )
    ORDER BY (SELECT min(cl.next_due_at) FROM campaign_leads cl WHERE cl.lead_id = l.id AND cl.state = 'active'), l.email
    LIMIT ${limit}
  `);
}

export async function markProbed(db: Database, leadId: string, at: number): Promise<void> {
  await db.run(sql`UPDATE leads SET probed_at = ${at}, updated_at = ${at} WHERE id = ${leadId}`);
}

/**
 * Message kinds of the address check: the hello itself and anything that comes back to it. A shadow:
 * left out of the inbox views, every count and every conversation (owner, 2026-12-02).
 */
export const SHADOW_KINDS = { hello: "probe", reply: "probe_reply", bounce: "probe_bounce" } as const;
const SHADOW_LIST = Object.values(SHADOW_KINDS) as string[];
const notShadow = () => notInArray(schema.messages.kind, SHADOW_LIST);

/** Claims a lead's hello before it is sent, so two overlapping runs never send it twice. */
export async function claimProbe(db: Database, leadId: string, at: number): Promise<boolean> {
  const res = await db.run(sql`UPDATE leads SET probed_at = ${at}, updated_at = ${at} WHERE id = ${leadId} AND probed_at IS NULL`);
  return (res.meta?.changes ?? 0) > 0;
}

/** Gives a claimed hello back when the inbox could not send at all (a broken login). */
export async function releaseProbe(db: Database, leadId: string, at: number): Promise<void> {
  await db.run(sql`UPDATE leads SET probed_at = NULL, updated_at = ${at} WHERE id = ${leadId} AND probed_at = ${at}`);
}

/** Hellos sent from an inbox since a time (for the daily cap and the gap between sends). */
export async function probeSendsSince(db: Database, mailboxId: string, since: number): Promise<{ count: number; lastAt: number | null }> {
  const row = await db.get<{ n: number; last: number | null }>(sql`
    SELECT count(*) AS n, max(at) AS last FROM messages
    WHERE direction = 'out' AND kind = 'probe' AND mailbox_id = ${mailboxId} AND at >= ${since}
  `);
  return { count: Number(row?.n ?? 0), lastAt: row?.last === null || row?.last === undefined ? null : Number(row.last) };
}

/** Numbers for the Settings card. */
export async function probeStats(db: Database) {
  const row = await db.get<{ waiting: number; sent: number; bounced: number; listed: number }>(sql`
    SELECT
      (SELECT count(*) FROM leads l WHERE l.probed_at IS NULL AND l.verification IN ('valid', 'risky')
        AND EXISTS (SELECT 1 FROM campaign_leads cl JOIN campaigns c ON c.id = cl.campaign_id
          WHERE cl.lead_id = l.id AND cl.state = 'active' AND cl.steps_sent = 0 AND c.status IN ('active', 'paused'))) AS waiting,
      (SELECT count(*) FROM messages WHERE direction = 'out' AND kind = 'probe' AND status = 'sent') AS sent,
      (SELECT count(*) FROM messages WHERE direction = 'out' AND kind = 'probe' AND delivery_status IN ('bounced_hard', 'rejected')) AS bounced,
      (SELECT count(*) FROM leads l WHERE l.verification_detail = ${LISTED_ON_SITE}
        AND EXISTS (SELECT 1 FROM campaign_leads cl WHERE cl.lead_id = l.id AND cl.state = 'active' AND cl.steps_sent = 0)) AS listed
  `);
  // Every hello that bounced, for the owner to look up a better address by hand.
  const bouncedList = await db.all<{ address: string; detail: string | null; at: number; company: string | null; website: string | null }>(sql`
    SELECT m.to_address AS address, m.delivery_detail AS detail, m.at, l.company, l.website FROM messages m LEFT JOIN leads l ON l.id = m.lead_id
    WHERE m.direction = 'out' AND m.kind = 'probe' AND m.delivery_status IN ('bounced_hard', 'rejected')
    ORDER BY m.at DESC LIMIT 500
  `);
  return { waiting: Number(row?.waiting ?? 0), sent: Number(row?.sent ?? 0), bounced: Number(row?.bounced ?? 0), listedOnSite: Number(row?.listed ?? 0), bouncedList };
}
