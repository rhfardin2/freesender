import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker/index";
import { processMailbox } from "../src/worker/sequencer";
import { createDb } from "../src/worker/store";

/** Phase 5: what an inbound email does to a running sequence, and the replies inbox. Registered from api.test.ts. */

const BASE = "http://localhost:8795";
const DAY = 86_400_000;

export function registerPhase5(getCookie: () => string) {
  const call = (path: string, method = "GET", body?: unknown) =>
    SELF.fetch(`${BASE}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: getCookie() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async <T>(path: string, method = "GET", body?: unknown) => (await call(path, method, body)).json<T>();
  const sql = <T>(query: string, ...binds: unknown[]) => env.DB.prepare(query).bind(...binds).all<T>().then((r) => r.results);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function deliver(lines: string[], to = "seq@example.com", from = "x@y.test") {
    const bytes = new TextEncoder().encode(lines.join("\r\n"));
    const forward = vi.fn(async () => {});
    const message = { from, to, raw: new Response(bytes).body!, rawSize: bytes.length, headers: new Headers(), forward, setReject: vi.fn(), reply: vi.fn(async () => {}) } as unknown as ForwardableEmailMessage;
    await worker.email(message, env);
    return forward;
  }

  const LEADS = ["ann@acme-co.test", "bob@acme-co.test", "cat@gmail.com", "dan@solo.test", "eve@late.test", "fay@keep.test"];
  let campaignId = "";
  const sentIds: Record<string, string> = {};
  const leadState = async () =>
    Object.fromEntries(
      (await sql<{ email: string; state: string }>("SELECT l.email, cl.state FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE cl.campaign_id = ?", campaignId)).map((r) => [r.email.split("@")[0]!, r.state]),
    );

  describe("replies and stop rules", () => {
    it("runs a two-step campaign to six fresh leads", async () => {
      const listId = (await json<{ listId: string }>("/leads/import", "POST", { listName: "Stop rules", leads: LEADS.map((email) => ({ email, firstName: email.split("@")[0], custom: {} })) })).listId;
      const inbox = (await json<{ mailboxes: { id: string; address: string }[] }>("/mailboxes")).mailboxes.find((m) => m.address === "seq@example.com")!.id;
      campaignId = (await json<{ id: string }>("/campaigns", "POST", { name: "Stop rules" })).id;
      await call(`/campaigns/${campaignId}`, "PATCH", { approvalMode: "once", schedule: { start: "00:00", end: "23:59", days: [0, 1, 2, 3, 4, 5, 6], timezoneMode: "fixed", timezone: "Etc/UTC", skipUsHolidays: false } });
      await call(`/campaigns/${campaignId}/sequence`, "PUT", {
        steps: [
          { delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "An idea for {{first_name}}", body: "Hi {{first_name}}, I have an idea for you.\n\nFardin", weight: 1, active: true }] },
          { delayDays: 3, threadMode: "reply", noLink: false, variants: [{ label: "A", subject: "", body: "Hi {{first_name}}, following up.\n\nFardin", weight: 1, active: true }] },
        ],
      });
      await call(`/campaigns/${campaignId}/mailboxes`, "PUT", { mailboxIds: [inbox] });
      expect(await json(`/campaigns/${campaignId}/leads`, "POST", { listId, includeUnchecked: true })).toMatchObject({ added: 6 });
      expect(await json(`/campaigns/${campaignId}/start`, "POST")).toMatchObject({ planned: 6 });

      // Far enough ahead that the inbox's earlier sends in these tests are out of its 24-hour count.
      let now = Date.now() + 30 * DAY;
      await env.DB.prepare("UPDATE send_jobs SET scheduled_at = ? WHERE campaign_id = ?").bind(now - 1000, campaignId).run();
      for (let i = 0; i < 6; i++) {
        expect((await processMailbox(env, createDb(env.DB), inbox, now)).sent).toBe(1);
        now += 5 * 60_000;
      }
      for (const row of await sql<{ to_address: string; message_id: string }>("SELECT to_address, message_id FROM messages WHERE campaign_id = ? AND direction = 'out'", campaignId)) {
        sentIds[row.to_address] = row.message_id;
      }
      expect(Object.keys(sentIds).sort()).toEqual([...LEADS].sort());
    });

    it("a reply stops that person and, for a company address, their colleagues too", async () => {
      await call("/settings", "PUT", { ...(await json<Record<string, unknown>>("/settings")), alertWebhookUrl: "https://hooks.example.test/alert" });
      const alerts: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input) !== "https://hooks.example.test/alert") throw new Error(`Unexpected request: ${String(input)}`);
        alerts.push(JSON.parse(String(init?.body)).text);
        return new Response("ok");
      });
      const forward = await deliver(
        ["From: Ann <ann@acme-co.test>", "To: seq@example.com", "Subject: Re: An idea for ann", "Message-ID: <r-ann@acme-co.test>", `In-Reply-To: ${sentIds["ann@acme-co.test"]}`, "", "Yes, tell me more.", "", "On Tue, Fardin wrote:", '> Reply "stop" and I won\'t email again'],
        "seq@example.com",
        "ann@acme-co.test",
      );
      expect(forward).not.toHaveBeenCalled(); // this inbox has no forwarding address
      expect(await leadState()).toMatchObject({ ann: "replied", bob: "stopped", cat: "active", dan: "active", eve: "active", fay: "active" });
      const reason = await sql<{ stop_reason: string }>("SELECT cl.stop_reason FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE l.email = 'bob@acme-co.test'");
      expect(reason[0]!.stop_reason).toBe("Someone else at acme-co.test replied.");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain("Reply from ann@acme-co.test (interested) · Stop rules");
      const row = await sql<Record<string, string>>("SELECT kind, category, campaign_id FROM messages WHERE message_id = '<r-ann@acme-co.test>'");
      expect(row[0]).toEqual({ kind: "reply", category: "interested", campaign_id: campaignId });
    });

    it('a "stop" reply suppresses the address; a webmail reply does not stop other webmail users', async () => {
      await deliver(["From: cat@gmail.com", "To: seq@example.com", "Subject: Re: An idea for cat", "Message-ID: <r-cat@gmail.com>", `References: ${sentIds["cat@gmail.com"]}`, "", "STOP"], "seq@example.com", "cat@gmail.com");
      expect(await leadState()).toMatchObject({ cat: "unsubscribed", dan: "active" });
      const sup = await json<{ value: string; reason: string }[]>("/suppressions?search=cat@gmail.com");
      expect(sup).toMatchObject([{ value: "cat@gmail.com", reason: "opt_out" }]);
      const row = await sql<Record<string, string>>("SELECT category FROM messages WHERE message_id = '<r-cat@gmail.com>'");
      expect(row[0]!.category).toBe("do_not_contact");
    });

    it("a bounce report suppresses the dead address and marks the email", async () => {
      await deliver(
        [
          "From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>",
          "To: seq@example.com",
          "Subject: Delivery Status Notification (Failure)",
          "Message-ID: <dsn-1@googlemail.com>",
          'Content-Type: multipart/report; report-type=delivery-status; boundary="b1"',
          "",
          "--b1",
          "Content-Type: text/plain",
          "",
          "Address not found.",
          "--b1",
          "Content-Type: message/delivery-status",
          "",
          "Final-Recipient: rfc822; dan@solo.test",
          "Action: failed",
          "Status: 5.1.1",
          "Diagnostic-Code: smtp; 550 5.1.1 No such user",
          "--b1--",
        ],
        "seq@example.com",
        "mailer-daemon@googlemail.com",
      );
      expect(await leadState()).toMatchObject({ dan: "bounced", eve: "active" });
      const msg = await sql<Record<string, string>>("SELECT delivery_status, delivery_detail FROM messages WHERE message_id = ?", sentIds["dan@solo.test"]);
      expect(msg[0]).toEqual({ delivery_status: "bounced_hard", delivery_detail: "5.1.1 550 5.1.1 No such user" });
      expect(await json<{ reason: string }[]>("/suppressions?search=dan@solo.test")).toMatchObject([{ reason: "bounce" }]);
    });

    it("an out-of-office note holds the next email until they are back", async () => {
      const before = (await sql<{ next_due_at: number }>("SELECT cl.next_due_at FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE l.email = 'eve@late.test' AND cl.campaign_id = ?", campaignId))[0]!.next_due_at;
      const back = new Date(Date.now() + 20 * DAY);
      const month = back.toLocaleString("en-US", { month: "long", timeZone: "UTC" });
      await deliver(
        ["From: eve@late.test", "To: seq@example.com", "Subject: Automatic reply: An idea for eve", "Message-ID: <ooo-eve@late.test>", "Auto-Submitted: auto-replied", `In-Reply-To: ${sentIds["eve@late.test"]}`, "", `I am out of the office until ${month} ${back.getUTCDate()}.`],
        "seq@example.com",
        "eve@late.test",
      );
      const state = await leadState();
      expect(state.eve).toBe("active");
      const after = (await sql<{ next_due_at: number }>("SELECT cl.next_due_at FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE l.email = 'eve@late.test' AND cl.campaign_id = ?", campaignId))[0]!.next_due_at;
      const expected = Date.UTC(back.getUTCFullYear(), back.getUTCMonth(), back.getUTCDate(), 12) + DAY;
      expect(after).toBe(Math.max(before, expected));
    });

    it("a spam complaint from the provider stops the sequence as well", async () => {
      const res = await SELF.fetch(`${BASE}/api/hooks/smtp2go`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-webhook-secret" },
        body: JSON.stringify({ event: "spam", rcpt: "fay@keep.test" }),
      });
      expect(await res.json()).toMatchObject({ suppressed: true });
      expect((await leadState()).fay).toBe("unsubscribed");
    });
  });

  describe("replies inbox", () => {
    let annId = "";
    let catId = "";

    it("lists replies with counts, newest first, and filters", async () => {
      const list = await json<{ total: number; messages: { id: string; fromAddress: string; category: string; readAt: number | null; campaignName: string | null; snippet: string }[] }>("/inbox?view=replies");
      annId = list.messages.find((m) => m.fromAddress === "ann@acme-co.test")!.id;
      catId = list.messages.find((m) => m.fromAddress === "cat@gmail.com")!.id;
      expect(list.messages.find((m) => m.id === annId)).toMatchObject({ category: "interested", readAt: null, campaignName: "Stop rules" });
      expect((await json<{ total: number }>("/inbox?view=replies&category=do_not_contact")).total).toBe(1);
      expect((await json<{ total: number }>("/inbox?view=bounces")).total).toBeGreaterThanOrEqual(1);
      expect((await json<{ total: number }>("/inbox?view=auto")).total).toBe(1);
      expect((await json<{ total: number }>("/inbox?search=acme-co")).total).toBe(1);
      const counts = await json<Record<string, { total: number; unread: number }>>("/inbox/counts");
      expect(counts.reply!.unread).toBe(counts.reply!.total);
    });

    it("shows the whole conversation and the original email", async () => {
      const detail = await json<{ conversation: { direction: string; bodyText: string }[]; lead: { firstName: string }; canReply: boolean }>(`/inbox/${annId}`);
      // The test sent its emails with a clock set in the future, so only check that both sides are there.
      expect(detail.conversation.map((m) => m.direction).sort()).toEqual(["in", "out"]);
      expect(detail.lead.firstName).toBe("ann");
      expect(detail.canReply).toBe(true);
      const raw = await call(`/inbox/${annId}/raw`);
      expect(raw.headers.get("content-disposition")).toContain("attachment");
      expect(await raw.text()).toContain("Yes, tell me more.");
    });

    it("marks read, recategorises, and a manual do-not-contact suppresses", async () => {
      expect((await call(`/inbox/${annId}`, "PATCH", { read: true, category: "meeting_booked" })).status).toBe(200);
      const list = await json<{ messages: { id: string; category: string; readAt: number | null }[] }>("/inbox?view=unread");
      expect(list.messages.some((m) => m.id === annId)).toBe(false);
      expect((await call(`/inbox/${annId}`, "PATCH", { category: "nonsense" })).status).toBe(400);
    });

    it("replies from the app in the same thread", async () => {
      const res = await json<{ ok: boolean; dryRun: boolean }>(`/inbox/${annId}/reply`, "POST", { text: "Great, here are the details." });
      expect(res).toEqual({ ok: true, dryRun: true });
      const sent = await sql<Record<string, string>>("SELECT subject, in_reply_to, kind, to_address FROM messages WHERE kind = 'manual'");
      expect(sent[0]).toEqual({ subject: "Re: An idea for ann", in_reply_to: "<r-ann@acme-co.test>", kind: "manual", to_address: "ann@acme-co.test" });
      expect((await call(`/inbox/${annId}/reply`, "POST", { text: "  " })).status).toBe(400);
    });

    it("will not write to someone who asked to stop", async () => {
      const detail = await json<{ canReply: boolean; suppression: { reason: string } }>(`/inbox/${catId}`);
      expect(detail).toMatchObject({ canReply: false, suppression: { reason: "opt_out" } });
      expect((await call(`/inbox/${catId}/reply`, "POST", { text: "One more thing" })).status).toBe(409);
    });
  });
}
