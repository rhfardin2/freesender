import { Hono } from "hono";
import { z } from "zod";
import { isEmailAddress } from "../../core/content/html";
import { csvCell } from "../csv";
import type { AppContext } from "../env";
import {
  addSuppression,
  allSuppressions,
  audit,
  importLegacyMessages,
  importSuppressions,
  ledgerCounts,
  listMessages,
  listSuppressions,
  removeSuppression,
} from "../store";

const DOMAIN = /^([a-z0-9-]+\.)+[a-z]{2,}$/;
const reason = z.enum(["opt_out", "bounce", "complaint", "replied", "manual"]);

const suppression = z
  .object({
    kind: z.enum(["email", "domain"]),
    value: z.string().trim().toLowerCase().max(254),
    reason: reason.default("manual"),
    note: z.string().max(500).nullish(),
    source: z.string().max(200).nullish(),
  })
  .refine((s) => (s.kind === "email" ? isEmailAddress(s.value) : DOMAIN.test(s.value)), {
    path: ["value"],
    message: "Enter a full email address, or a domain like example.com",
  });

export const suppressionsRoute = new Hono<AppContext>()
  .get("/export", async (c) => {
    const rows = await allSuppressions(c.get("db"));
    const lines = ["kind,value,reason,note,source,added"];
    for (const r of rows) lines.push([r.kind, r.value, r.reason, r.note, r.source, r.createdAt.toISOString()].map(csvCell).join(","));
    const day = new Date().toISOString().slice(0, 10);
    return new Response(lines.join("\r\n") + "\r\n", {
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="do-not-contact-${day}.csv"`, "Cache-Control": "no-store" },
    });
  })
  /** Many rows at once, from a CSV the browser has already read. Rows that are not an address or a domain are counted and skipped. */
  .post("/bulk", async (c) => {
    const body = z.object({ rows: z.array(z.unknown()).max(1000) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "Send at most 1,000 rows at a time." }, 400);
    const good = [];
    let skipped = 0;
    for (const raw of body.data.rows) {
      const row = z.object({ value: z.string().max(254), reason: z.string().max(40).optional(), note: z.string().max(500).nullish() }).safeParse(raw);
      if (!row.success) {
        skipped += 1;
        continue;
      }
      // "@company.com" means the whole domain.
      const value = row.data.value.trim().toLowerCase().replace(/^mailto:/, "").replace(/^@/, "");
      const parsed = suppression.safeParse({
        kind: value.includes("@") ? "email" : "domain",
        value,
        reason: reason.safeParse(row.data.reason?.trim().toLowerCase()).success ? row.data.reason!.trim().toLowerCase() : "manual",
        note: row.data.note || null,
        source: "csv upload",
      });
      if (parsed.success) good.push({ ...parsed.data, note: parsed.data.note ?? null, source: parsed.data.source ?? null });
      else skipped += 1;
    }
    const db = c.get("db");
    const added = await importSuppressions(db, good);
    await audit(db, { actor: `user:${c.get("user")!.id}`, action: "suppression.import", entity: "suppression", detail: { added, alreadyListed: good.length - added, skipped } });
    return c.json({ added, alreadyListed: good.length - added, skipped });
  })
  .get("/", async (c) => {
    const limit = Number(c.req.query("limit") ?? "100");
    return c.json(await listSuppressions(c.get("db"), { search: c.req.query("search"), limit: Number.isFinite(limit) ? limit : 100 }));
  })
  .post("/", async (c) => {
    const parsed = suppression.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Not valid.", fields: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
    }
    const db = c.get("db");
    const added = await addSuppression(db, { ...parsed.data, source: parsed.data.source ?? "dashboard" });
    if (added) await audit(db, { actor: `user:${c.get("user")!.id}`, action: "suppression.add", entity: "suppression", detail: { kind: parsed.data.kind, reason: parsed.data.reason } });
    return c.json({ added });
  })
  .delete("/:id", async (c) => {
    const db = c.get("db");
    const removed = await removeSuppression(db, c.req.param("id"));
    if (!removed) return c.json({ error: "Not found." }, 404);
    await audit(db, { actor: `user:${c.get("user")!.id}`, action: "suppression.remove", entity: "suppression", entityId: c.req.param("id") });
    return c.json({ ok: true });
  });

const messageId = z.string().max(400).regex(/^<[^<>\s]+>$/).nullable();

const legacyBatch = z.object({
  messages: z
    .array(
      z.object({
        id: z.string().regex(/^leg_[a-f0-9]{24}$/),
        fromAddress: z.string().trim().toLowerCase().refine(isEmailAddress),
        toAddress: z.string().trim().toLowerCase().refine(isEmailAddress),
        subject: z.string().max(500),
        messageId,
        inReplyTo: messageId,
        providerId: z.string().max(100).nullable(),
        at: z.number().int().min(1_600_000_000_000).max(4_102_444_800_000),
        legacyLeadId: z.string().max(100).nullable(),
        source: z.string().max(300),
      }),
    )
    .max(500)
    .default([]),
  suppressions: z.array(suppression).max(500).default([]),
});

export const importRoute = new Hono<AppContext>().post("/legacy", async (c) => {
  const parsed = legacyBatch.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return c.json({ error: `The file has a row the app cannot read (${first?.path.join(".")}: ${first?.message}).` }, 400);
  }
  const db = c.get("db");
  const messagesAdded = await importLegacyMessages(db, parsed.data.messages);
  const suppressionsAdded = await importSuppressions(db, parsed.data.suppressions);
  if (messagesAdded || suppressionsAdded) {
    await audit(db, { actor: `user:${c.get("user")!.id}`, action: "import.legacy", detail: { messagesAdded, suppressionsAdded } });
  }
  return c.json({ messagesAdded, suppressionsAdded });
});

export const messagesRoute = new Hono<AppContext>()
  .get("/", async (c) => {
    const direction = c.req.query("direction");
    const limit = Number(c.req.query("limit") ?? "50");
    return c.json(
      await listMessages(c.get("db"), {
        direction: direction === "in" || direction === "out" ? direction : undefined,
        limit: Number.isFinite(limit) ? limit : 50,
      }),
    );
  })
  .get("/counts", async (c) => c.json(await ledgerCounts(c.get("db"))));
