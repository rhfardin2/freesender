import { Hono } from "hono";
import { z } from "zod";
import { aiEnabled, draftReply } from "../ai";
import { listBackups, runBackup } from "../backup";
import type { AppContext } from "../env";
import {
  audit,
  conversationWith,
  createApiKey,
  createWebhook,
  getLeadByEmail,
  getMessage,
  getSettings,
  listApiKeys,
  listWebhooks,
  recentDeliveries,
  revokeApiKey,
  setWebhookActive,
} from "../store";
import { isSafeWebhookUrl, WEBHOOK_EVENTS } from "../webhooks";

const actor = (c: { get: (k: "user") => { id: string } | null }) => `user:${c.get("user")!.id}`;

export const keysRoute = new Hono<AppContext>()
  .get("/", async (c) => c.json(await listApiKeys(c.get("db"))))
  .post("/", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    const db = c.get("db");
    const created = await createApiKey(db, typeof body.name === "string" ? body.name : "");
    await audit(db, { actor: actor(c), action: "api_key.create", entity: "api_key", entityId: created.id });
    // The only response that ever contains the key.
    return c.json(created, 201);
  })
  .delete("/:id", async (c) => {
    const db = c.get("db");
    if (!(await revokeApiKey(db, c.req.param("id")))) return c.json({ error: "Key not found, or already revoked." }, 404);
    await audit(db, { actor: actor(c), action: "api_key.revoke", entity: "api_key", entityId: c.req.param("id") });
    return c.json({ ok: true });
  });

export const webhooksRoute = new Hono<AppContext>()
  .get("/", async (c) => c.json({ webhooks: await listWebhooks(c.get("db")), events: WEBHOOK_EVENTS }))
  .post("/", async (c) => {
    const parsed = z
      .object({ url: z.string().trim().max(500).refine(isSafeWebhookUrl, "Use a public https:// address"), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, "Choose at least one event") })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "Not valid.", fields: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
    const db = c.get("db");
    const created = await createWebhook(db, parsed.data.url, parsed.data.events);
    await audit(db, { actor: actor(c), action: "webhook.create", entity: "webhook", entityId: created.id });
    return c.json(created, 201);
  })
  .patch("/:id", async (c) => {
    const parsed = z.object({ active: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Say whether the webhook is on or off." }, 400);
    if (!(await setWebhookActive(c.get("db"), c.req.param("id"), parsed.data.active))) return c.json({ error: "Webhook not found." }, 404);
    return c.json({ ok: true });
  })
  .get("/:id/deliveries", async (c) => c.json(await recentDeliveries(c.get("db"), c.req.param("id"))));

export const aiRoute = new Hono<AppContext>()
  .get("/status", (c) => c.json({ enabled: aiEnabled(c.env) }))
  /** A draft for the owner to edit. It is returned to the browser and never sent by the app. */
  .post("/draft-reply", async (c) => {
    const parsed = z.object({ messageId: z.string().max(40) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Say which message to answer." }, 400);
    const db = c.get("db");
    const message = await getMessage(db, parsed.data.messageId);
    if (!message || message.direction !== "in") return c.json({ error: "Message not found." }, 404);
    const [conversation, lead, settings] = await Promise.all([conversationWith(db, message.fromAddress, 20), getLeadByEmail(db, message.fromAddress), getSettings(db)]);
    const result = await draftReply(c.env, {
      senderName: settings.senderName,
      leadName: lead ? [lead.firstName, lead.lastName].filter(Boolean).join(" ") : "",
      company: lead?.company ?? "",
      conversation: conversation.filter((m) => m.kind !== "warmup" && m.kind !== "placement").map((m) => ({ direction: m.direction as "in" | "out", subject: m.subject, text: m.bodyText ?? "" })),
    });
    if (!result.ok) return c.json({ error: result.error }, aiEnabled(c.env) ? 502 : 409);
    return c.json({ text: result.text });
  });

export const backupRoute = new Hono<AppContext>()
  .get("/", async (c) => c.json(await listBackups(c.env)))
  .post("/", async (c) => {
    const summary = await runBackup(c.env);
    await audit(c.get("db"), { actor: actor(c), action: "backup.run", detail: summary });
    return c.json(summary);
  });
