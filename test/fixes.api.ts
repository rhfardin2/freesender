import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSoftBounce, ingestInbound } from "../src/worker/inbound";
import { recheckDns, runAutoPause } from "../src/worker/deliverability";
import { planCampaign, processMailbox } from "../src/worker/sequencer";
import { createDb, dueCampaignLeads, getCampaign } from "../src/worker/store";

/**
 * Regression tests for the bug review of November 2026. Each one pins a way
 * the app could email someone it should not, or stall. Registered last from
 * api.test.ts; builds its own inbox, leads and campaigns.
 */

const BASE = "http://localhost:8795";
const ALL_DAY = { start: "00:00", end: "23:59", days: [0, 1, 2, 3, 4, 5, 6], timezoneMode: "fixed", timezone: "Etc/UTC", skipUsHolidays: false };
const ONE_STEP = [{ delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "Quick idea for {{company|you}}", body: "Hi {{first_name|there}},\n\nA quick idea.\n\nFardin", weight: 1, active: true }] }];
const TWO_STEPS = [
  ...ONE_STEP,
  { delayDays: 2, threadMode: "reply", noLink: false, variants: [{ label: "A", subject: "", body: "Hi {{first_name|there}}, any thoughts?\n\nFardin", weight: 1, active: true }] },
];

export function registerFixes(getCookie: () => string) {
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  let inboxId = "";
  let n = 0;

  /** A fresh running campaign on the test inbox, with the given new leads (all marked valid). */
  async function campaignWith(emails: string[], opts: { steps?: unknown[]; approvalMode?: "every_wave" | "once"; country?: string } = {}) {
    n += 1;
    const imported = await json<{ listId: string }>("/leads/import", "POST", {
      listName: `fixes ${n}`,
      leads: emails.map((email) => ({ email, firstName: "Sam", company: "Co", country: opts.country ?? "US" })),
    });
    await run(`UPDATE leads SET verification = 'valid' WHERE email IN (SELECT value FROM json_each(?))`, JSON.stringify(emails));
    const id = (await json<{ id: string }>("/campaigns", "POST", { name: `Fixes ${n}` })).id;
    await call(`/campaigns/${id}`, "PATCH", { schedule: ALL_DAY, approvalMode: opts.approvalMode ?? "every_wave" });
    await call(`/campaigns/${id}/sequence`, "PUT", { steps: opts.steps ?? ONE_STEP });
    await call(`/campaigns/${id}/mailboxes`, "PUT", { mailboxIds: [inboxId] });
    const added = await json<{ added: number }>(`/campaigns/${id}/leads`, "POST", { listId: imported.listId });
    expect(added.added).toBe(emails.length);
    expect((await call(`/campaigns/${id}/start`, "POST")).status).toBe(200);
    return { id, listId: imported.listId };
  }
  const jobsOf = (campaignId: string) => sql<{ id: string; state: string; to_address: string; step_index: number }>("SELECT id, state, to_address, step_index FROM send_jobs WHERE campaign_id = ? ORDER BY to_address, step_index", campaignId);
  const leadState = async (campaignId: string, email: string) =>
    (await sql<{ state: string; stop_reason: string | null }>("SELECT cl.state, cl.stop_reason FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE cl.campaign_id = ? AND l.email = ?", campaignId, email))[0];

  describe("bug fixes", () => {
    it("sets up its own dry-run inbox", async () => {
      inboxId = (await json<{ id: string }>("/mailboxes", "POST", { address: "fixes@example.com", fromName: "Fardin", connector: "dryrun" })).id;
      expect((await call(`/mailboxes/${inboxId}`, "PATCH", { status: "active", minGapSeconds: 60, maxGapSeconds: 90, dailyCap: 200 })).status).toBe(200);
      // Out of ramp-up, so the daily cap does not limit these tests.
      await run("UPDATE mailboxes SET ramp_started_at = ? WHERE id = ?", Date.now() - 90 * 86_400_000, inboxId);
    });

    it("an API key cannot switch approval off, and its edits always wait for the owner", async () => {
      const key = (await json<{ key: string }>("/keys", "POST", { name: "fixes script" })).key;
      const withKey = (path: string, method: string, body?: unknown) =>
        SELF.fetch(`${BASE}/api${path}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });

      const { id } = await campaignWith(["key-1@fixes-a.test"]);
      expect((await withKey(`/campaigns/${id}`, "PATCH", { approvalMode: "once" })).status).toBe(403);
      expect((await getCampaign(db(), id))!.approvalMode).toBe("every_wave");
      // Other edits by the key still work.
      expect((await withKey(`/campaigns/${id}`, "PATCH", { name: "Renamed by script" })).status).toBe(200);

      // In a "once" campaign the owner's edit is ready to send; the key's edit is not.
      const once = await campaignWith(["key-2@fixes-b.test"], { approvalMode: "once" });
      const [job] = await jobsOf(once.id);
      expect(job!.state).toBe("scheduled");
      await run("UPDATE send_jobs SET state = 'needs_approval' WHERE id = ?", job!.id);
      const [current] = await sql<{ subject: string; body_text: string }>("SELECT subject, body_text FROM send_jobs WHERE id = ?", job!.id);
      const edited = await withKey(`/jobs/${job!.id}`, "PATCH", { subject: current!.subject, bodyText: current!.body_text.replace("A quick idea.", "A quick idea, edited.") });
      expect(edited.status).toBe(200);
      expect((await edited.json<{ state: string }>()).state).toBe("needs_approval");
      expect((await withKey(`/jobs/${job!.id}/rerender`, "POST")).status).toBe(200);
      expect((await jobsOf(once.id))[0]!.state).toBe("needs_approval");
      expect((await call(`/jobs/${job!.id}/rerender`, "POST")).status).toBe(200);
      expect((await jobsOf(once.id))[0]!.state).toBe("scheduled");
    });

    it("an edit does not pull back an email that was approved meanwhile", async () => {
      const { id } = await campaignWith(["race@fixes-c.test"]);
      const [job] = await jobsOf(id);
      await json(`/campaigns/${id}/approve`, "POST", { all: true });
      const res = await call(`/jobs/${job!.id}`, "PATCH", { subject: "Changed", bodyText: "Hi Sam,\n\nChanged.\n\nFardin" });
      expect(res.status).toBe(409);
      expect((await jobsOf(id))[0]!.state).toBe("scheduled");
    });

    it("approving a day only approves what the owner had seen", async () => {
      const { id } = await campaignWith(["seen-1@fixes-d.test", "seen-2@fixes-e.test"]);
      const jobs = await jobsOf(id);
      const seenAt = Date.now();
      // One email is prepared or re-rendered after the owner loaded the list.
      await run("UPDATE send_jobs SET updated_at = ? WHERE id = ?", seenAt + 60_000, jobs[1]!.id);
      const r = await json<{ approved: number }>(`/campaigns/${id}/approve`, "POST", { all: true, seenAt });
      expect(r.approved).toBe(1);
      expect((await jobsOf(id)).map((j) => j.state)).toEqual(["scheduled", "needs_approval"]);
    });

    it("answering an unknown send never restarts someone who replied meanwhile", async () => {
      const { id } = await campaignWith(["unknown@fixes-f.test"], { steps: TWO_STEPS });
      const [job] = await jobsOf(id);
      await run("UPDATE send_jobs SET state = 'unknown' WHERE id = ?", job!.id);
      await run("UPDATE campaign_leads SET state = 'replied', stop_reason = 'Replied.' WHERE campaign_id = ?", id);
      expect((await call(`/jobs/${job!.id}/resolve`, "POST", { outcome: "not_sent" })).status).toBe(200);
      expect(await leadState(id, "unknown@fixes-f.test")).toMatchObject({ state: "replied" });
      expect((await jobsOf(id))[0]!.state).toBe("cancelled");
    });

    it("a reply from another address stops the person who was emailed", async () => {
      const { id } = await campaignWith(["boss@fixes-g.test"], { steps: TWO_STEPS });
      await json(`/campaigns/${id}/approve`, "POST", { all: true });
      await run("UPDATE send_jobs SET scheduled_at = ? WHERE campaign_id = ?", Date.now() - 1000, id);
      await run("UPDATE mailboxes SET send_lease_until = NULL WHERE id = ?", inboxId);
      expect((await processMailbox(env, db(), inboxId, Date.now())).sent).toBe(1);
      const [sent] = await sql<{ message_id: string }>("SELECT message_id FROM messages WHERE direction = 'out' AND to_address = 'boss@fixes-g.test'");
      const raw = new TextEncoder().encode(
        [`From: Assistant <assistant@fixes-g.test>`, `To: fixes@example.com`, `Subject: Re: Quick idea for Co`, `Message-ID: <reply-1@fixes-g.test>`, `In-Reply-To: <${sent!.message_id}>`, `Date: ${new Date().toUTCString()}`, "", "Thanks, the boss is interested. Can we talk Tuesday?"].join("\r\n"),
      );
      await ingestInbound(env, db(), { raw, envelopeTo: "fixes@example.com", envelopeFrom: "assistant@fixes-g.test" });
      expect(await leadState(id, "boss@fixes-g.test")).toMatchObject({ state: "replied", stop_reason: "Replied from assistant@fixes-g.test." });
    });

    it("a cancelled email stops its lead instead of blocking the planner", async () => {
      const { id } = await campaignWith(["cancel@fixes-h.test"]);
      const [job] = await jobsOf(id);
      expect((await call(`/jobs/${job!.id}/cancel`, "POST")).status).toBe(200);
      const summary = await planCampaign(env, db(), (await getCampaign(db(), id))!, Date.now());
      expect(summary.planned).toBe(0);
      expect(await leadState(id, "cancel@fixes-h.test")).toMatchObject({ state: "stopped", stop_reason: "Cancelled by you." });
    });

    it("explains why nothing was prepared", async () => {
      const { id } = await campaignWith(["note@fixes-i.test"], { steps: TWO_STEPS });
      const r = await json<{ planned: number; note: string | null }>(`/campaigns/${id}/plan`, "POST");
      expect(r.planned).toBe(0);
      expect(r.note).toMatch(/No lead is due/);
    });

    it("two runs at once for the same inbox send only one email", async () => {
      const { id } = await campaignWith(["race-1@fixes-j.test", "race-2@fixes-k.test"]);
      await json(`/campaigns/${id}/approve`, "POST", { all: true });
      // Both due now; the last send from this inbox was long ago.
      await run("UPDATE send_jobs SET scheduled_at = ? WHERE campaign_id = ?", Date.now() - 1000, id);
      await run("UPDATE messages SET at = at - 3600000 WHERE mailbox_id = ?", inboxId);
      await run("UPDATE mailboxes SET send_lease_until = NULL WHERE id = ?", inboxId);
      const now = Date.now();
      const results = await Promise.all([processMailbox(env, db(), inboxId, now), processMailbox(env, db(), inboxId, now)]);
      expect(results[0]!.sent + results[1]!.sent).toBe(1);
      // The lock is released afterwards.
      expect((await sql<{ send_lease_until: number | null }>("SELECT send_lease_until FROM mailboxes WHERE id = ?", inboxId))[0]!.send_lease_until).toBeNull();
    });

    it("an inbox whose credentials fail is switched off; its leads keep their place", async () => {
      const smtp = (await json<{ id: string }>("/mailboxes", "POST", { address: "broken@example.com", fromName: "Fardin", connector: "smtp2go", apiKey: "api-test-only-not-real", forwardTo: "owner@example.test" })).id;
      // Switched on directly: this test is about what happens at send time.
      await run("UPDATE mailboxes SET status = 'active', ramp_started_at = ?, credentials = 'v1.AAAA.BBBB' WHERE id = ?", Date.now() - 90 * 86_400_000, smtp);
      n += 1;
      const imported = await json<{ listId: string }>("/leads/import", "POST", { listName: `fixes ${n}`, leads: [{ email: "keeps@fixes-l.test" }] });
      await run("UPDATE leads SET verification = 'valid' WHERE email = 'keeps@fixes-l.test'");
      const id = (await json<{ id: string }>("/campaigns", "POST", { name: "Broken inbox" })).id;
      await call(`/campaigns/${id}`, "PATCH", { schedule: ALL_DAY, approvalMode: "once" });
      await call(`/campaigns/${id}/sequence`, "PUT", { steps: ONE_STEP });
      await call(`/campaigns/${id}/mailboxes`, "PUT", { mailboxIds: [smtp] });
      await call(`/campaigns/${id}/leads`, "POST", { listId: imported.listId });
      await call(`/campaigns/${id}/start`, "POST");
      await run("UPDATE send_jobs SET scheduled_at = ? WHERE campaign_id = ?", Date.now() - 1000, id);

      const result = await processMailbox(env, db(), smtp, Date.now());
      expect(result.sent).toBe(0);
      const [inbox] = await sql<{ status: string }>("SELECT status FROM mailboxes WHERE id = ?", smtp);
      expect(inbox!.status).toBe("error");
      expect((await jobsOf(id))[0]!.state).toBe("scheduled");
      expect(await leadState(id, "keeps@fixes-l.test")).toMatchObject({ state: "active" });
    });

    it("can give a campaign more inboxes than D1's parameter limit would allow in one insert", async () => {
      const { id } = await campaignWith(["many@fixes-m.test"]);
      const ids = [inboxId, ...Array.from({ length: 70 }, (_, i) => `mbx_missing_${i}`)];
      expect((await call(`/campaigns/${id}/mailboxes`, "PUT", { mailboxIds: ids })).status).toBe(200);
      expect((await json<{ mailboxIds: string[] }>(`/campaigns/${id}`)).mailboxIds).toEqual([inboxId]);
    });

    it("a lead uploaded again in a new sheet joins that list too", async () => {
      const first = await json<{ listId: string }>("/leads/import", "POST", { listName: "Sheet one", leads: [{ email: "twice@fixes-n.test" }, { email: "once@fixes-n.test" }] });
      const second = await json<{ listId: string; added: number }>("/leads/import", "POST", { listName: "Sheet two", leads: [{ email: "twice@fixes-n.test" }] });
      expect(second.added).toBe(0);
      const lists = await json<{ id: string; leads: number }[]>("/leads/lists");
      expect(lists.find((l) => l.id === first.listId)!.leads).toBe(2);
      expect(lists.find((l) => l.id === second.listId)!.leads).toBe(1);
      const inSecond = await json<{ leads: { email: string }[] }>(`/leads?listId=${second.listId}`);
      expect(inSecond.leads.map((l) => l.email)).toEqual(["twice@fixes-n.test"]);
    });

    it("someone still in one campaign is not added to another", async () => {
      const { id: busy } = await campaignWith(["busy@fixes-o.test"]);
      const lead = (await json<{ leads: { id: string }[] }>("/leads?search=busy@fixes-o")).leads[0]!;
      const other = (await json<{ id: string }>("/campaigns", "POST", { name: "Second campaign" })).id;
      expect(await json(`/campaigns/${other}/leads`, "POST", { leadIds: [lead.id] })).toMatchObject({ added: 0, inOtherCampaign: 1 });
      // Once the first campaign is done with them, they can be added.
      await run("UPDATE campaign_leads SET state = 'finished' WHERE campaign_id = ?", busy);
      expect(await json(`/campaigns/${other}/leads`, "POST", { leadIds: [lead.id], includeAlreadyEmailed: true })).toMatchObject({ added: 1 });
    });

    it("US holidays only hold back US leads", async () => {
      // Thanksgiving 2026 is Thursday 26 November; the Friday after is skipped too.
      const thanksgiving = Date.UTC(2026, 10, 26, 6, 0);
      const { id: uk } = await campaignWith(["uk@fixes-p.test"], { country: "UK" });
      const { id: us } = await campaignWith(["us@fixes-q.test"], { country: "US" });
      for (const campaignId of [uk, us]) {
        await call(`/campaigns/${campaignId}`, "PATCH", { schedule: { ...ALL_DAY, skipUsHolidays: true } });
        await run("DELETE FROM send_jobs WHERE campaign_id = ?", campaignId);
        await run("UPDATE campaign_leads SET next_due_at = ? WHERE campaign_id = ?", thanksgiving, campaignId);
        await planCampaign(env, db(), (await getCampaign(db(), campaignId))!, thanksgiving);
      }
      const ukJobs = await sql<{ wave_date: string }>("SELECT wave_date FROM send_jobs WHERE campaign_id = ?", uk);
      const usJobs = await sql<{ wave_date: string }>("SELECT wave_date FROM send_jobs WHERE campaign_id = ?", us);
      expect(ukJobs.map((j) => j.wave_date)).toEqual(["2026-11-26"]);
      expect(usJobs).toEqual([]); // Monday 30 November is past the planning horizon
    });

  });

  describe("features added after the review", () => {
    const sendAllDue = async (campaignId: string) => {
      await json(`/campaigns/${campaignId}/approve`, "POST", { all: true });
      await run("UPDATE send_jobs SET scheduled_at = ? WHERE campaign_id = ?", Date.now() - 1000, campaignId);
      await run("UPDATE messages SET at = at - 3600000 WHERE mailbox_id = ?", inboxId);
      await run("UPDATE mailboxes SET send_lease_until = NULL, min_gap_seconds = 20 WHERE id = ?", inboxId);
      let sent = 0;
      // One send per run (the gap between sends), so step the clock forward.
      for (let i = 0; i < 5; i++) {
        await run("UPDATE messages SET at = at - 600000 WHERE mailbox_id = ?", inboxId);
        sent += (await processMailbox(env, db(), inboxId, Date.now())).sent;
      }
      return sent;
    };

    it("sends at most the company limit to one recipient domain a day, webmail aside", async () => {
      const settings = await json<Record<string, unknown>>("/settings");
      expect((await call("/settings", "PUT", { ...settings, companyDailyCap: 2 })).status).toBe(200);
      const { id } = await campaignWith(["a@capco.test", "b@capco.test", "c@capco.test"]);
      await sendAllDue(id);
      expect(await sql("SELECT id FROM messages WHERE direction = 'out' AND to_address LIKE '%@capco.test'")).toHaveLength(2);
      const waiting = await sql<{ state: string; error: string | null }>("SELECT state, error FROM send_jobs WHERE campaign_id = ? AND state = 'scheduled'", id);
      expect(waiting).toHaveLength(1);
      expect(waiting[0]!.error).toMatch(/already went to capco.test/);
      await call("/settings", "PUT", { ...settings, companyDailyCap: 0 });
    });

    it("adds the inbox signature above the opt-out line, with merge tags filled", async () => {
      expect((await call(`/mailboxes/${inboxId}`, "PATCH", { signature: "{{sender_name}}\nfixes.example" })).status).toBe(200);
      const { id } = await campaignWith(["sig@fixes-r.test"]);
      const preview = await json<{ body: string }>(`/campaigns/${id}/preview?step=0`);
      expect(preview.body).toContain("Fardin\n\nFardin\nfixes.example\n\nReply \"stop\"");
      const [job] = await sql<{ body_text: string }>("SELECT body_text FROM send_jobs WHERE campaign_id = ?", id);
      expect(job!.body_text).toContain("Fardin\nfixes.example");
      await call(`/mailboxes/${inboxId}`, "PATCH", { signature: "" });
    });

    it("sends one step to the owner as a test, rendered for a real lead, without emailing the lead", async () => {
      const { id } = await campaignWith(["testsend@fixes-s.test"], { steps: TWO_STEPS });
      const r = await call(`/campaigns/${id}/test-send`, "POST", { to: "me@owner.test", step: 1 });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ok: true, dryRun: true, from: "fixes@example.com", lead: "testsend@fixes-s.test" });
      const [msg] = await sql<{ subject: string; kind: string; body_text: string }>("SELECT subject, kind, body_text FROM messages WHERE to_address = 'me@owner.test'");
      expect(msg).toMatchObject({ kind: "test", subject: "[Test] Re: Quick idea for Co" });
      expect(msg!.body_text).toContain("Hi Sam, any thoughts?");
      expect(await sql("SELECT id FROM messages WHERE to_address = 'testsend@fixes-s.test'")).toHaveLength(0);
      // Never to a suppressed address.
      await call("/suppressions", "POST", { kind: "email", value: "blocked@owner.test" });
      expect((await call(`/campaigns/${id}/test-send`, "POST", { to: "blocked@owner.test" })).status).toBe(409);
    });

    it("duplicates a campaign as a draft without its leads, and archives one for good", async () => {
      const { id } = await campaignWith(["dup@fixes-t.test"], { steps: TWO_STEPS, approvalMode: "once" });
      const copy = await json<{ id: string }>(`/campaigns/${id}/duplicate`, "POST");
      const detail = await json<{ campaign: { name: string; status: string; approvalMode: string }; steps: unknown[]; mailboxIds: string[]; stats: { leads: Record<string, number> } }>(`/campaigns/${copy.id}`);
      expect(detail.campaign).toMatchObject({ status: "draft", approvalMode: "once" });
      expect(detail.campaign.name).toMatch(/\(copy\)$/);
      expect(detail.steps).toHaveLength(2);
      expect(detail.mailboxIds).toEqual([inboxId]);
      expect(detail.stats.leads).toEqual({});

      // A running campaign must be paused first.
      expect((await call(`/campaigns/${id}/archive`, "POST")).status).toBe(409);
      await call(`/campaigns/${id}/pause`, "POST");
      expect(await json(`/campaigns/${id}/archive`, "POST")).toEqual({ cancelled: 1, stopped: 1 });
      expect((await getCampaign(db(), id))!.status).toBe("archived");
      expect(await leadState(id, "dup@fixes-t.test")).toMatchObject({ state: "stopped" });
      // The lead is free for another campaign, and the archived one cannot start again.
      expect((await call(`/campaigns/${id}/start`, "POST")).status).toBe(409);
      // An API key cannot archive, duplicate or send tests.
      const key = (await json<{ key: string }>("/keys", "POST", { name: "fixes script 2" })).key;
      for (const path of [`/campaigns/${copy.id}/archive`, `/campaigns/${copy.id}/duplicate`, `/campaigns/${copy.id}/test-send`]) {
        expect((await SELF.fetch(`${BASE}/api${path}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: "{}" })).status).toBe(403);
      }
    });

    it("exports the do-not-contact list as CSV and imports one", async () => {
      const r = await call("/suppressions/bulk", "POST", {
        rows: [
          { value: "Csv-1@Fixes-U.test", reason: "opt_out", note: "said no, politely" },
          { value: "@whole-company.test" },
          { value: "csv-1@fixes-u.test" },
          { value: "not an address" },
        ],
      });
      expect(await r.json()).toEqual({ added: 2, alreadyListed: 1, skipped: 1 });
      const csv = await (await call("/suppressions/export")).text();
      expect(csv.split("\r\n")[0]).toBe("kind,value,reason,note,source,added");
      expect(csv).toContain('email,csv-1@fixes-u.test,opt_out,"said no, politely",csv upload,');
      expect(csv).toContain("domain,whole-company.test,manual,,csv upload,");
    });

    it("warns once a day when complaints pass 0.1%, before the 0.3% pause", async () => {
      // 1 complaint in 600 campaign emails from one domain (0.17%).
      const now = Date.now();
      const rows = Array.from({ length: 600 }, (_, i) => ({ i }));
      await run(
        `INSERT INTO messages (id, direction, mailbox_id, from_address, to_address, subject, message_id, kind, status, delivery_status, at, created_at)
         SELECT 'cmpl_' || json_extract(value, '$.i'), 'out', ?, 'warn@complaints.test', 'x' || json_extract(value, '$.i') || '@far.test', 's', '<c' || json_extract(value, '$.i') || '@complaints.test>', 'campaign', 'sent',
                CASE WHEN json_extract(value, '$.i') = 0 THEN 'complained' ELSE 'delivered' END, ?, ?
         FROM json_each(?)`,
        inboxId, now - 3600_000, now - 3600_000, JSON.stringify(rows),
      );
      const before = await sql("SELECT id FROM audit_log WHERE action = 'warning.complaints'");
      await runAutoPause(env, db(), now);
      await runAutoPause(env, db(), now + 60_000);
      const after = await sql<{ entity_id: string }>("SELECT entity_id FROM audit_log WHERE action = 'warning.complaints'");
      expect(after.length - before.length).toBe(1);
      await run("DELETE FROM messages WHERE id LIKE 'cmpl_%'");
    });

    it("the daily DNS check pauses inboxes whose SPF or DKIM broke", async () => {
      const now = Date.now();
      // Every other domain was checked just now; this inbox's domain passed two days ago.
      await run("UPDATE domains SET dns_report = json_set(coalesce(dns_report, '{}'), '$.checkedAt', ?, '$.overall', 'pass')", now);
      const [{ domain_id }] = (await sql<{ domain_id: string }>("SELECT domain_id FROM mailboxes WHERE id = ?", inboxId)) as [{ domain_id: string }];
      await run("UPDATE domains SET dns_report = json_set(dns_report, '$.checkedAt', ?) WHERE id = ?", now - 2 * 86_400_000, domain_id);
      await run("UPDATE mailboxes SET status = 'active' WHERE id = ?", inboxId);
      // The records are gone.
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
        if (url.hostname === "cloudflare-dns.com") return Response.json({ Status: 0, Answer: [] });
        throw new Error(`Unexpected request: ${url.hostname}`);
      });
      const checked = await recheckDns(env, db(), now);
      expect(checked).toEqual(["example.com"]);
      const [inbox] = await sql<{ status: string; status_reason: string }>("SELECT status, status_reason FROM mailboxes WHERE id = ?", inboxId);
      expect(inbox).toMatchObject({ status: "paused" });
      expect(inbox!.status_reason).toMatch(/SPF or DKIM/);
      // Checked again only after about a day.
      expect(await recheckDns(env, db(), now + 60_000)).toEqual([]);
      await run("UPDATE mailboxes SET status = 'active', status_reason = NULL WHERE id = ?", inboxId);
    });

    it("a soft bounce holds the lead's next email; three in a row count as a hard bounce", async () => {
      const { id } = await campaignWith(["soft@fixes-v.test"], { steps: TWO_STEPS });
      await sendAllDue(id);
      const [sent] = await sql<{ id: string; campaign_lead_id: string }>("SELECT id, campaign_lead_id FROM messages WHERE direction = 'out' AND to_address = 'soft@fixes-v.test'");
      await run("UPDATE messages SET delivery_status = 'bounced_soft' WHERE id = ?", sent!.id);
      const now = Date.now();
      expect(await handleSoftBounce(db(), { campaignLeadId: sent!.campaign_lead_id }, "soft@fixes-v.test", now)).toBe("held");
      const [lead] = await sql<{ state: string; next_due_at: number }>("SELECT state, next_due_at FROM campaign_leads WHERE id = ?", sent!.campaign_lead_id);
      expect(lead!.state).toBe("active");
      expect(lead!.next_due_at).toBeGreaterThanOrEqual(now + 2 * 86_400_000);

      for (const n of [1, 2]) {
        await run(
          "INSERT INTO messages (id, direction, mailbox_id, from_address, to_address, subject, kind, status, delivery_status, at, created_at) VALUES (?, 'out', ?, 'fixes@example.com', 'soft@fixes-v.test', 's', 'campaign', 'sent', 'bounced_soft', ?, ?)",
          `soft_${n}`, inboxId, now, now,
        );
      }
      expect(await handleSoftBounce(db(), { campaignLeadId: sent!.campaign_lead_id }, "soft@fixes-v.test", now)).toBe("suppressed");
      expect(await leadState(id, "soft@fixes-v.test")).toMatchObject({ state: "bounced" });
      expect(await sql("SELECT id FROM suppressions WHERE value = 'soft@fixes-v.test' AND reason = 'bounce'")).toHaveLength(1);
    });
  });

  describe("second review", () => {
    it("an API key cannot change a started campaign that sends without per-day approval", async () => {
      const key = (await json<{ key: string }>("/keys", "POST", { name: "second review" })).key;
      const withKey = (path: string, method: string, body?: unknown) =>
        SELF.fetch(`${BASE}/api${path}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
      const once = await campaignWith(["once-1@second-a.test"], { approvalMode: "once" });
      const imported = await json<{ listId: string }>("/leads/import", "POST", { listName: "second extra", leads: [{ email: "once-2@second-b.test" }] });
      expect((await withKey(`/campaigns/${once.id}`, "PATCH", { dailyNewLeads: 2000 })).status).toBe(403);
      expect((await withKey(`/campaigns/${once.id}/sequence`, "PUT", { steps: TWO_STEPS })).status).toBe(403);
      expect((await withKey(`/campaigns/${once.id}/leads`, "POST", { listId: imported.listId })).status).toBe(403);
      // Nor point another campaign's follow-up path at it, which would add leads to it too.
      const other = await campaignWith(["once-3@second-c.test"]);
      expect((await withKey(`/campaigns/${other.id}/triggers`, "PUT", { triggers: [{ event: "click", targetCampaignId: once.id }] })).status).toBe(403);
      // The owner can, and a per-day campaign stays open to the key.
      expect((await call(`/campaigns/${once.id}`, "PATCH", { dailyNewLeads: 40 })).status).toBe(200);
      expect((await withKey(`/campaigns/${other.id}`, "PATCH", { dailyNewLeads: 40 })).status).toBe(200);
    });

    it("approves only the emails sent by id, and a browser clock running fast does not widen it", async () => {
      const { id } = await campaignWith(["ids-1@second-d.test", "ids-2@second-e.test", "ids-3@second-f.test"]);
      const jobs = await jobsOf(id);
      const now = Date.now();
      // The third was changed a minute from now (server time), after a browser with a clock an hour fast loaded it.
      await run("UPDATE send_jobs SET updated_at = ? WHERE id = ?", now + 60_000, jobs[2]!.id);
      const r = await json<{ approved: number }>(`/campaigns/${id}/approve`, "POST", { jobIds: [jobs[0]!.id, jobs[2]!.id], seenAt: now + 3_600_000 });
      expect(r.approved).toBe(1);
      expect((await jobsOf(id)).map((j) => j.state)).toEqual(["scheduled", "needs_approval", "needs_approval"]);
      // The queue tells the browser when each email last changed, in server time.
      const queue = await json<{ id: string; updatedAt: string }[]>(`/campaigns/${id}/queue`);
      expect(queue.every((j) => typeof j.updatedAt === "string" && Date.parse(j.updatedAt) > 0)).toBe(true);
    });

    it("leads cannot be added to a finished or archived campaign", async () => {
      const { id } = await campaignWith(["fin-1@second-g.test"]);
      await call(`/campaigns/${id}/pause`, "POST");
      await call(`/campaigns/${id}/archive`, "POST");
      const imported = await json<{ listId: string }>("/leads/import", "POST", { listName: "second late", leads: [{ email: "fin-2@second-h.test" }] });
      const res = await call(`/campaigns/${id}/leads`, "POST", { listId: imported.listId });
      expect(res.status).toBe(409);
      expect(await sql("SELECT cl.id FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE l.email = 'fin-2@second-h.test'")).toHaveLength(0);
    });

    it("follow-ups pinned to a switched-off inbox do not take the planner's places", async () => {
      const { id } = await campaignWith(["pin-1@second-i.test", "pin-2@second-j.test"], { steps: TWO_STEPS });
      // pin-1 is mid-sequence on an inbox that has since been switched off.
      const other = (await json<{ id: string }>("/mailboxes", "POST", { address: "off@example.com", fromName: "Off", connector: "dryrun" })).id;
      await run("INSERT INTO campaign_mailboxes (campaign_id, mailbox_id) VALUES (?, ?)", id, other);
      await run("DELETE FROM send_jobs WHERE campaign_id = ?", id);
      await run(
        "UPDATE campaign_leads SET steps_sent = CASE WHEN lead_id = (SELECT id FROM leads WHERE email = 'pin-1@second-i.test') THEN 1 ELSE 0 END, mailbox_id = CASE WHEN lead_id = (SELECT id FROM leads WHERE email = 'pin-1@second-i.test') THEN ? ELSE NULL END, next_due_at = 0 WHERE campaign_id = ?",
        other,
        id,
      );
      // With room for one lead per batch, the stuck follow-up used to come first every time.
      const due = await dueCampaignLeads(db(), id, Date.now() + 86_400_000, 1);
      expect(due.map((d) => d.email)).toEqual(["pin-2@second-j.test"]);
      // Switched back on, it is due again.
      await run("UPDATE mailboxes SET status = 'active' WHERE id = ?", other);
      expect((await dueCampaignLeads(db(), id, Date.now() + 86_400_000, 1)).map((d) => d.email)).toEqual(["pin-1@second-i.test"]);
      await run("UPDATE mailboxes SET status = 'paused' WHERE id = ?", other);
    });

    it("a cancel that loses the race to a send leaves the job as it is", async () => {
      const { id } = await campaignWith(["cancel@second-k.test"]);
      const [job] = await jobsOf(id);
      await run("UPDATE send_jobs SET state = 'claimed' WHERE id = ?", job!.id);
      expect((await call(`/jobs/${job!.id}/cancel`, "POST")).status).toBe(409);
      expect((await jobsOf(id))[0]!.state).toBe("claimed");
      await run("UPDATE send_jobs SET state = 'cancelled' WHERE id = ?", job!.id);
    });

    it("an away message the AI spots holds the sequence instead of stopping it", async () => {
      const { id } = await campaignWith(["away@second-l.test"], { steps: TWO_STEPS });
      await json(`/campaigns/${id}/approve`, "POST", { all: true });
      await run("UPDATE send_jobs SET scheduled_at = ? WHERE campaign_id = ?", Date.now() - 1000, id);
      await run("UPDATE mailboxes SET send_lease_until = NULL WHERE id = ?", inboxId);
      await run("UPDATE messages SET at = at - 3600000 WHERE mailbox_id = ?", inboxId);
      expect((await processMailbox(env, db(), inboxId, Date.now())).sent).toBe(1);
      const [sent] = await sql<{ message_id: string }>("SELECT message_id FROM messages WHERE direction = 'out' AND to_address = 'away@second-l.test'");
      // No auto-reply headers, and wording the rules do not know.
      const raw = new TextEncoder().encode(
        [`From: away@second-l.test`, `To: fixes@example.com`, `Subject: Re: Quick idea for Co`, `Message-ID: <away-1@second-l.test>`, `In-Reply-To: <${sent!.message_id}>`, `Date: ${new Date().toUTCString()}`, "", "Travelling with patchy signal, reachable again on the 3rd."].join("\r\n"),
      );
      const result = await ingestInbound(env, db(), { raw, envelopeTo: "fixes@example.com", envelopeFrom: "away@second-l.test" }, { classify: async () => "out_of_office" });
      expect(result.kind).toBe("auto_reply");
      expect(await leadState(id, "away@second-l.test")).toMatchObject({ state: "active" });
    });

    it("a DNS server failure is an error, never 'no records'", async () => {
      const { dohResolver } = await import("../src/core/deliverability/dns");
      const failing = dohResolver(async () => Response.json({ Status: 2 }));
      await expect(failing("example.com", "MX")).rejects.toThrow(/status 2/);
      const missing = dohResolver(async () => Response.json({ Status: 3 }));
      expect(await missing("nothing.example", "MX")).toEqual([]);
    });

    it("the click webhook and follow-up path fire on the first real click only", async () => {
      const { id } = await campaignWith(["click@second-m.test"]);
      const [job] = await jobsOf(id);
      const { signToken } = await import("../src/core/tracking/tokens");
      const { trackingSecret } = await import("../src/worker/outbound");
      const token = await signToken(trackingSecret(env), { t: "c", j: job!.id, u: "https://example.org/x" });
      const before = await sql("SELECT id FROM webhook_deliveries");
      const person = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15" };
      for (let i = 0; i < 3; i++) expect((await SELF.fetch(`${BASE}/t/c/${token}`, { headers: person, redirect: "manual" })).status).toBe(302);
      const events = await sql<{ automated: number }>("SELECT automated FROM events WHERE job_id = ? AND type = 'click'", job!.id);
      expect(events).toHaveLength(3);
      expect(await (await import("../src/worker/store")).hadHumanClick(db(), job!.id)).toBe(true);
      expect((await sql("SELECT id FROM webhook_deliveries")).length - before.length).toBeLessThanOrEqual(1);
    });
  });
}
