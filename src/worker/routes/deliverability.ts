import { Hono } from "hono";
import { z } from "zod";
import { deliverabilityOverview, runAutoPause, startPlacementTest } from "../deliverability";
import type { AppContext } from "../env";
import { audit, listPlacementTests } from "../store";

export const deliverabilityRoute = new Hono<AppContext>()
  .get("/", async (c) => c.json(await deliverabilityOverview(c.get("db"), Date.now())))
  .get("/placement", async (c) => c.json(await listPlacementTests(c.get("db"))))

  /** Sends real emails, but only between the owner's own inboxes. */
  .post("/placement", async (c) => {
    const parsed = z
      .object({ senderIds: z.array(z.string().max(40)).min(1, "Choose at least one inbox to test.").max(50), subject: z.string().trim().min(1).max(300), bodyText: z.string().trim().min(1).max(20_000) })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "Give a subject and a body." }, 400);
    const db = c.get("db");
    const result = await startPlacementTest(c.env, db, parsed.data);
    if (!result.ok) return c.json({ error: result.error }, 409);
    await audit(db, { actor: `user:${c.get("user")!.id}`, action: "placement.request", entity: "placement_test", entityId: result.testId });
    return c.json(result, 201);
  })

  /** Runs the pause rules now instead of waiting for the next check. */
  .post("/check", async (c) => c.json({ paused: await runAutoPause(c.env, c.get("db"), Date.now()) }));
