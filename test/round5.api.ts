import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/**
 * The messaging inbox (2026-12-04): replies grouped into one conversation per
 * person, read and snoozed as a whole, plus the Overview's "Today" numbers.
 * Registered last from api.test.ts.
 */

const BASE = "http://localhost:8795";
const HOUR = 3_600_000;

type Conversation = {
  id: string;
  fromAddress: string;
  name: string;
  company: string;
  unreadCount: number;
  messages: number;
  category: string | null;
  last: { direction: "in" | "out"; snippet: string };
};

export function registerRound5(getCookie: () => string) {
  const call = (path: string, method = "GET", body?: unknown) =>
    SELF.fetch(`${BASE}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: getCookie() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async <T>(path: string, method = "GET", body?: unknown) => (await call(path, method, body)).json<T>();
  const list = async (view: string, search = "r5chat.test") =>
    (await json<{ conversations: Conversation[]; total: number }>(`/inbox/conversations?view=${view}&search=${encodeURIComponent(search)}`)).conversations;
  const message = (m: { id: string; direction: "in" | "out"; from: string; to: string; kind: string; at: number; body: string; read?: number | null; category?: string | null; status?: string; delivery?: string | null }) =>
    env.DB.prepare(
      `INSERT INTO messages (id, direction, from_address, to_address, subject, kind, status, delivery_status, at, body_text, read_at, category, lead_id, created_at)
       VALUES (?, ?, ?, ?, 'hello there', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(m.id, m.direction, m.from, m.to, m.kind, m.status ?? (m.direction === "in" ? "received" : "sent"), m.delivery ?? null, m.at, m.body, m.read ?? null, m.category ?? null, m.direction === "in" && m.from === "dana@r5chat.test" ? "lead_r5_dana" : null, Date.now())
      .run();

  describe("messaging inbox (2026-12-04)", () => {
    const now = Date.now();

    it("shows one conversation per person, newest first, with the lead's name and the unread count", async () => {
      await env.DB.prepare(
        `INSERT INTO leads (id, email, first_name, last_name, company, custom, notes, created_at, updated_at) VALUES ('lead_r5_dana', 'dana@r5chat.test', 'Dana', 'Whit', 'Prairie Stone', '{}', '', ?, ?)`,
      )
        .bind(now, now)
        .run();
      await message({ id: "msg_r5_out1", direction: "out", from: "me@sender.test", to: "dana@r5chat.test", kind: "campaign", at: now - 10 * HOUR, body: "hey dana", delivery: "delivered" });
      await message({ id: "msg_r5_in1", direction: "in", from: "dana@r5chat.test", to: "me@sender.test", kind: "reply", at: now - 8 * HOUR, body: "yes please", read: now - 7 * HOUR, category: "interested" });
      await message({ id: "msg_r5_in2", direction: "in", from: "dana@r5chat.test", to: "me@sender.test", kind: "reply", at: now - 2 * HOUR, body: "how much?" });
      await message({ id: "msg_r5_in3", direction: "in", from: "dana@r5chat.test", to: "me@sender.test", kind: "reply", at: now - HOUR, body: "and when?" });
      // A shadow answer to the address check: never part of a conversation.
      await message({ id: "msg_r5_probe", direction: "in", from: "dana@r5chat.test", to: "burner@sender.test", kind: "probe_reply", at: now - 30 * 60_000, body: "who is this" });
      await message({ id: "msg_r5_other", direction: "in", from: "omar@r5chat.test", to: "me@sender.test", kind: "reply", at: now - 3 * HOUR, body: "not for us", read: now - HOUR, category: "not_interested" });

      const rows = await list("replies");
      expect(rows.map((r) => r.fromAddress)).toEqual(["dana@r5chat.test", "omar@r5chat.test"]);
      const dana = rows[0]!;
      expect(dana.id).toBe("msg_r5_in3");
      expect(dana.name).toBe("Dana Whit");
      expect(dana.company).toBe("Prairie Stone");
      expect(dana.messages).toBe(3);
      expect(dana.unreadCount).toBe(2);
      expect(dana.last).toMatchObject({ direction: "in", snippet: "and when?" });
      expect(rows[1]!.unreadCount).toBe(0);

      // The lead's name finds them too, and the unread view holds only people with something unread.
      expect((await list("replies", "prairie stone")).map((r) => r.fromAddress)).toEqual(["dana@r5chat.test"]);
      expect((await list("unread")).map((r) => r.fromAddress)).toEqual(["dana@r5chat.test"]);
      // The label filter matches on the label of a message in the view.
      const res = await json<{ conversations: Conversation[] }>(`/inbox/conversations?view=replies&category=not_interested&search=r5chat.test`);
      expect(res.conversations.map((r) => r.fromAddress)).toEqual(["omar@r5chat.test"]);
    });

    it("opening a conversation reads all of it; marking it unread flags only the newest message", async () => {
      expect((await call("/inbox/msg_r5_in3/read-thread", "POST", { read: true })).status).toBe(200);
      expect((await list("replies"))[0]!.unreadCount).toBe(0);
      const probe = await env.DB.prepare("SELECT read_at FROM messages WHERE id = 'msg_r5_probe'").first<{ read_at: number | null }>();
      expect(probe!.read_at).toBeNull();

      expect((await call("/inbox/msg_r5_in3/read-thread", "POST", { read: false })).status).toBe(200);
      const dana = (await list("replies"))[0]!;
      expect(dana.unreadCount).toBe(1);
      expect((await call("/inbox/msg_r5_in3/read-thread", "POST", {})).status).toBe(400);
      await call("/inbox/msg_r5_in3/read-thread", "POST", { read: true });
    });

    it("the owner's own answer is the last word in the list", async () => {
      await message({ id: "msg_r5_manual", direction: "out", from: "me@sender.test", to: "dana@r5chat.test", kind: "manual", at: now - 10 * 60_000, body: "it is $900" });
      const dana = (await list("replies"))[0]!;
      expect(dana.last).toMatchObject({ direction: "out", snippet: "it is $900" });
      // A failed send is not the last word.
      await message({ id: "msg_r5_failed", direction: "out", from: "me@sender.test", to: "dana@r5chat.test", kind: "manual", at: now - 5 * 60_000, body: "oops", status: "failed" });
      expect((await list("replies"))[0]!.last.snippet).toBe("it is $900");
    });

    it("snoozing hides the whole conversation and brings it back with one unread message", async () => {
      const until = Date.now() + 3 * HOUR;
      expect((await call("/inbox/msg_r5_in3/snooze-thread", "POST", { until })).status).toBe(200);
      expect((await list("replies")).map((r) => r.fromAddress)).toEqual(["omar@r5chat.test"]);
      expect((await list("snoozed")).map((r) => r.fromAddress)).toEqual(["dana@r5chat.test"]);

      // Time passes: the snooze runs out.
      await env.DB.prepare("UPDATE messages SET snoozed_until = ? WHERE from_address = 'dana@r5chat.test' AND snoozed_until IS NOT NULL").bind(Date.now() - 1000).run();
      await env.DB.prepare("UPDATE messages SET read_at = ? WHERE from_address = 'dana@r5chat.test' AND id <> 'msg_r5_in3' AND snoozed_until IS NOT NULL").bind(Date.now() - 1000).run();
      // The newest one was read before it was snoozed.
      await env.DB.prepare("UPDATE messages SET read_at = ? WHERE id = 'msg_r5_in3'").bind(Date.now() - 5000).run();
      const back = await list("replies");
      expect(back[0]!.fromAddress).toBe("dana@r5chat.test");
      expect(back[0]!.unreadCount).toBe(1);

      // Snooze and wake it by hand.
      await call("/inbox/msg_r5_in3/snooze-thread", "POST", { until: Date.now() + HOUR });
      expect((await list("replies")).map((r) => r.fromAddress)).toEqual(["omar@r5chat.test"]);
      await call("/inbox/msg_r5_in3/snooze-thread", "POST", { until: null });
      expect((await list("replies")).map((r) => r.fromAddress)).toContain("dana@r5chat.test");
      expect((await call("/inbox/msg_r5_in3/snooze-thread", "POST", { until: Date.now() - 1000 })).status).toBe(400);
    });

    it("hello mail stays a shadow in every view, the counts and the message route", async () => {
      await message({ id: "msg_r5_probeonly", direction: "in", from: "ghost@r5chat.test", to: "burner@sender.test", kind: "probe_reply", at: Date.now() - 60_000, body: "yes" });
      expect((await list("all")).map((r) => r.fromAddress)).not.toContain("ghost@r5chat.test");
      expect((await list("all", "ghost")).length).toBe(0);
      const counts = await json<Record<string, unknown>>("/inbox/counts");
      expect(counts.probe_reply).toBeUndefined();
      expect((await call("/inbox/msg_r5_probeonly")).status).toBe(404);
      expect((await call("/inbox/msg_r5_probeonly/read-thread", "POST", { read: true })).status).toBe(404);
    });

    it("picking a new time for a snoozed conversation moves the whole snooze", async () => {
      const first = Date.now() + 2 * HOUR;
      await call("/inbox/msg_r5_in3/snooze-thread", "POST", { until: first });
      const later = Date.now() + 48 * HOUR;
      await call("/inbox/msg_r5_in3/snooze-thread", "POST", { until: later });
      const rows = await env.DB.prepare("SELECT DISTINCT snoozed_until AS s FROM messages WHERE from_address = 'dana@r5chat.test' AND direction = 'in' AND kind = 'reply'").all<{ s: number }>();
      expect(rows.results.map((r) => r.s)).toEqual([later]);
      await call("/inbox/msg_r5_in3/snooze-thread", "POST", { until: null });
    });

    it("the conversation shows labels for sequence emails and the lead's campaigns", async () => {
      const detail = await json<{
        conversation: { id: string; kind: string; campaignName: string | null; stepPosition: number | null; deliveryStatus: string | null }[];
        campaigns: unknown[];
        lead: { id: string; verification: string } | null;
        inbox: unknown;
      }>("/inbox/msg_r5_in3");
      expect(detail.conversation.map((m) => m.id)).not.toContain("msg_r5_probe");
      expect(detail.conversation.find((m) => m.id === "msg_r5_out1")).toMatchObject({ kind: "campaign", deliveryStatus: "delivered" });
      expect(detail.lead?.id).toBe("lead_r5_dana");
      expect(Array.isArray(detail.campaigns)).toBe(true);
      expect(detail.inbox).toBeNull();
    });

    it("Today counts campaign emails sent and booked, never the address-check hellos", async () => {
      const before = await json<{ sent: number; hellos: number; booked: number; replies: number; bounces: number; inboxes: unknown[] }>("/reports/today");
      await message({ id: "msg_r5_today", direction: "out", from: "me@sender.test", to: "x1@r5chat.test", kind: "campaign", at: Date.now() - 60_000, body: "hi" });
      await message({ id: "msg_r5_hello", direction: "out", from: "burner@sender.test", to: "x2@r5chat.test", kind: "probe", at: Date.now() - 60_000, body: "hello" });
      const after = await json<typeof before>("/reports/today");
      expect(after.sent).toBe(before.sent + 1);
      expect(after.hellos).toBe(before.hellos + 1);
      expect(typeof after.booked).toBe("number");
      expect(Array.isArray(after.inboxes)).toBe(true);
    });

    it("the campaign list carries positive replies and bounces", async () => {
      const rows = await json<{ id: string; positive: number; bounced: number }[]>("/campaigns");
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        expect(typeof r.positive).toBe("number");
        expect(typeof r.bounced).toBe("number");
      }
    });
  });
}
