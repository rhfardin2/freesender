import { Hono } from "hono";
import { z } from "zod";
import { domainOf, isEmailAddress } from "../../core/content/html";
import { checkAddresses } from "../address-check";
import { isTimezone } from "../../core/leads/timezone";

import { csvResponse, toCsv } from "../csv";
import type { AppContext } from "../env";
import {
  addLeadsToList,
  audit,
  emailsInUnreviewedCampaigns,
  getLeadList,
  leadIdsMatching,
  leadsForExport,
  suppressLeads,
  type LeadFilter,
  countUnverified,
  markLookupFailed,
  createLeadList,
  getLead,
  importLeads,
  isSuppressed,
  leadCounts,
  leadTimeline,
  listLeadLists,
  listLeads,
  nextUnverified,
  saveVerifications,
  updateLead,
} from "../store";

const short = z.string().trim().max(300).optional();
const leadInput = z.object({
  email: z.string().trim().toLowerCase().refine(isEmailAddress),
  firstName: short,
  lastName: short,
  company: short,
  website: short,
  phone: short,
  city: short,
  state: short,
  country: short,
  timezone: short,
  custom: z.record(z.string().regex(/^[a-z0-9_]{1,60}$/), z.string().max(20_000)).default({}),
});

const importSchema = z.object({
  listId: z.string().max(40).nullish(),
  listName: z.string().trim().max(120).optional(),
  updateExisting: z.boolean().default(false),
  leads: z.array(leadInput).min(1).max(500),
});

const patchSchema = z.object({
  firstName: short,
  lastName: short,
  company: short,
  website: short,
  phone: short,
  city: short,
  state: short,
  country: short,
  timezone: z.union([z.string().refine(isTimezone, "Use a zone like America/Chicago"), z.literal("").transform(() => null), z.null()]).optional(),
  notes: z.string().max(5000).optional(),
  custom: z.record(z.string().regex(/^[a-z0-9_]{1,60}$/), z.string().max(20_000)).optional(),
});

/** Mail-server lookups per request. Each is one outbound request. */
/** A Worker request may make 50 outside calls on the free plan; each domain takes about four (MX, server address, registry). */
const DOMAINS_PER_CALL = 4;
/** Most leads one bulk action (or one "select all") covers. */
const BULK_MAX = 5000;

/** Signed in with an API key (a script), not the owner in the dashboard. */
const isApiKey = (c: { get: (k: "user") => { id: string } | null }) => c.get("user")?.id.startsWith("api:") ?? false;

const filterFrom = (q: Record<string, string>): LeadFilter => ({
  listId: q.listId || undefined,
  search: q.search || undefined,
  verification: q.verification || undefined,
});

export const leadsRoute = new Hono<AppContext>()
  .get("/", async (c) => {
    const q = c.req.query();
    const num = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) ? Number(v) : d);
    return c.json(
      await listLeads(c.get("db"), {
        listId: q.listId || undefined,
        search: q.search || undefined,
        verification: q.verification || undefined,
        limit: num(q.limit, 50),
        offset: num(q.offset, 0),
      }),
    );
  })
  .get("/lists", async (c) => c.json(await listLeadLists(c.get("db"))))
  .get("/counts", async (c) => c.json(await leadCounts(c.get("db"))))

  /** Ids of everything that matches the filters (up to 5,000), for "select all". */
  .get("/ids", async (c) => {
    return c.json(await leadIdsMatching(c.get("db"), filterFrom(c.req.query()), BULK_MAX));
  })

  /** The leads that match the filters, every column and merge tag, as a spreadsheet. */
  .get("/export.csv", async (c) => {
    const rows = await leadsForExport(c.get("db"), filterFrom(c.req.query()));
    const customKeys = [...new Set(rows.flatMap((r) => Object.keys(r.custom ?? {})))].sort();
    const base = ["email", "first_name", "last_name", "company", "website", "phone", "city", "state", "country", "timezone", "provider", "verification", "notes", "added_at"] as const;
    const body = toCsv(
      [...base, ...customKeys],
      rows.map((r) => [
        r.email,
        r.firstName,
        r.lastName,
        r.company,
        r.website,
        r.phone,
        r.city,
        r.state,
        r.country,
        r.timezone,
        r.provider,
        r.verification,
        r.notes,
        r.createdAt,
        ...customKeys.map((k) => r.custom?.[k] ?? ""),
      ]),
    );
    return csvResponse(body, `leads-${new Date().toISOString().slice(0, 10)}.csv`);
  })

  /** One action on many leads: put them on a list, or on the do-not-contact list. */
  .post("/bulk", async (c) => {
    const parsed = z
      .discriminatedUnion("action", [
        z.object({ action: z.literal("add_to_list"), leadIds: z.array(z.string().max(40)).min(1).max(BULK_MAX), listId: z.string().max(40).optional(), listName: z.string().trim().min(1).max(120).optional() }),
        z.object({ action: z.literal("suppress"), leadIds: z.array(z.string().max(40)).min(1).max(BULK_MAX) }),
      ])
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Choose some leads and what to do with them." }, 400);
    const db = c.get("db");
    const body = parsed.data;
    const actor = `user:${c.get("user")!.id}`;
    if (body.action === "add_to_list") {
      const list = body.listId ? await getLeadList(db, body.listId) : body.listName ? await createLeadList(db, body.listName) : null;
      if (!list) return c.json({ error: "Choose a list, or name a new one." }, 400);
      const added = await addLeadsToList(db, list.id, body.leadIds);
      await audit(db, { actor, action: "leads.add_to_list", entity: "lead_list", entityId: list.id, detail: { added, chosen: body.leadIds.length } });
      return c.json({ listId: list.id, added, alreadyOnList: body.leadIds.length - added });
    }
    const result = await suppressLeads(db, body.leadIds, "Marked do-not-contact from the leads page.");
    await audit(db, { actor, action: "suppression.add", entity: "suppression", detail: { ...result, chosen: body.leadIds.length, via: "leads" } });
    return c.json(result);
  })

  .post("/import", async (c) => {
    const parsed = importSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return c.json({ error: `A row could not be read (${first?.path.join(".")}: ${first?.message}).` }, 400);
    }
    const db = c.get("db");
    const { leads, updateExisting, listName } = parsed.data;
    let listId = parsed.data.listId ?? null;
    if (!listId && listName) listId = (await createLeadList(db, listName)).id;
    // A key may add leads, but not rewrite the data of someone a started "once" campaign is emailing: nobody would see the result.
    const locked = updateExisting && isApiKey(c) ? await emailsInUnreviewedCampaigns(db, leads.map((l) => l.email)) : new Set<string>();
    const free = leads.filter((l) => !locked.has(l.email));
    const kept = leads.filter((l) => locked.has(l.email));
    const result = await importLeads(db, free, { listId, updateExisting });
    if (kept.length > 0) {
      const r = await importLeads(db, kept, { listId, updateExisting: false });
      result.added += r.added;
      result.alreadyThere += r.alreadyThere + r.updated;
    }
    if (result.added || result.updated) {
      await audit(db, { actor: `user:${c.get("user")!.id}`, action: "leads.import", entity: "lead_list", entityId: listId ?? undefined, detail: result });
    }
    return c.json({ ...result, listId, ...(kept.length ? { notUpdated: kept.length } : {}) });
  })

  /** Checks a batch of unchecked addresses. The dashboard calls it until `remaining` is 0. */
  .post("/verify", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { listId?: string };
    const db = c.get("db");
    const batch = await nextUnverified(db, DOMAINS_PER_CALL, body.listId);
    const results = await checkAddresses(fetch, batch, { site: true });
    // A failed lookup leaves the lead unchecked; do not write it back or the loop would never end.
    const settled = results.filter((r) => r.status !== "unchecked");
    await saveVerifications(db, settled);
    await markLookupFailed(db, results.filter((r) => r.status === "unchecked").map((r) => r.id));
    const remaining = await countUnverified(db, body.listId);
    return c.json({ checked: settled.length, lookupFailed: results.length - settled.length, remaining, stillUnchecked: remaining });
  })

  .get("/:id", async (c) => {
    const db = c.get("db");
    const lead = await getLead(db, c.req.param("id"));
    if (!lead) return c.json({ error: "Lead not found." }, 404);
    const [timeline, suppression] = await Promise.all([leadTimeline(db, lead.email), isSuppressed(db, lead.email)]);
    return c.json({ lead, timeline, suppression });
  })

  .patch("/:id", async (c) => {
    const db = c.get("db");
    const lead = await getLead(db, c.req.param("id"));
    if (!lead) return c.json({ error: "Lead not found." }, 404);
    const parsed = patchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Check the highlighted fields.", fields: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
    }
    if (isApiKey(c) && (await emailsInUnreviewedCampaigns(db, [lead.email])).size > 0) {
      return c.json({ error: "This lead is in a started campaign that sends without a per-day approval, so an API key cannot change their details." }, 403);
    }
    const { custom, ...rest } = parsed.data;
    await updateLead(db, lead.id, { ...rest, ...(custom ? { custom: { ...lead.custom, ...custom } } : {}) });
    return c.json({ ok: true });
  });
