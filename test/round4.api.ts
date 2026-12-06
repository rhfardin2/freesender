import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { VERIFY_VERSION } from "../src/core/leads/verify";
import { verifyPending } from "../src/worker/address-check";
import { ingestInbound } from "../src/worker/inbound";
import { runProbe } from "../src/worker/probe";
import { planCampaign } from "../src/worker/sequencer";
import { getCampaign } from "../src/worker/store";
import { LISTED_ON_SITE } from "../src/core/leads/probe";
import { createDb } from "../src/worker/store";

/**
 * Bounce checker (2026-12-01): addresses are checked in the background after an
 * upload, checked again when the checker gets stricter, and a real hard bounce
 * marks the address bad (and its domain for a fresh look when the domain is gone).
 * Registered last from api.test.ts.
 */

const BASE = "http://localhost:8795";

/**
 * DNS over HTTPS for a few made-up domains; anything not listed does not exist.
 * Registry lookups find nothing. Websites are served from `sites` (host → status
 * and page); any other website cannot be reached.
 */
function fakeDns(zone: Record<string, string[]>, sites: Record<string, { status: number; html?: string }> = {}) {
  const codes: Record<string, number> = { A: 1, AAAA: 28, MX: 15 };
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (/^rdap\./.test(url.hostname)) return new Response("not found", { status: 404 });
    if (url.hostname !== "cloudflare-dns.com") {
      const site = sites[url.hostname];
      if (!site) throw new TypeError("connection refused");
      return new Response(site.html ?? "", { status: site.status, headers: { "Content-Type": "text/html" } });
    }
    const name = url.searchParams.get("name")!;
    const type = url.searchParams.get("type")!;
    const known = Object.keys(zone).some((k) => k.startsWith(`${name} `));
    return Response.json({ Status: known ? 0 : 3, Answer: (zone[`${name} ${type}`] ?? []).map((data) => ({ type: codes[type], data })) });
  }) as typeof fetch;
}

export function registerRound4(getCookie: () => string) {
  const call = (path: string, method = "GET", body?: unknown) =>
    SELF.fetch(`${BASE}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: getCookie() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async <T>(path: string, method = "GET", body?: unknown) => (await call(path, method, body)).json<T>();
  const lead = async (email: string) =>
    (await env.DB.prepare("SELECT verification, verification_detail, verify_version FROM leads WHERE email = ?").bind(email).first<{ verification: string; verification_detail: string; verify_version: number }>())!;

  describe("bounce checker (2026-12-01)", () => {
    const zone = {
      "alive-venue.test MX": ["10 mx.alive-venue.test."],
      "mx.alive-venue.test A": ["192.0.2.10"],
      "dead-server.test MX": ["10 mail.nowhere-host.test."],
    };

    it("checks a new upload in the background, with nobody on the page", async () => {
      await json("/leads/import", "POST", {
        listName: "round4 uploads",
        leads: ["owner@alive-venue.test", "owner@gone-venue.test", "owner@dead-server.test", "red-barn@gmail.com", "events@alive-venue.test"].map((email) => ({ email, custom: {} })),
      });
      const db = createDb(env.DB);
      for (let i = 0; i < 20 && (await verifyPending(db, fakeDns(zone))).checked > 0; i++);
      expect(await lead("owner@alive-venue.test")).toMatchObject({ verification: "valid", verify_version: VERIFY_VERSION });
      expect(await lead("owner@gone-venue.test")).toMatchObject({ verification: "invalid", verification_detail: "This domain does not exist." });
      expect(await lead("owner@dead-server.test")).toMatchObject({ verification: "invalid", verification_detail: "Its mail server does not exist, so nothing can be delivered." });
      expect(await lead("red-barn@gmail.com")).toMatchObject({ verification: "invalid" });
    });

    it("checks again what an older, looser checker passed, but never revives an invalid address", async () => {
      await env.DB.prepare("UPDATE leads SET verification = 'valid', verify_version = 1 WHERE email = 'events@alive-venue.test'").run();
      await env.DB.prepare("UPDATE leads SET verify_version = 1 WHERE email = 'owner@gone-venue.test'").run();
      // The domain has since lost its mail server.
      const db = createDb(env.DB);
      for (let i = 0; i < 20 && (await verifyPending(db, fakeDns({ "alive-venue.test MX": [] }))).checked > 0; i++);
      expect(await lead("events@alive-venue.test")).toMatchObject({ verification: "invalid", verify_version: VERIFY_VERSION });
      expect(await lead("owner@gone-venue.test")).toMatchObject({ verification: "invalid", verify_version: 1 });
    });

    it("marks an address bad after a hard bounce, and has its domain looked at again when the domain is gone", async () => {
      await json("/leads/import", "POST", { listName: "round4 bounces", leads: ["first@lapsed-venue.test", "second@lapsed-venue.test"].map((email) => ({ email, custom: {} })) });
      await env.DB.prepare(`UPDATE leads SET verification = 'valid', verify_version = ${VERIFY_VERSION} WHERE email LIKE '%@lapsed-venue.test'`).run();
      const res = await SELF.fetch(`${BASE}/api/hooks/smtp2go`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-webhook-secret" },
        body: JSON.stringify({ event: "bounce", bounce: "hard", rcpt: "first@lapsed-venue.test", context: "550 5.1.2 Domain not found" }),
      });
      expect(res.status).toBe(200);
      expect(await lead("first@lapsed-venue.test")).toMatchObject({ verification: "invalid" });
      expect((await lead("first@lapsed-venue.test")).verification_detail).toMatch(/^It bounced/);
      expect(await lead("second@lapsed-venue.test")).toMatchObject({ verification: "valid", verify_version: 0 });
    });

    it("reads the business's website, and holds a lead before its first email when the site says the address is doubtful (verify v3)", async () => {
      const inbox = (await json<{ id: string }>("/mailboxes", "POST", { address: "round4@example.com", fromName: "Fardin", connector: "dryrun" })).id;
      // Switched on directly: the DNS report that switching on needs is not what this test is about.
      await env.DB.prepare("UPDATE mailboxes SET status = 'active', daily_cap = 50, ramp_started_at = ? WHERE id = ?").bind(Date.now() - 90 * 86_400_000, inbox).run();
      const emails = ["owner@listed-farm.test", "owner@closed-farm.test", "mike@gmail-farm.test"];
      const imported = await json<{ listId: string }>("/leads/import", "POST", { listName: "round4 sites", leads: emails.map((email) => ({ email, custom: {} })) });
      // An older checker passed them all, so they are in a running campaign.
      await env.DB.prepare("UPDATE leads SET verification = 'valid', verify_version = 2 WHERE email IN (SELECT value FROM json_each(?))").bind(JSON.stringify(emails)).run();
      const campaign = (await json<{ id: string }>("/campaigns", "POST", { name: "Round4 sites" })).id;
      await call(`/campaigns/${campaign}`, "PATCH", { schedule: { start: "00:00", end: "23:59", days: [0, 1, 2, 3, 4, 5, 6], timezoneMode: "fixed", timezone: "Etc/UTC", skipUsHolidays: false } });
      await call(`/campaigns/${campaign}/sequence`, "PUT", {
        steps: [{ delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "hi", body: "hey\n\nFardin", weight: 1, active: true }] }],
      });
      await call(`/campaigns/${campaign}/mailboxes`, "PUT", { mailboxIds: [inbox] });
      expect((await json<{ added: number }>(`/campaigns/${campaign}/leads`, "POST", { listId: imported.listId })).added).toBe(3);
      expect((await call(`/campaigns/${campaign}/start`, "POST")).status).toBe(200);
      // Starting plans the first emails; they wait for the owner.
      const waiting = await env.DB.prepare("SELECT COUNT(*) AS n FROM send_jobs WHERE campaign_id = ? AND step_index = 0 AND state = 'needs_approval'").bind(campaign).first<{ n: number }>();
      expect(waiting?.n).toBe(3);

      const zone = {
        "listed-farm.test MX": ["10 mx.listed-farm.test."],
        "mx.listed-farm.test A": ["192.0.2.10"],
        "closed-farm.test MX": ["10 mx.closed-farm.test."],
        "mx.closed-farm.test A": ["192.0.2.11"],
        "gmail-farm.test MX": ["10 mx.gmail-farm.test."],
        "mx.gmail-farm.test A": ["192.0.2.12"],
      };
      const sites = {
        "listed-farm.test": { status: 200, html: `<a href="mailto:owner@listed-farm.test">Email the owner</a>` },
        "closed-farm.test": { status: 404 },
        "www.closed-farm.test": { status: 404 },
        "gmail-farm.test": { status: 200, html: `<footer>Questions? gmailfarm@gmail.com</footer>` },
      };
      const db = createDb(env.DB);
      let held = 0;
      for (let i = 0; i < 20; i++) {
        const run = await verifyPending(db, fakeDns(zone, sites));
        held += run.held;
        if (run.checked === 0) break;
      }
      expect(held).toBe(2);
      expect(await lead("owner@listed-farm.test")).toMatchObject({ verification: "valid", verification_detail: "Listed on their own website.", verify_version: VERIFY_VERSION });
      expect(await lead("owner@closed-farm.test")).toMatchObject({ verification: "risky", verify_version: VERIFY_VERSION });
      expect(await lead("mike@gmail-farm.test")).toMatchObject({ verification: "risky" });

      const state = async (email: string) =>
        (await env.DB.prepare(
          "SELECT cl.state, cl.stop_reason, (SELECT GROUP_CONCAT(j.state) FROM send_jobs j WHERE j.campaign_lead_id = cl.id) AS jobs FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE cl.campaign_id = ? AND l.email = ?",
        )
          .bind(campaign, email)
          .first<{ state: string; stop_reason: string | null; jobs: string }>())!;
      expect(await state("owner@listed-farm.test")).toMatchObject({ state: "active", jobs: "needs_approval" });
      expect(await state("owner@closed-farm.test")).toMatchObject({ state: "stopped", jobs: "cancelled" });
      expect((await state("owner@closed-farm.test")).stop_reason).toMatch(/^Held before the first email: Their website is gone/);
      expect(await state("mike@gmail-farm.test")).toMatchObject({ state: "stopped", jobs: "cancelled" });
    });

    it("sends a hello from the throwaway inbox first, and a bounce on it stops the lead before any campaign email (address check)", async () => {
      const db = createDb(env.DB);
      const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
      const burner = (await json<{ id: string }>("/mailboxes", "POST", { address: "hello@burner.test", fromName: "Tim", connector: "dryrun" })).id;
      const sender = (await json<{ id: string }>("/mailboxes", "POST", { address: "campaign@probe-sender.test", fromName: "Tim", connector: "dryrun" })).id;
      await run("UPDATE mailboxes SET status = 'active', daily_cap = 50, min_gap_seconds = 20, ramp_started_at = ? WHERE id IN (?, ?)", Date.now() - 90 * 86_400_000, burner, sender);

      const emails = ["owner@probe-unknown.test", "owner@probe-listed.test"] as const;
      const imported = await json<{ listId: string }>("/leads/import", "POST", { listName: "round4 probe", leads: emails.map((email) => ({ email, firstName: "Sam", company: "Barn Co", custom: {} })) });
      await run(`UPDATE leads SET verification = 'valid', verify_version = ${VERIFY_VERSION}, verification_detail = 'Mail server found.' WHERE email = ?`, emails[0]);
      await run(`UPDATE leads SET verification = 'valid', verify_version = ${VERIFY_VERSION}, verification_detail = ? WHERE email = ?`, LISTED_ON_SITE, emails[1]);

      // The owner switches the check on (and an inbox must be chosen).
      const settings = await json<Record<string, unknown>>("/settings");
      expect((await call("/settings", "PUT", { ...settings, probeEnabled: true, probeMailboxId: "" })).status).toBe(400);
      expect((await call("/settings", "PUT", { ...settings, probeEnabled: true, probeMailboxId: burner, probeDailyCap: 50, probeWaitHours: 12 })).status).toBe(200);

      const campaign = (await json<{ id: string }>("/campaigns", "POST", { name: "Round4 probe" })).id;
      await call(`/campaigns/${campaign}`, "PATCH", { schedule: { start: "00:00", end: "23:59", days: [0, 1, 2, 3, 4, 5, 6], timezoneMode: "fixed", timezone: "Etc/UTC", skipUsHolidays: false } });
      await call(`/campaigns/${campaign}/sequence`, "PUT", {
        steps: [{ delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "hi", body: "hey\n\nTim", weight: 1, active: true }] }],
      });
      await call(`/campaigns/${campaign}/mailboxes`, "PUT", { mailboxIds: [sender] });
      expect((await json<{ added: number }>(`/campaigns/${campaign}/leads`, "POST", { listId: imported.listId })).added).toBe(2);
      expect((await call(`/campaigns/${campaign}/start`, "POST")).status).toBe(200);
      const jobsTo = async () => (await env.DB.prepare("SELECT to_address FROM send_jobs WHERE campaign_id = ? AND state != 'cancelled' ORDER BY to_address").bind(campaign).all<{ to_address: string }>()).results.map((r) => r.to_address);
      // Nobody gets a first email before a hello, not even an address listed on its own site (2026-12-03).
      expect(await jobsTo()).toEqual([]);

      // Wednesday 10:00 in Chicago: a hello goes out to each, from the throwaway inbox.
      const wednesday = Date.UTC(2026, 11, 2, 16);
      // Starting stamps "due now" on the real clock; this story runs on its own clock, so it is due from Wednesday.
      await run("UPDATE campaign_leads SET next_due_at = ? WHERE campaign_id = ?", wednesday, campaign);
      // (Fast mode, so leads left waiting by earlier tests do not take this run's turn.)
      await call("/settings", "PUT", { ...settings, probeEnabled: true, probeMailboxId: burner, probeDailyCap: 50, probeWaitHours: 12, probeFast: true });
      await runProbe(env, db, wednesday);
      await call("/settings", "PUT", { ...settings, probeEnabled: true, probeMailboxId: burner, probeDailyCap: 50, probeWaitHours: 12, probeFast: false });
      const helloTo = await env.DB.prepare("SELECT to_address FROM messages WHERE kind = 'probe' AND to_address IN (?, ?) ORDER BY to_address").bind(emails[0], emails[1]).all<{ to_address: string }>();
      expect(helloTo.results.map((r) => r.to_address)).toEqual(["owner@probe-listed.test", "owner@probe-unknown.test"]);
      const hello = await env.DB.prepare("SELECT kind, mailbox_id, to_address, subject, body_text, message_id FROM messages WHERE kind = 'probe' AND to_address = ?").bind(emails[0]).first<{ kind: string; mailbox_id: string; subject: string; body_text: string; message_id: string }>();
      expect(hello).toMatchObject({ mailbox_id: burner, subject: "quick q" });
      expect(hello!.body_text).toContain("hey Sam,");
      expect(hello!.body_text).toContain("Barn Co");
      expect((await runProbe(env, db, wednesday + 60_000)).sent).toBe(0); // nobody left to check

      // Not before its hello is 12 hours old...
      await planCampaign(env, db, (await getCampaign(db, campaign))!, wednesday + 6 * 3_600_000);
      expect(await jobsTo()).toEqual([]);
      // ...and a hard bounce on the hello stops the lead for good.
      const res = await SELF.fetch(`${BASE}/api/hooks/smtp2go`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-webhook-secret" },
        body: JSON.stringify({ event: "bounce", bounce: "hard", rcpt: emails[0], "message-id": hello!.message_id, context: "550 5.1.1 mailbox not found" }),
      });
      expect(res.status).toBe(200);
      await planCampaign(env, db, (await getCampaign(db, campaign))!, wednesday + 13 * 3_600_000);
      expect(await jobsTo()).toEqual(["owner@probe-listed.test"]);
      expect(await lead(emails[0])).toMatchObject({ verification: "invalid" });
      const cl = await env.DB.prepare("SELECT cl.state FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE cl.campaign_id = ? AND l.email = ?").bind(campaign, emails[0]).first<{ state: string }>();
      expect(cl?.state).toBe("bounced");
      // Hellos are not campaign sends: they never count in reports.
      const sent = await env.DB.prepare("SELECT count(*) AS n FROM messages WHERE kind = 'campaign' AND mailbox_id = ?").bind(burner).first<{ n: number }>();
      expect(sent?.n).toBe(0);

      await call("/settings", "PUT", { ...settings, probeEnabled: false });
    });

    it("lets a first email through once its hello is old enough without a bounce (address check)", async () => {
      const db = createDb(env.DB);
      const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
      const settings = await json<Record<string, unknown>>("/settings");
      const burner = (await env.DB.prepare("SELECT id FROM mailboxes WHERE address = 'hello@burner.test'").first<{ id: string }>())!.id;
      const sender = (await env.DB.prepare("SELECT id FROM mailboxes WHERE address = 'campaign@probe-sender.test'").first<{ id: string }>())!.id;
      expect((await call("/settings", "PUT", { ...settings, probeEnabled: true, probeMailboxId: burner })).status).toBe(200);
      const imported = await json<{ listId: string }>("/leads/import", "POST", { listName: "round4 probe ok", leads: [{ email: "owner@probe-fine.test", custom: {} }] });
      await run(`UPDATE leads SET verification = 'valid', verify_version = ${VERIFY_VERSION}, verification_detail = 'Mail server found.' WHERE email = 'owner@probe-fine.test'`);
      const campaign = (await json<{ id: string }>("/campaigns", "POST", { name: "Round4 probe ok" })).id;
      await call(`/campaigns/${campaign}`, "PATCH", { schedule: { start: "00:00", end: "23:59", days: [0, 1, 2, 3, 4, 5, 6], timezoneMode: "fixed", timezone: "Etc/UTC", skipUsHolidays: false } });
      await call(`/campaigns/${campaign}/sequence`, "PUT", {
        steps: [{ delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "hi", body: "hey\n\nTim", weight: 1, active: true }] }],
      });
      await call(`/campaigns/${campaign}/mailboxes`, "PUT", { mailboxIds: [sender] });
      await json(`/campaigns/${campaign}/leads`, "POST", { listId: imported.listId });
      expect((await call(`/campaigns/${campaign}/start`, "POST")).status).toBe(200);
      const hello = Date.now() - 13 * 3_600_000;
      await run("UPDATE leads SET probed_at = ? WHERE email = 'owner@probe-fine.test'", hello);
      await planCampaign(env, db, (await getCampaign(db, campaign))!, Date.now());
      const job = await env.DB.prepare("SELECT state FROM send_jobs WHERE campaign_id = ? AND to_address = 'owner@probe-fine.test'").bind(campaign).first<{ state: string }>();
      expect(job?.state).toBe("needs_approval");
      await call("/settings", "PUT", { ...settings, probeEnabled: false });
    });

    it("sends every waiting hello at once in fast mode, and two overlapping runs never send one twice (address check)", async () => {
      const db = createDb(env.DB);
      const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
      const settings = await json<Record<string, unknown>>("/settings");
      const burner = (await env.DB.prepare("SELECT id FROM mailboxes WHERE address = 'hello@burner.test'").first<{ id: string }>())!.id;
      const sender = (await env.DB.prepare("SELECT id FROM mailboxes WHERE address = 'campaign@probe-sender.test'").first<{ id: string }>())!.id;
      const emails: string[] = Array.from({ length: 6 }, (_, i) => `owner${i}@probe-fast.test`);
      const [first, second] = emails as [string, string];
      const imported = await json<{ listId: string }>("/leads/import", "POST", { listName: "round4 probe fast", leads: emails.map((email) => ({ email, custom: {} })) });
      await run(`UPDATE leads SET verification = 'valid', verify_version = ${VERIFY_VERSION}, verification_detail = 'Mail server found.' WHERE email LIKE '%@probe-fast.test'`);
      const campaign = (await json<{ id: string }>("/campaigns", "POST", { name: "Round4 probe fast" })).id;
      await call(`/campaigns/${campaign}/sequence`, "PUT", {
        steps: [{ delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "hi", body: "hey\n\nTim", weight: 1, active: true }] }],
      });
      await call(`/campaigns/${campaign}/mailboxes`, "PUT", { mailboxIds: [sender] });
      await json(`/campaigns/${campaign}/leads`, "POST", { listId: imported.listId });
      expect((await call(`/campaigns/${campaign}/start`, "POST")).status).toBe(200);

      // Spread out (a 1000-a-day cap still means 11 a run, every 5 minutes): one minute past the run, nothing.
      expect((await call("/settings", "PUT", { ...settings, probeEnabled: true, probeMailboxId: burner, probeDailyCap: 1000, probeFast: false })).status).toBe(200);
      const wednesday = Date.UTC(2026, 11, 2, 16, 1);
      expect((await runProbe(env, db, wednesday)).note).toBe("not this minute");
      // Fast: every minute, all of them, and an overlapping run finds nobody left.
      expect((await call("/settings", "PUT", { ...settings, probeEnabled: true, probeMailboxId: burner, probeDailyCap: 1000, probeFast: true })).status).toBe(200);
      const probesNow = async () => (await env.DB.prepare("SELECT count(*) AS n FROM messages WHERE kind = 'probe'").first<{ n: number }>())!.n;
      const before = await probesNow();
      const [a, b] = await Promise.all([runProbe(env, db, wednesday), runProbe(env, db, wednesday)]);
      // Every hello reported was sent once (earlier tests' leads may be in this batch too).
      expect(a.sent + b.sent).toBe((await probesNow()) - before);
      const hellos = await env.DB.prepare("SELECT to_address, count(*) AS n FROM messages WHERE kind = 'probe' AND to_address LIKE '%@probe-fast.test' GROUP BY to_address").all<{ n: number }>();
      expect(hellos.results).toHaveLength(6);
      expect(hellos.results.every((r) => r.n === 1)).toBe(true);

      // A reply to a hello is not forwarded and does not stop the lead; "stop" still suppresses.
      const reply = async (to: string, text: string) => {
        const hello = await env.DB.prepare("SELECT message_id FROM messages WHERE kind = 'probe' AND to_address = ?").bind(to).first<{ message_id: string }>();
        const raw = new TextEncoder().encode(
          [`From: <${to}>`, "To: hello@burner.test", "Subject: Re: quick q", `Message-ID: <r-${to}>`, `In-Reply-To: <${hello!.message_id}>`, `Date: ${new Date().toUTCString()}`, "", text].join("\r\n"),
        );
        return ingestInbound(env, db, { raw, envelopeTo: "hello@burner.test", envelopeFrom: to });
      };
      await run("UPDATE mailboxes SET forward_to = 'owner@inbox.test' WHERE id = ?", burner);
      const yes = await reply(first, "Yes it is. How can I help you?");
      expect(yes).toMatchObject({ stored: true, kind: "reply", forwardTo: null });
      const stateOf = (email: string) => env.DB.prepare("SELECT cl.state FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE cl.campaign_id = ? AND l.email = ?").bind(campaign, email).first<{ state: string }>();
      expect(await stateOf(first)).toEqual({ state: "active" });
      await reply(second, "stop");
      expect(await stateOf(second)).toEqual({ state: "unsubscribed" });
      // The campaign's first email went out before the answer to the hello came in: still a shadow (2026-12-03).
      const third = emails[2]!;
      const later = Date.now() + 60_000;
      await run(
        "INSERT INTO messages (id, direction, mailbox_id, from_address, to_address, subject, message_id, kind, status, at, created_at) VALUES ('msg_r4_email1', 'out', ?, 'campaign@probe-sender.test', ?, 'here it is', '<email1@probe-sender.test>', 'campaign', 'sent', ?, ?)",
        sender,
        third,
        later,
        later,
      );
      expect(await reply(third, "Yes")).toMatchObject({ stored: true, forwardTo: null });
      expect(await stateOf(third)).toEqual({ state: "active" });
      expect(await env.DB.prepare("SELECT kind FROM messages WHERE direction = 'in' AND from_address = ?").bind(third).first()).toEqual({ kind: "probe_reply" });
      // A shadow: stored under its own kind, so no inbox view, count or conversation shows it, and the
      // hellos do not count toward the inbox's sends.
      const kinds = await env.DB.prepare("SELECT DISTINCT kind FROM messages WHERE direction = 'in' AND from_address IN (?, ?)").bind(first, second).all<{ kind: string }>();
      expect(kinds.results.map((r) => r.kind)).toEqual(["probe_reply"]);
      const inbox = await json<{ messages: { fromAddress: string }[] }>("/inbox?view=replies");
      expect(inbox.messages.some((m) => m.fromAddress === first)).toBe(false);
      const { mailboxSendActivity } = await import("../src/worker/store/campaigns");
      expect((await mailboxSendActivity(db, burner, Date.now())).sent24h).toBe(0);
      await run("UPDATE mailboxes SET forward_to = NULL WHERE id = ?", burner);
      await call("/settings", "PUT", { ...settings, probeEnabled: false, probeFast: false });
    });
  });
}
