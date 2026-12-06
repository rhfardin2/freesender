import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planCampaign, processMailbox, recoverStuck } from "../src/worker/sequencer";
import { createDb, getCampaign } from "../src/worker/store";

/** Phase 4: campaigns, the approval gate, sending, follow-ups, failure handling. Registered from api.test.ts. */

const BASE = "http://localhost:8795";
const HOUR = 3600_000;
const DAY = 24 * HOUR;

export function registerPhase4(getCookie: () => string) {
  const call = (path: string, method = "GET", body?: unknown) =>
    SELF.fetch(`${BASE}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: getCookie() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async <T>(path: string, method = "GET", body?: unknown) => (await call(path, method, body)).json<T>();
  const db = () => createDb(env.DB);
  const sql = <T>(query: string, ...binds: unknown[]) => env.DB.prepare(query).bind(...binds).all<T>().then((r) => r.results);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Job = { id: string; state: string; toAddress: string; subject: string; bodyText: string; guard: { blocks: { code: string }[] }; scheduledAt: number; mailbox: string };
  let campaignId = "";
  let inboxId = "";
  let listId = "";
  let lastNow = 0;

  describe("campaigns", () => {
    it("starts from a dry-run inbox that is switched on", async () => {
      inboxId = (await json<{ id: string }>("/mailboxes", "POST", { address: "seq@example.com", fromName: "Fardin", connector: "dryrun" })).id;
      // example.com already has a fresh passing DNS report from the inbox tests.
      expect((await call(`/mailboxes/${inboxId}`, "PATCH", { status: "active", minGapSeconds: 60, maxGapSeconds: 120 })).status).toBe(200);
      listId = (await json<{ id: string }[]>("/leads/lists"))[0]!.id;
    });

    it("creates a draft with the default schedule", async () => {
      campaignId = (await json<{ id: string }>("/campaigns", "POST", { name: "Charters wave 1" })).id;
      const detail = await json<{ campaign: { status: string; approvalMode: string; schedule: { start: string; days: number[] } }; steps: unknown[] }>(`/campaigns/${campaignId}`);
      expect(detail.campaign).toMatchObject({ status: "draft", approvalMode: "every_wave", schedule: { start: "09:00", days: [1, 2, 3, 4, 5] } });
      expect(detail.steps).toHaveLength(1);
    });

    it("refuses to start until it has an email, an inbox and leads", async () => {
      const res = await call(`/campaigns/${campaignId}/start`, "POST");
      expect(res.status).toBe(409);
      const body = await res.json<{ problems: string[] }>();
      expect(body.problems).toHaveLength(3);
    });

    it("saves a three-step sequence with spintax and a no-link last step", async () => {
      const steps = [
        { delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "{{company|Your business}} — website concept", body: "{Hey|Hi} {{first_name}},\n\nI made a website for {{company|your business}}: https://demo.example.com/x/\n\nFardin", weight: 1, active: true }] },
        { delayDays: 3, threadMode: "reply", noLink: false, variants: [{ label: "A", subject: "", body: "Hey {{first_name}}, did you get a chance to look?\n\nFardin", weight: 1, active: true }] },
        { delayDays: 4, threadMode: "reply", noLink: true, variants: [{ label: "A", subject: "", body: "Last note from me, {{first_name}}.\n\nFardin", weight: 1, active: true }] },
      ];
      expect((await call(`/campaigns/${campaignId}/sequence`, "PUT", { steps })).status).toBe(200);
      const detail = await json<{ steps: { position: number; delayDays: number; threadMode: string; noLink: boolean }[]; tags: string[] }>(`/campaigns/${campaignId}`);
      expect(detail.steps.map((s) => [s.position, s.delayDays, s.threadMode, s.noLink])).toEqual([[0, 0, "new", false], [1, 3, "reply", false], [2, 4, "reply", true]]);
      expect(detail.tags.sort()).toEqual(["company", "first_name"]);
      expect((await call(`/campaigns/${campaignId}/sequence`, "PUT", { steps: [] })).status).toBe(400);
    });

    it("enrols a list, leaving out invalid and do-not-contact addresses", async () => {
      await call(`/campaigns/${campaignId}/mailboxes`, "PUT", { mailboxIds: [inboxId] });
      const result = await json<Record<string, number>>(`/campaigns/${campaignId}/leads`, "POST", { listId });
      // A risky address (catch-all, role) is held back unless asked for.
      expect(result).toEqual({ added: 3, alreadyInCampaign: 0, invalid: 1, risky: 1, suppressed: 1, inOtherCampaign: 0, alreadyEmailed: 0 });
      expect(await json(`/campaigns/${campaignId}/leads`, "POST", { listId, includeRisky: true })).toMatchObject({ added: 1, alreadyInCampaign: 3, risky: 0 });
      expect(await json(`/campaigns/${campaignId}/leads`, "POST", { listId })).toMatchObject({ added: 0, alreadyInCampaign: 4 });
    });

    it("previews the exact email for a lead, with the opt-out line and address added", async () => {
      const leads = await json<{ leads: { leadId: string; email: string }[] }>(`/campaigns/${campaignId}/leads`);
      const pat = leads.leads.find((l) => l.email === "pat@texas-co.test")!;
      const preview = await json<{ subject: string; body: string; guard: { blocks: unknown[] } }>(`/campaigns/${campaignId}/preview?leadId=${pat.leadId}`);
      expect(preview.subject).toBe("Texas Co — website concept");
      expect(preview.body).toMatch(/^(Hey|Hi) Pat,\n\nI made a website for Texas Co: https:\/\/demo\.example\.com\/x\/\n\nFardin\n\nReply "stop" and I won't email again\n1 Test Street, Testville$/);
      expect(preview.guard.blocks).toEqual([]);
      const followUp = await json<{ subject: string }>(`/campaigns/${campaignId}/preview?leadId=${pat.leadId}&step=1`);
      expect(followUp.subject).toBe("Re: Texas Co — website concept");
    });

    it("starts, fills the review queue, and blocks emails with an empty merge tag", async () => {
      // Open all day in UTC so the test does not depend on the time it runs.
      await call(`/campaigns/${campaignId}`, "PATCH", { schedule: { start: "00:00", end: "23:59", days: [0, 1, 2, 3, 4, 5, 6], timezoneMode: "fixed", timezone: "Etc/UTC", skipUsHolidays: false } });
      const started = await json<{ ok: boolean; planned: number; blocked: number }>(`/campaigns/${campaignId}/start`, "POST");
      expect(started).toMatchObject({ ok: true, planned: 1, blocked: 3 });
      const queue = await json<Job[]>(`/campaigns/${campaignId}/queue`);
      expect(queue.filter((j) => j.state === "needs_approval").map((j) => j.toAddress)).toEqual(["pat@texas-co.test"]);
      const blocked = queue.filter((j) => j.state === "blocked");
      expect(blocked).toHaveLength(3);
      expect(blocked.every((j) => j.guard.blocks.some((b) => b.code === "unfilled_tag"))).toBe(true);
      expect(queue.every((j) => j.mailbox === "seq@example.com")).toBe(true);
    });

    it("sends nothing before approval", async () => {
      const result = await processMailbox(env, db(), inboxId, Date.now() + DAY);
      expect(result.sent).toBe(0);
      expect(await sql("SELECT id FROM messages WHERE kind = 'campaign'")).toHaveLength(0);
    });

    it("unblocks an email by fixing the lead or editing the text, and cancels one", async () => {
      const queue = (await json<Job[]>(`/campaigns/${campaignId}/queue`)).filter((j) => j.state === "blocked");
      const [gmail, ceo, fresh] = ["someone@gmail.com", "ceo@bigcorp.test", "new@fresh.test"].map((a) => queue.find((j) => j.toAddress === a)!);

      const lead = (await json<{ leads: { id: string }[] }>("/leads?search=someone@gmail")).leads[0]!;
      await call(`/leads/${lead.id}`, "PATCH", { firstName: "Sam" });
      expect(await json(`/jobs/${gmail!.id}/rerender`, "POST")).toMatchObject({ guard: { blocks: [] } });

      const stillBad = await json<{ state: string }>(`/jobs/${ceo!.id}`, "PATCH", { subject: "Your business — website concept", bodyText: "Hi there, only $350 for the site." });
      expect(stillBad.state).toBe("blocked");
      const fixed = await json<{ state: string }>(`/jobs/${ceo!.id}`, "PATCH", {
        subject: "Your business — website concept",
        bodyText: 'Hi there,\n\nI made a website for your business: https://demo.example.com/x/\n\nFardin\n\nReply "stop" and I won\'t email again',
      });
      expect(fixed.state).toBe("needs_approval");

      expect((await call(`/jobs/${fresh!.id}/cancel`, "POST")).status).toBe(200);
      expect((await call(`/jobs/${fresh!.id}/cancel`, "POST")).status).toBe(409);
    });

    it("sends approved emails one at a time, with the gap between them", async () => {
      expect((await call(`/campaigns/${campaignId}/approve`, "POST", {})).status).toBe(400);
      expect(await json(`/campaigns/${campaignId}/approve`, "POST", { all: true })).toEqual({ approved: 3 });

      const jobs = await sql<{ scheduled_at: number }>("SELECT scheduled_at FROM send_jobs WHERE state = 'scheduled' ORDER BY scheduled_at");
      expect(jobs).toHaveLength(3);
      let now = jobs.at(-1)!.scheduled_at + 1000;
      expect((await processMailbox(env, db(), inboxId, jobs[0]!.scheduled_at - 5000)).sent).toBe(0); // not due yet

      const first = await processMailbox(env, db(), inboxId, now);
      expect(first.sent).toBe(1);
      const tooSoon = await processMailbox(env, db(), inboxId, now + 5000);
      expect(tooSoon).toMatchObject({ sent: 0, note: "waiting for the gap between sends" });
      expect(tooSoon.nextAt).toBe(now + 60_000);

      for (let i = 0; i < 2; i++) {
        now += 10 * 60_000;
        expect((await processMailbox(env, db(), inboxId, now)).sent).toBe(1);
      }
      lastNow = now;
      expect((await processMailbox(env, db(), inboxId, now + HOUR)).sent).toBe(0);

      const sent = await sql<{ to_address: string; subject: string; message_id: string; body_text: string }>("SELECT to_address, subject, message_id, body_text FROM messages WHERE kind = 'campaign' ORDER BY at");
      expect(sent.map((m) => m.to_address).sort()).toEqual(["ceo@bigcorp.test", "pat@texas-co.test", "someone@gmail.com"]);
      expect(sent.every((m) => /^<[0-9a-f-]{36}@example\.com>$/.test(m.message_id))).toBe(true);
      expect(sent.find((m) => m.to_address === "someone@gmail.com")!.body_text).toMatch(/^(Hey|Hi) Sam,/);

      const states = await sql<{ state: string; steps_sent: number; next_due_at: number; last_message_id: string }>("SELECT state, steps_sent, next_due_at, last_message_id FROM campaign_leads WHERE campaign_id = ? AND steps_sent = 1", campaignId);
      expect(states).toHaveLength(3);
      expect(states.every((s) => s.state === "active" && s.last_message_id.startsWith("<"))).toBe(true);
      expect(Math.min(...states.map((s) => s.next_due_at))).toBeGreaterThan(Date.now() + 2 * DAY);
    });

    it("cannot plan the same step twice, and holds follow-ups until their delay has passed", async () => {
      const campaign = (await getCampaign(db(), campaignId))!;
      expect(await planCampaign(env, db(), campaign, lastNow)).toMatchObject({ planned: 0, blocked: 0 });
      const perLead = await sql<{ n: number }>("SELECT count(*) AS n FROM send_jobs WHERE campaign_id = ? GROUP BY campaign_lead_id, step_id", campaignId);
      expect(perLead.every((r) => r.n === 1)).toBe(true);
    });

    it("sends the follow-up in the same thread after the delay", async () => {
      // The first email to this lead was edited by hand; the follow-up template needs a first name.
      const ceo = (await json<{ leads: { id: string }[] }>("/leads?search=ceo@bigcorp")).leads[0]!;
      await call(`/leads/${ceo.id}`, "PATCH", { firstName: "Chris" });
      const campaign = (await getCampaign(db(), campaignId))!;
      const later = lastNow + 3 * DAY + HOUR;
      const planned = await planCampaign(env, db(), campaign, later);
      expect(planned.planned).toBe(3);
      const queue = (await json<Job[]>(`/campaigns/${campaignId}/queue`)).filter((j) => j.state === "needs_approval");
      expect(queue.find((j) => j.toAddress === "pat@texas-co.test")!.subject).toBe("Re: Texas Co — website concept");
      await call(`/campaigns/${campaignId}/approve`, "POST", { all: true });

      let now = later + 2 * HOUR;
      for (let i = 0; i < 3; i++) {
        expect((await processMailbox(env, db(), inboxId, now)).sent).toBe(1);
        now += 10 * 60_000;
      }
      lastNow = now;
      const thread = await sql<{ subject: string; message_id: string; in_reply_to: string | null }>("SELECT subject, message_id, in_reply_to FROM messages WHERE kind = 'campaign' AND to_address = 'pat@texas-co.test' ORDER BY at");
      expect(thread).toHaveLength(2);
      expect(thread[1]!.in_reply_to).toBe(thread[0]!.message_id);
      const lead = await sql<{ references: string; steps_sent: number }>("SELECT \"references\", steps_sent FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE l.email = 'pat@texas-co.test' AND cl.campaign_id = ?", campaignId);
      expect(JSON.parse(lead[0]!.references)).toEqual([thread[0]!.message_id, thread[1]!.message_id]);
    });

    it("holds the queue while paused and will not remove a step that has been sent", async () => {
      const campaign = (await getCampaign(db(), campaignId))!;
      await planCampaign(env, db(), campaign, lastNow + 4 * DAY + HOUR);
      await call(`/campaigns/${campaignId}/approve`, "POST", { all: true });
      expect((await call(`/campaigns/${campaignId}/pause`, "POST")).status).toBe(200);
      const now = lastNow + 4 * DAY + 4 * HOUR;
      expect((await processMailbox(env, db(), inboxId, now)).sent).toBe(0);
      expect((await sql("SELECT id FROM send_jobs WHERE campaign_id = ? AND state = 'scheduled'", campaignId)).length).toBe(3);

      const res = await call(`/campaigns/${campaignId}/sequence`, "PUT", { steps: [{ delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "x", body: "y", weight: 1, active: true }] }] });
      expect(res.status).toBe(409);
    });

    it("finishes each lead after the last step, then the campaign", async () => {
      await call(`/campaigns/${campaignId}/start`, "POST");
      let now = lastNow + 4 * DAY + 6 * HOUR;
      for (let i = 0; i < 3; i++) {
        expect((await processMailbox(env, db(), inboxId, now)).sent).toBe(1);
        now += 10 * 60_000;
      }
      lastNow = now;
      const last = await sql<{ body_text: string }>("SELECT body_text FROM messages WHERE kind = 'campaign' AND to_address = 'pat@texas-co.test' ORDER BY at DESC LIMIT 1");
      expect(last[0]!.body_text).not.toContain("https://");
      const states = await sql<{ state: string; n: number }>("SELECT state, count(*) AS n FROM campaign_leads WHERE campaign_id = ? GROUP BY state", campaignId);
      // The lead whose email was cancelled is stopped with the reason, instead of sitting "active" in the planner's way for ever.
      expect(Object.fromEntries(states.map((s) => [s.state, s.n]))).toEqual({ finished: 3, stopped: 1 });
      const stoppedLead = await sql<{ stop_reason: string }>("SELECT stop_reason FROM campaign_leads WHERE campaign_id = ? AND state = 'stopped'", campaignId);
      expect(stoppedLead[0]!.stop_reason).toBe("Cancelled by you.");

      const stats = await json<{ stats: { jobs: Record<string, number> } }>(`/campaigns/${campaignId}`);
      expect(stats.stats.jobs).toMatchObject({ sent: 9, cancelled: 1 });
    });
  });

  describe("failed sends", () => {
    let secondCampaign = "";
    let smtp2goInbox = "";

    const smtp2go = (status: number, body: unknown) => {
      const calls: unknown[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
        if (url.hostname !== "api.smtp2go.com") throw new Error(`Unexpected request to ${url.hostname}`);
        calls.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json(body, { status });
      });
      return calls;
    };

    it("sets up a campaign on the SMTP2GO inbox that needs approval only once", async () => {
      const inboxes = await json<{ mailboxes: { id: string; address: string }[] }>("/mailboxes");
      smtp2goInbox = inboxes.mailboxes.find((m) => m.address === "hello@example.com")!.id;
      secondCampaign = (await json<{ id: string }>("/campaigns", "POST", { name: "Retry behaviour" })).id;
      await call(`/campaigns/${secondCampaign}`, "PATCH", {
        approvalMode: "once",
        schedule: { start: "00:00", end: "23:59", days: [0, 1, 2, 3, 4, 5, 6], timezoneMode: "fixed", timezone: "Etc/UTC", skipUsHolidays: false },
      });
      await call(`/campaigns/${secondCampaign}/sequence`, "PUT", {
        steps: [{ delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "A quick idea", body: "Hi {{first_name|there}}, a quick idea for you.\n\nFardin", weight: 1, active: true }] }],
      });
      await call(`/campaigns/${secondCampaign}/mailboxes`, "PUT", { mailboxIds: [smtp2goInbox] });
      const lead = (await json<{ leads: { id: string }[] }>("/leads?search=pat@texas")).leads[0]!;
      expect(await json(`/campaigns/${secondCampaign}/leads`, "POST", { leadIds: [lead.id] })).toMatchObject({ added: 0, alreadyEmailed: 1 });
      expect(await json(`/campaigns/${secondCampaign}/leads`, "POST", { leadIds: [lead.id], includeAlreadyEmailed: true })).toMatchObject({ added: 1 });
      const started = await json<{ planned: number }>(`/campaigns/${secondCampaign}/start`, "POST");
      expect(started.planned).toBe(1);
      expect(await sql("SELECT id FROM send_jobs WHERE campaign_id = ? AND state = 'scheduled'", secondCampaign)).toHaveLength(1);
    });

    it("retries later when the provider says slow down", async () => {
      smtp2go(429, { data: { error: "API key ratelimit exceeded" } });
      const now = Date.now() + 2 * HOUR;
      expect((await processMailbox(env, db(), smtp2goInbox, now)).sent).toBe(0);
      const job = (await sql<{ state: string; attempts: number; scheduled_at: number }>("SELECT state, attempts, scheduled_at FROM send_jobs WHERE campaign_id = ?", secondCampaign))[0]!;
      expect(job).toMatchObject({ state: "scheduled", attempts: 1, scheduled_at: now + 5 * 60_000 });
    });

    it("never re-sends on its own after a send with no clear answer", async () => {
      const calls = smtp2go(502, {});
      const now = Date.now() + 4 * HOUR;
      await processMailbox(env, db(), smtp2goInbox, now);
      expect(calls).toHaveLength(1);
      const job = (await sql<{ id: string; state: string }>("SELECT id, state FROM send_jobs WHERE campaign_id = ?", secondCampaign))[0]!;
      expect(job.state).toBe("unknown");
      await processMailbox(env, db(), smtp2goInbox, now + DAY);
      await planCampaign(env, db(), (await getCampaign(db(), secondCampaign))!, now + DAY);
      expect(calls).toHaveLength(1); // no second attempt
      const lead = await sql<{ state: string }>("SELECT state FROM campaign_leads WHERE campaign_id = ?", secondCampaign);
      expect(lead[0]!.state).toBe("paused");

      const waiting = await json<{ campaignId: string; state: string; n: number }[]>("/campaigns/waiting");
      expect(waiting).toContainEqual(expect.objectContaining({ campaignId: secondCampaign, state: "unknown", n: 1 }));

      // The owner checks and says it did not arrive: it goes back for approval, not straight out.
      expect((await call(`/jobs/${job.id}/resolve`, "POST", { outcome: "not_sent" })).status).toBe(200);
      const after = (await sql<{ state: string }>("SELECT state FROM send_jobs WHERE id = ?", job.id))[0]!;
      expect(after.state).toBe("needs_approval");
    });

    it("sends for real once approved, carrying the threading-safe Message-ID", async () => {
      await call(`/campaigns/${secondCampaign}/approve`, "POST", { all: true });
      const calls = smtp2go(200, { data: { succeeded: 1, failed: 0, failures: [], email_id: "1xCamp-001" } }) as { custom_headers: { header: string; value: string }[]; to: string[] }[];
      const now = Date.now() + 2 * DAY;
      expect((await processMailbox(env, db(), smtp2goInbox, now)).sent).toBe(1);
      expect(calls[0]!.to).toEqual(["pat@texas-co.test"]);
      const job = (await sql<{ message_id_header: string; state: string }>("SELECT message_id_header, state FROM send_jobs WHERE campaign_id = ?", secondCampaign))[0]!;
      expect(job.state).toBe("sent");
      expect(calls[0]!.custom_headers.find((h) => h.header === "Message-ID")!.value).toBe(job.message_id_header);
      const message = (await sql<{ provider_id: string }>("SELECT provider_id FROM messages WHERE campaign_id = ?", secondCampaign))[0]!;
      expect(message.provider_id).toBe("1xCamp-001");
    });

    it("hands an interrupted send to the owner instead of guessing", async () => {
      await env.DB.prepare("UPDATE send_jobs SET state = 'claimed', updated_at = ? WHERE campaign_id = ? AND to_address = 'new@fresh.test'").bind(Date.now() - HOUR, campaignId).run();
      expect(await recoverStuck(env, db(), Date.now())).toBe(1);
      const job = (await sql<{ state: string }>("SELECT state FROM send_jobs WHERE campaign_id = ? AND to_address = 'new@fresh.test'", campaignId))[0]!;
      expect(job.state).toBe("unknown");
    });

    it("wakes an inbox's timer without error", async () => {
      await env.MAILBOX.get(env.MAILBOX.idFromName(inboxId)).poke(inboxId);
    });
  });
}
