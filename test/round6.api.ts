import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/**
 * Stars in the replies inbox and the Sent-folder check (2026-12-05).
 * Registered last from api.test.ts.
 */

const BASE = "http://localhost:8795";
const HOUR = 3_600_000;

type Conversation = { id: string; fromAddress: string; starred: boolean };

export function registerRound6(getCookie: () => string) {
  const call = (path: string, method = "GET", body?: unknown) =>
    SELF.fetch(`${BASE}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: getCookie() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async <T>(path: string, method = "GET", body?: unknown) => (await call(path, method, body)).json<T>();
  const list = async (extra = "") =>
    (await json<{ conversations: Conversation[] }>(`/inbox/conversations?view=all&search=r6star.test${extra}`)).conversations;
  const message = (id: string, direction: "in" | "out", from: string, to: string, at: number, kind = direction === "in" ? "reply" : "manual", mailboxId: string | null = null) =>
    env.DB.prepare(
      `INSERT INTO messages (id, direction, mailbox_id, from_address, to_address, subject, message_id, kind, status, at, body_text, created_at)
       VALUES (?, ?, ?, ?, ?, 'r6', ?, ?, ?, ?, 'hi', ?)`,
    )
      .bind(id, direction, mailboxId, from, to, `<${id}@r6.test>`, kind, direction === "in" ? "received" : "sent", at, Date.now())
      .run();

  describe("stars and the Sent check (2026-12-05)", () => {
    const now = Date.now();

    it("pins a starred person above newer conversations, and the settings form cannot undo it", async () => {
      await message("msg_r6_old", "in", "Old@R6star.test", "me@sender.test", now - 5 * HOUR);
      await message("msg_r6_new", "in", "new@r6star.test", "me@sender.test", now - HOUR);
      expect((await list()).map((c) => c.fromAddress)).toEqual(["new@r6star.test", "Old@R6star.test"]);

      const res = await call("/inbox/msg_r6_old/star", "POST", { starred: true });
      expect(res.status).toBe(200);
      const rows = await list();
      expect(rows.map((c) => [c.fromAddress, c.starred])).toEqual([
        ["Old@R6star.test", true],
        ["new@r6star.test", false],
      ]);
      expect((await list("&starred=1")).map((c) => c.fromAddress)).toEqual(["Old@R6star.test"]);
      expect((await json<{ starred: { total: number } }>("/inbox/counts")).starred.total).toBeGreaterThanOrEqual(1);

      // Saving the whole settings form with an old copy keeps the star.
      const settings = await json<Record<string, unknown>>("/settings");
      expect((await call("/settings", "PUT", { ...settings, starred: [] })).status).toBe(200);
      expect((await list("&starred=1")).map((c) => c.fromAddress)).toEqual(["Old@R6star.test"]);

      expect((await call("/inbox/msg_r6_old/star", "POST", { starred: false })).status).toBe(200);
      expect((await list("&starred=1")).length).toBe(0);
      expect((await list())[0]!.fromAddress).toBe("new@r6star.test");
      // Only inbox mail can be starred.
      expect((await call("/inbox/msg_nope/star", "POST", { starred: true })).status).toBe(404);
    });

    it("looks up a sent reply in its inbox's Sent folder, and says when the inbox cannot tell", async () => {
      const { mailboxes: boxes } = await json<{ mailboxes: { id: string; address: string; connector: string }[] }>("/mailboxes");
      const dry = boxes.find((b) => b.connector === "dryrun")!;
      await message("msg_r6_sent", "out", dry.address, "new@r6star.test", now - 30 * 60_000, "manual", dry.id);
      const res = await json<{ found: boolean | null; inbox: string | null }>("/inbox/sent-check/msg_r6_sent");
      expect(res).toEqual({ found: null, inbox: dry.address });
      // An inbound email is not something that was sent.
      expect((await call("/inbox/sent-check/msg_r6_new")).status).toBe(404);
    });
  });
}
