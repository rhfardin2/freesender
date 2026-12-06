import { Hono } from "hono";
import { isTimezone } from "../../core/leads/timezone";
import { replyTemplatesSchema, settingsSchema } from "../../core/settings";
import type { AppContext } from "../env";
import { audit, getMailbox, getSettings, listAudit, probeStats, saveSettings } from "../store";

export const settingsRoute = new Hono<AppContext>()
  .get("/", async (c) => c.json(await getSettings(c.get("db"))))
  /** The address check's numbers for the Settings card. */
  .get("/probe", async (c) => c.json({ ...(await probeStats(c.get("db"))), smtp2goBounceReports: Boolean(c.env.SMTP2GO_WEBHOOK_SECRET) }))
  .put("/", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = settingsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: "Some settings are not valid.",
          fields: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
        400,
      );
    }
    // Checked here, not in the schema: a stored zone that stopped being valid must not reset every other setting on read.
    if (!isTimezone(parsed.data.timezone)) {
      return c.json({ error: "Some settings are not valid.", fields: [{ path: "timezone", message: "Use a zone like Asia/Dhaka or America/New_York" }] }, 400);
    }
    const db = c.get("db");
    if (parsed.data.probeMailboxId && !(await getMailbox(db, parsed.data.probeMailboxId))) {
      return c.json({ error: "Some settings are not valid.", fields: [{ path: "probeMailboxId", message: "That inbox no longer exists" }] }, 400);
    }
    // Saved replies and stars have their own endpoints; an older copy of them in this form must not undo them.
    const { replyTemplates, starred } = await getSettings(db);
    const saved = await saveSettings(db, { ...parsed.data, replyTemplates, starred });
    await audit(db, { actor: `user:${c.get("user")!.id}`, action: "settings.update", entity: "settings" });
    return c.json(saved);
  })
  .put("/reply-templates", async (c) => {
    const parsed = replyTemplatesSchema.safeParse((await c.req.json().catch(() => null))?.templates);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "Those saved replies are not valid." }, 400);
    const db = c.get("db");
    const saved = await saveSettings(db, { ...(await getSettings(db)), replyTemplates: parsed.data });
    await audit(db, { actor: `user:${c.get("user")!.id}`, action: "settings.reply_templates", entity: "settings", detail: { count: parsed.data.length } });
    return c.json(saved.replyTemplates);
  });

export const auditRoute = new Hono<AppContext>().get("/", async (c) => {
  const limit = Number(c.req.query("limit") ?? "100");
  return c.json(await listAudit(c.get("db"), Number.isFinite(limit) ? limit : 100));
});
