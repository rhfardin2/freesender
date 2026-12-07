import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildForward, forwardSubject } from "../src/core/inbound/forward";
import type { InboundMessage, OutboundMessage, SendResult } from "../src/core/connectors/types";
import { pollInbound } from "../src/worker/deliverability";
import { planCampaign, recoverStuck } from "../src/worker/sequencer";
import { claimDelivery, createDb, getCampaign, insertDelivery } from "../src/worker/store";

/**
 * Third round (2026-11-27): per-lead stop and resume, campaign and lead exports,
 * bulk lead actions, snoozed replies, saved replies and the sending schedule.
 * Registered last from api.test.ts; builds its own inbox, leads and campaigns.
 */

const BASE = "http://localhost:8795";
const ALL_DAY = { start: "00:00", end: "23:59", days: [0, 1, 2, 3, 4, 5, 6], timezoneMode: "fixed", timezone: "Etc/UTC", skipUsHolidays: false };
const TWO_STEPS = [
  { delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "Quick idea for {{company|you}}", body: "Hi {{first_name|there}},\n\nA quick idea.\n\nFardin", weight: 1, active: true }] },
  { delayDays: 2, threadMode: "reply", noLink: false, variants: [{ label: "A", subject: "", body: "Hi {{first_name|there}}, any thoughts?\n\nFardin", weight: 1, active: true }] },
];

export function registerRound3(getCookie: () => string) {
  const call = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
    SELF.fetch(`${BASE}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: getCookie(), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async <T>(path: string, method = "GET", body?: unknown) => (await call(path, method, body)).json<T>();
  const sql = <T>(query: string, ...binds: unknown[]) => env.DB.prepare(query).bind(...binds).all<T>().then((r) => r.results);
  const run = (query: string, ...binds: unknown[]) => env.DB.prepare(query).bind(...binds).run();
  const db = () => createDb(env.DB);

  let inboxId = "";
  let n = 0;

  async function campaignWith(emails: string[], custom: Record<string, string> = {}) {
    n += 1;
    const imported = await json<{ listId: string }>("/leads/import", "POST", {
      listName: `round3 ${n}`,
      leads: emails.map((email) => ({ email, firstName: "Sam", company: "Co", country: "US", custom })),
    });
    await run(`UPDATE leads SET verification = 'valid' WHERE email IN (SELECT value FROM json_each(?))`, JSON.stringify(emails));
    const id = (await json<{ id: string }>("/campaigns", "POST", { name: `Round3 ${n}` })).id;
    await call(`/campaigns/${id}`, "PATCH", { schedule: ALL_DAY });
    await call(`/campaigns/${id}/sequence`, "PUT", { steps: TWO_STEPS });
    await call(`/campaigns/${id}/mailboxes`, "PUT", { mailboxIds: [inboxId] });
    expect((await json<{ added: number }>(`/campaigns/${id}/leads`, "POST", { listId: imported.listId })).added).toBe(emails.length);
    expect((await call(`/campaigns/${id}/start`, "POST")).status).toBe(200);
    return { id, listId: imported.listId };
  }
  const campaignLead = async (campaignId: string, email: string) =>
    (await sql<{ id: string; state: string; stop_reason: string | null }>("SELECT cl.id, cl.state, cl.stop_reason FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE cl.campaign_id = ? AND l.email = ?", campaignId, email))[0]!;
  const jobStates = async (campaignId: string) => (await sql<{ state: string }>("SELECT state FROM send_jobs WHERE campaign_id = ? ORDER BY created_at", campaignId)).map((j) => j.state);

  describe("third round", () => {
    it("sets up its own dry-run inbox", async () => {
      inboxId = (await json<{ id: string }>("/mailboxes", "POST", { address: "round3@round3-sender.test", fromName: "Fardin", connector: "dryrun" })).id;
      // A passing DNS report, so the inbox may switch on (the real check needs the network).
      const report = { domain: "round3-sender.test", overall: "pass", checkedAt: Date.now(), checks: {} };
      await run("UPDATE domains SET dns_report = ?, dns_checked_at = ? WHERE id = (SELECT domain_id FROM mailboxes WHERE id = ?)", JSON.stringify(report), Date.now(), inboxId);
      expect((await call(`/mailboxes/${inboxId}`, "PATCH", { status: "active", minGapSeconds: 60, maxGapSeconds: 90, dailyCap: 200 })).status).toBe(200);
      await run("UPDATE mailboxes SET ramp_started_at = ? WHERE id = ?", Date.now() - 90 * 86_400_000, inboxId);
    });

    it("stops one lead and puts them back, with their first email planned again", async () => {
      const { id } = await campaignWith(["stop-me@round3-a.test"]);
      expect(await jobStates(id)).toEqual(["needs_approval"]);
      const cl = await campaignLead(id, "stop-me@round3-a.test");

      expect((await call(`/campaigns/${id}/leads/${cl.id}/stop`, "POST")).status).toBe(200);
      expect(await campaignLead(id, "stop-me@round3-a.test")).toMatchObject({ state: "stopped", stop_reason: "Stopped by you." });
      expect(await jobStates(id)).toEqual(["cancelled"]);
      // Stopping twice is a no-op the dashboard is told about.
      expect((await call(`/campaigns/${id}/leads/${cl.id}/stop`, "POST")).status).toBe(409);

      const listed = await json<{ leads: { id: string; resumable: boolean }[] }>(`/campaigns/${id}/leads?search=stop-me`);
      expect(listed.leads).toMatchObject([{ id: cl.id, resumable: true }]);

      expect((await call(`/campaigns/${id}/leads/${cl.id}/resume`, "POST")).status).toBe(200);
      expect((await campaignLead(id, "stop-me@round3-a.test")).state).toBe("active");
      // The cancelled (never sent) email is gone, so the step can be prepared again, and it waits for approval.
      const summary = await planCampaign(env, db(), (await getCampaign(db(), id))!, Date.now());
      expect(summary.planned).toBe(1);
      expect(await jobStates(id)).toEqual(["needs_approval"]);
    });

    it("never resumes someone who replied, bounced or opted out", async () => {
      const { id } = await campaignWith(["replied@round3-b.test", "answered@round3-c.test"]);
      const replied = await campaignLead(id, "replied@round3-b.test");
      await run("UPDATE campaign_leads SET state = 'replied', stop_reason = 'Replied.' WHERE id = ?", replied.id);
      const r1 = await call(`/campaigns/${id}/leads/${replied.id}/resume`, "POST");
      expect(r1.status).toBe(409);
      expect((await campaignLead(id, "replied@round3-b.test")).state).toBe("replied");

      // Stopped by the owner first, then the person answered: still no.
      const answered = await campaignLead(id, "answered@round3-c.test");
      expect((await call(`/campaigns/${id}/leads/${answered.id}/stop`, "POST")).status).toBe(200);
      const now = Date.now();
      await run(
        "INSERT INTO messages (id, direction, from_address, to_address, subject, kind, status, at, created_at) VALUES (?, 'in', ?, 'round3@round3-sender.test', 'Re: hi', 'reply', 'received', ?, ?)",
        `msg_r3_${now}`,
        "answered@round3-c.test",
        now,
        now,
      );
      const r2 = await call(`/campaigns/${id}/leads/${answered.id}/resume`, "POST");
      expect(r2.status).toBe(409);
      expect((await r2.json<{ error: string }>()).error).toMatch(/replied/);
    });

    it("lets an API key stop a lead but not resume one", async () => {
      const key = (await json<{ key: string }>("/keys", "POST", { name: "round3 script" })).key;
      const withKey = (path: string) => SELF.fetch(`${BASE}/api${path}`, { method: "POST", headers: { Authorization: `Bearer ${key}` } });
      const { id } = await campaignWith(["by-key@round3-d.test"]);
      const cl = await campaignLead(id, "by-key@round3-d.test");
      expect((await withKey(`/campaigns/${id}/leads/${cl.id}/stop`)).status).toBe(200);
      expect((await withKey(`/campaigns/${id}/leads/${cl.id}/resume`)).status).toBe(403);
      expect((await campaignLead(id, "by-key@round3-d.test")).state).toBe("stopped");
    });

    it("exports a campaign's leads with where each one got to", async () => {
      const { id } = await campaignWith(["export@round3-e.test"]);
      await run("UPDATE leads SET company = '=HYPERLINK(1)' WHERE email = 'export@round3-e.test'");
      const res = await call(`/campaigns/${id}/leads.csv`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toMatch(/attachment; filename=".*\.csv"/);
      const text = await res.text();
      expect(text.split("\r\n")[0]).toBe("email,first_name,last_name,company,website,country,state,stop_reason,steps_sent,last_sent_at,replied_at,reply_category,clicked");
      expect(text).toContain("export@round3-e.test,Sam,,'=HYPERLINK(1),,US,active,,0,,,,");
    });

    it("bulk-adds leads to a list, marks them do-not-contact and exports them with their merge tags", async () => {
      const { id } = await campaignWith(["bulk-1@round3-f.test", "bulk-2@round3-f.test"], { demo: "https://demo.example.org/x" });
      const ids = await json<{ ids: string[]; total: number }>(`/leads/ids?search=round3-f.test`);
      expect(ids.total).toBe(2);

      const listed = await json<{ listId: string; added: number }>("/leads/bulk", "POST", { action: "add_to_list", leadIds: ids.ids, listName: "Round3 picks" });
      expect(listed.added).toBe(2);
      const again = await json<{ added: number; alreadyOnList: number }>("/leads/bulk", "POST", { action: "add_to_list", leadIds: ids.ids, listId: listed.listId });
      expect(again).toMatchObject({ added: 0, alreadyOnList: 2 });

      const csv = await (await call(`/leads/export.csv?listId=${listed.listId}`)).text();
      expect(csv.split("\r\n")[0]).toContain(",demo");
      expect(csv).toContain("https://demo.example.org/x");

      const suppressed = await json<{ added: number; stopped: number }>("/leads/bulk", "POST", { action: "suppress", leadIds: [ids.ids[0]] });
      expect(suppressed).toMatchObject({ added: 1, stopped: 1 });
      const states = await sql<{ email: string; state: string }>("SELECT l.email, cl.state FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE cl.campaign_id = ? ORDER BY l.email", id);
      expect(states.filter((s) => s.state === "unsubscribed")).toHaveLength(1);
      expect((await jobStates(id)).filter((s) => s === "cancelled")).toHaveLength(1);
      expect((await call("/leads/bulk", "POST", { action: "explode", leadIds: ids.ids })).status).toBe(400);
    });

    it("snoozes a reply and brings it back unread when the time comes", async () => {
      const now = Date.now();
      const msgId = `msg_snooze_${now}`;
      await run(
        "INSERT INTO messages (id, direction, from_address, to_address, subject, kind, status, at, created_at, read_at) VALUES (?, 'in', 'later@round3-g.test', 'round3@round3-sender.test', 'Re: idea', 'reply', 'received', ?, ?, ?)",
        msgId,
        now - 3_600_000,
        now,
        now - 60_000,
      );
      const inView = async (view: string) => (await json<{ messages: { id: string; unread: boolean }[] }>(`/inbox?view=${view}&search=later@round3-g`)).messages;
      expect(await inView("replies")).toHaveLength(1);

      expect((await call(`/inbox/${msgId}`, "PATCH", { snoozeUntil: now - 1000 })).status).toBe(400);
      expect((await call(`/inbox/${msgId}`, "PATCH", { snoozeUntil: now + 86_400_000 })).status).toBe(200);
      expect(await inView("replies")).toHaveLength(0);
      expect(await inView("snoozed")).toHaveLength(1);
      expect((await json<Record<string, { total: number }>>("/inbox/counts")).snoozed!.total).toBeGreaterThanOrEqual(1);

      // Time passes: the snooze ran out after it was last read.
      await run("UPDATE messages SET snoozed_until = ?, read_at = ? WHERE id = ?", Date.now() - 1000, now - 60_000, msgId);
      expect(await inView("replies")).toMatchObject([{ id: msgId, unread: true }]);
      expect((await inView("unread")).map((m) => m.id)).toContain(msgId);
      expect((await json<{ message: { unread: boolean } }>(`/inbox/${msgId}`)).message.unread).toBe(true);
      // Opening it now marks it read for good.
      await call(`/inbox/${msgId}`, "PATCH", { read: true });
      expect(await inView("replies")).toMatchObject([{ id: msgId, unread: false }]);
    });

    it("keeps saved replies apart from the settings form", async () => {
      const templates = [{ name: "Book a call", body: "Hi {{first_name|there}},\n\nHere is my calendar." }];
      expect(await json("/settings/reply-templates", "PUT", { templates })).toEqual(templates);
      expect((await call("/settings/reply-templates", "PUT", { templates: [{ name: "", body: "x" }] })).status).toBe(400);
      // The settings page saves an older copy of everything: the saved replies must survive it.
      const settings = await json<Record<string, unknown>>("/settings");
      expect((await call("/settings", "PUT", { ...settings, replyTemplates: [] })).status).toBe(200);
      expect((await json<{ replyTemplates: unknown[] }>("/settings")).replyTemplates).toEqual(templates);
    });

    it("shows each inbox's booked emails by day", async () => {
      const { id } = await campaignWith(["schedule@round3-h.test"]);
      expect(id).toBeTruthy();
      const schedule = await json<{ dates: string[]; mailboxes: Record<string, Record<string, { sent: number; scheduled: number; waiting: number }>> }>("/mailboxes/schedule?days=7");
      expect(schedule.dates.length).toBeGreaterThanOrEqual(7);
      const mine = Object.values(schedule.mailboxes[inboxId] ?? {});
      expect(mine.reduce((a, d) => a + d.waiting, 0)).toBeGreaterThanOrEqual(1);
    });

    it("lets only one run recover a stuck send", async () => {
      const { id } = await campaignWith(["stuck@round3-s.test"]);
      const old = Date.now() - 60 * 60_000;
      await run("UPDATE send_jobs SET state = 'claimed', updated_at = ? WHERE campaign_id = ?", old, id);
      const counts = await Promise.all([recoverStuck(env, db(), Date.now()), recoverStuck(env, db(), Date.now())]);
      // Other tests may leave their own stuck jobs; this one must be taken exactly once.
      const job = (await sql<{ state: string; updated_at: number }>("SELECT state, updated_at FROM send_jobs WHERE campaign_id = ?", id))[0]!;
      expect(job.updated_at).toBeGreaterThan(old);
      expect(counts.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1);
      expect((await sql<{ n: number }>("SELECT count(*) AS n FROM messages WHERE campaign_id = ?", id))[0]!.n).toBeLessThanOrEqual(1);
      expect(["claimed", "scheduled", "unknown", "sent"]).toContain(job.state);
      // Run again straight away: the job no longer looks stuck, so nothing happens to it.
      const before = (await sql<{ state: string }>("SELECT state FROM send_jobs WHERE campaign_id = ?", id))[0]!.state;
      await recoverStuck(env, db(), Date.now());
      expect((await sql<{ state: string }>("SELECT state FROM send_jobs WHERE campaign_id = ?", id))[0]!.state).toBe(before);
    });

    it("posts a webhook delivery from one run only", async () => {
      const hook = await json<{ id: string }>("/webhooks", "POST", { url: "https://hooks.round3.example.com/x", events: ["sent"] });
      await insertDelivery(db(), hook.id, "sent", "{}");
      const [row] = await sql<{ id: string; next_attempt_at: number }>("SELECT id, next_attempt_at FROM webhook_deliveries WHERE webhook_id = ?", hook.id);
      const delivery = { id: row!.id, state: "pending", nextAttemptAt: new Date(row!.next_attempt_at) } as Parameters<typeof claimDelivery>[1];
      const claims = await Promise.all([claimDelivery(db(), delivery, Date.now()), claimDelivery(db(), delivery, Date.now())]);
      expect(claims.filter(Boolean)).toHaveLength(1);
    });

    it("keeps a follow-up path's target open while its source can still send leads to it", async () => {
      const target = await campaignWith(["target@round3-t.test"]);
      const source = (await json<{ id: string }>("/campaigns", "POST", { name: "Round3 source" })).id;
      expect((await call(`/campaigns/${source}/triggers`, "PUT", { triggers: [{ event: "click", targetCampaignId: target.id }] })).status).toBe(200);
      const cl = await campaignLead(target.id, "target@round3-t.test");
      expect((await call(`/campaigns/${target.id}/leads/${cl.id}/stop`, "POST")).status).toBe(200);
      await planCampaign(env, db(), (await getCampaign(db(), target.id))!, Date.now());
      expect((await getCampaign(db(), target.id))!.status).toBe("active");
      // Once the source is archived, the empty target can finish.
      expect((await call(`/campaigns/${source}/archive`, "POST")).status).toBe(200);
      await planCampaign(env, db(), (await getCampaign(db(), target.id))!, Date.now());
      expect((await getCampaign(db(), target.id))!.status).toBe("finished");
    });
  });

  describe("an empty account (2026-12-01)", () => {
    it("reports zeros, not nulls, when nothing has been sent in the range", async () => {
      // A brand-new owner's Overview crashed: sum() over no rows came back as null.
      const r = await json<{ totals: Record<string, unknown> }>("/reports?days=7&campaignId=no-such-campaign");
      expect(r.totals).toEqual({ sent: 0, delivered: 0, bounced: 0, complained: 0, replied: 0, positive: 0, opted_out: 0, clicked: 0, opened: 0 });
    });
  });

  describe("forwarding replies from polled inboxes (2026-12-01)", () => {
    const address = "fwd@round3-fwd.test";
    const forwardTo = "owner-fwd@example.test";
    const email = (id: string, lines: string[]): InboundMessage => ({
      providerId: id,
      references: [],
      from: { address: "prospect@buyer-fwd.test" },
      to: [{ address }],
      subject: "",
      receivedAt: Date.now(),
      raw: new TextEncoder().encode(lines.join("\r\n")),
    });
    const reply = (id: string, subject: string) =>
      email(id, [`From: Pat Buyer <prospect@buyer-fwd.test>`, `To: ${address}`, `Subject: ${subject}`, `Message-ID: <${id}@buyer-fwd.test>`, "Date: Mon, 30 Nov 2026 10:00:00 +0000", "", "Sounds good, call me Tuesday."]);
    const bounce = email("b1", [
      "From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>",
      `To: ${address}`,
      "Subject: Delivery Status Notification (Failure)",
      "Message-ID: <b1@googlemail.com>",
      "Content-Type: multipart/report; report-type=delivery-status; boundary=x",
      "",
      "--x",
      "Content-Type: text/plain",
      "",
      "Address not found",
      "--x",
      "Content-Type: message/delivery-status",
      "",
      "Final-Recipient: rfc822; gone@buyer-fwd.test",
      "Action: failed",
      "Status: 5.1.1",
      "--x--",
    ]);

    function fakeInbox(batch: InboundMessage[], result: SendResult = { ok: true, providerId: "s1" }) {
      const sent: OutboundMessage[] = [];
      const connectorFor = (async (_env: unknown, _db: unknown, mailbox: { address: string }) => ({
        fetchInbound: async () => ({ messages: mailbox.address === address ? batch : [], cursor: "next" }),
        send: async (m: OutboundMessage) => (sent.push(m), result),
      })) as never;
      return { sent, connectorFor };
    }

    it("builds a copy that answers the person who wrote", async () => {
      expect(forwardSubject("Re: hello")).toBe("Fwd: Re: hello");
      expect(forwardSubject("FWD: x")).toBe("FWD: x");
      expect(forwardSubject("a\r\nBcc: x@y.z")).toBe("Fwd: a Bcc: x@y.z");
      const copy = buildForward(
        { from: { address: "p@x.test", name: "Pat" }, to: [address], subject: "Re: hi", messageId: null, inReplyTo: null, references: [], date: 0, text: "Yes", headers: {} },
        { from: { address, name: "Fwd" }, to: forwardTo, messageId: "<m@round3-fwd.test>", receivedAt: 0 },
      );
      expect(copy).toMatchObject({ from: { address }, to: { address: forwardTo }, replyTo: "p@x.test", subject: "Fwd: Re: hi" });
      expect(copy.text).toContain("From: Pat <p@x.test>");
      expect(copy.text.endsWith("Yes")).toBe(true);
    });

    it("sends each new reply on once, from the inbox, and never a bounce report", async () => {
      const res = await call("/mailboxes", "POST", {
        address,
        fromName: "Fwd",
        connector: "smtp_imap",
        smtpImap: { smtpHost: "smtp.gmail.com", smtpPort: 465, smtpSecure: "tls", imapHost: "imap.gmail.com", imapPort: 993, username: address, password: "not-a-real-app-password" },
        forwardTo,
        dkimSelector: "google",
      });
      expect(res.status).toBe(201);

      const first = fakeInbox([reply("r1", "Re: Quick question"), bounce]);
      expect((await pollInbound(env, db(), Date.now(), { connectorFor: first.connectorFor })).messages).toBe(2);
      expect(first.sent).toHaveLength(1);
      expect(first.sent[0]).toMatchObject({ from: { address }, to: { address: forwardTo }, replyTo: "prospect@buyer-fwd.test", subject: "Fwd: Re: Quick question" });
      expect(first.sent[0]!.text).toContain("Sounds good, call me Tuesday.");

      // The same email read again (an overlapping poll, a cursor that did not move) is not sent twice.
      const again = fakeInbox([reply("r1", "Re: Quick question")]);
      await pollInbound(env, db(), Date.now() + 5 * 60_000, { connectorFor: again.connectorFor });
      expect(again.sent).toHaveLength(0);
    });

    it("keeps the reply and says so when the copy cannot be sent", async () => {
      const refused = fakeInbox([reply("r2", "Re: Pricing")], { ok: false, kind: "permanent", error: "550 not allowed" });
      await pollInbound(env, db(), Date.now() + 10 * 60_000, { connectorFor: refused.connectorFor });
      expect(refused.sent).toHaveLength(1);
      const [row] = await sql<{ last_error: string }>("SELECT last_error FROM mailboxes WHERE address = ?", address);
      expect(row!.last_error).toContain('Could not forward "Re: Pricing" to owner-fwd@example.test: 550 not allowed');
      expect((await sql("SELECT id FROM messages WHERE direction = 'in' AND subject = 'Re: Pricing'")).length).toBe(1);
    });

    // 2026-12-07, owner: out-of-office notes and "delivery delayed" notices reached their Gmail. "I should only
    // get the replies that are positive or negative or just any kind of replies."
    it("forwards only what a person wrote, never auto-replies or delivery notices", async () => {
      const from = (who: string, id: string, subject: string, headers: string[], body: string[]) =>
        email(id, [`From: ${who}`, `To: ${address}`, `Subject: ${subject}`, `Message-ID: <${id}@buyer-fwd.test>`, "Date: Sun, 6 Dec 2026 20:40:00 +0000", ...headers, "", ...body]);
      const batch = fakeInbox([
        from("Kim Lane <info@redbarn-fwd.test>", "a1", "Out of Office Re: here it is the red barn", ["Auto-Submitted: auto-replied"], ["I am away until Monday."]),
        from("Events <events@gardens-fwd.test>", "a2", "Thanks for reaching out to The Garden Hall! Re: new site is up", ["X-Autoreply: yes"], ["We will get back to you within 48 hours."]),
        from("Pine Acres <events@pine-fwd.test>", "a3", "We will be in touch shortly! Re: can i send u the new site?", ["Precedence: auto_reply"], ["Thanks for your message!"]),
        from("Mail Delivery Subsystem <mailer-daemon@googlemail.com>", "a4", "Delivery Status Notification (Delay)", ["Content-Type: multipart/report; report-type=delivery-status; boundary=y"], [
          "--y", "Content-Type: text/plain", "", "Delivery incomplete. Gmail will retry for 46 more hours.", "--y", "Content-Type: message/delivery-status", "",
          "Final-Recipient: rfc822; slow@buyer-fwd.test", "Action: delayed", "Status: 4.4.7", "--y--",
        ]),
        from("Robot <no-reply@tool-fwd.test>", "a5", "Your weekly summary", [], ["Here is your summary."]),
        from("Tess Green <tess@buyer-fwd.test>", "a6", "Re: here it is", [], ["Not interested, thanks."]),
      ]);
      expect((await pollInbound(env, db(), Date.now() + 15 * 60_000, { connectorFor: batch.connectorFor })).messages).toBe(6);
      expect(batch.sent.map((m) => m.subject)).toEqual(["Fwd: Re: here it is"]);
      // Everything is still kept in the app.
      const kept = await sql<{ kind: string }>("SELECT kind FROM messages WHERE direction = 'in' AND message_id IN ('<a1@buyer-fwd.test>','<a2@buyer-fwd.test>','<a3@buyer-fwd.test>','<a4@buyer-fwd.test>','<a5@buyer-fwd.test>','<a6@buyer-fwd.test>') ORDER BY message_id");
      expect(kept.map((r) => r.kind)).toEqual(["auto_reply", "auto_reply", "auto_reply", "other", "other", "other"]);
    });
  });
}
