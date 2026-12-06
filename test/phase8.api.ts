import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pollInbound, runWarmup } from "../src/worker/deliverability";
import { ingestInbound } from "../src/worker/inbound";
import { createDb } from "../src/worker/store";

/** Phases 7 and 8: new inbox types, auto-pause, placement tests, warm-up. Registered from api.test.ts. */

const BASE = "http://localhost:8795";

export function registerPhase8(getCookie: () => string) {
  const call = (path: string, method = "GET", body?: unknown) =>
    SELF.fetch(`${BASE}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: getCookie() },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
  const json = async <T>(path: string, method = "GET", body?: unknown) => (await call(path, method, body)).json<T>();
  const sql = <T>(query: string, ...binds: unknown[]) => env.DB.prepare(query).bind(...binds).all<T>().then((r) => r.results);
  const run = (query: string, ...binds: unknown[]) => env.DB.prepare(query).bind(...binds).run();
  const db = () => createDb(env.DB);
  const raw = (lines: string[]) => new TextEncoder().encode(lines.join("\r\n"));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Adds an inbox and switches it on directly, skipping the DNS gate that other tests cover. */
  async function inbox(address: string, extra: Record<string, unknown> = {}): Promise<string> {
    const id = (await json<{ id: string }>("/mailboxes", "POST", { address, fromName: address.split("@")[0], connector: "dryrun", ...extra })).id;
    if (!extra.isSeed) await run("UPDATE mailboxes SET status = 'active', status_reason = NULL WHERE id = ?", id);
    return id;
  }
  async function fakeSends(mailboxId: string, from: string, n: { sent: number; bounced?: number; complained?: number }, campaignId: string | null = null) {
    const rows = Array.from({ length: n.sent }, (_, i) => ({
      id: `msg_fake_${from}_${i}_${Math.random().toString(36).slice(2, 8)}`,
      status: i < (n.bounced ?? 0) ? "bounced_hard" : i < (n.bounced ?? 0) + (n.complained ?? 0) ? "complained" : null,
    }));
    await run(
      `INSERT INTO messages (id, direction, mailbox_id, from_address, to_address, subject, kind, status, delivery_status, at, campaign_id, created_at)
       SELECT json_extract(value, '$.id'), 'out', ?1, ?2, 'x' || key || '@fake.test', 'x', 'campaign', 'sent', json_extract(value, '$.status'), ?3, ?4, ?3 FROM json_each(?5)`,
      mailboxId,
      from,
      Date.now() - 60_000,
      campaignId,
      JSON.stringify(rows),
    );
  }

  describe("more inbox types", () => {
    it("adds an SMTP/IMAP inbox with its server details encrypted", async () => {
      expect((await call("/mailboxes", "POST", { address: "me@zoho-co.test", connector: "smtp_imap" })).status).toBe(400);
      const bad = await call("/mailboxes", "POST", { address: "me@zoho-co.test", connector: "smtp_imap", smtpImap: { smtpHost: "smtp.zoho.test", smtpPort: 25, smtpSecure: "tls", imapHost: "imap.zoho.test", imapPort: 993, username: "me@zoho-co.test", password: "not-a-real-password" } });
      expect(bad.status).toBe(400); // port 25 cannot be used from Workers
      const res = await call("/mailboxes", "POST", { address: "me@zoho-co.test", connector: "smtp_imap", smtpImap: { smtpHost: "smtp.zoho.test", smtpPort: 465, smtpSecure: "tls", imapHost: "imap.zoho.test", imapPort: 993, username: "me@zoho-co.test", password: "not-a-real-password" } });
      expect(res.status).toBe(201);
      const row = (await sql<{ credentials: string }>("SELECT credentials FROM mailboxes WHERE address = 'me@zoho-co.test'"))[0]!;
      expect(row.credentials.startsWith("v1.")).toBe(true);
      expect(row.credentials).not.toContain("not-a-real-password");
      expect(await (await call("/mailboxes")).text()).not.toContain("not-a-real-password");
    });

    it("explains when Google or Microsoft sign-in is not configured", async () => {
      for (const provider of ["google", "microsoft"]) {
        const res = await call(`/oauth/${provider}/start`);
        expect(res.status).toBe(503);
        expect((await res.json<{ error: string }>()).error).toMatch(/CLIENT_ID/);
      }
    });

    it("does nothing when no inbox needs its mail fetched", async () => {
      await run("UPDATE mailboxes SET status = 'retired' WHERE address = 'me@zoho-co.test'");
      expect(await pollInbound(env, db(), Date.now())).toEqual({ polled: 0, messages: 0 });
    });
  });

  describe("auto-pause", () => {
    it("pauses a campaign, an inbox and a whole domain when their numbers cross the line", async () => {
      const campaignId = (await json<{ id: string }>("/campaigns", "POST", { name: "Bouncy" })).id;
      await run("UPDATE campaigns SET status = 'active' WHERE id = ?", campaignId);
      const steady = await inbox("steady@ok-domain.test");
      await fakeSends(steady, "steady@ok-domain.test", { sent: 60, bounced: 2 }, campaignId); // 3.3% of the campaign, 3.3% of the inbox

      const shaky = await inbox("shaky@bouncy-domain.test");
      await fakeSends(shaky, "shaky@bouncy-domain.test", { sent: 25, bounced: 2 }); // 8% in 24 h

      const spammy = await inbox("spammy@complain.test");
      const sibling = await inbox("sibling@complain.test");
      await fakeSends(spammy, "spammy@complain.test", { sent: 100, complained: 2 }); // 2% complaints on the domain

      const result = await json<{ paused: string[] }>("/deliverability/check", "POST");
      expect(result.paused).toEqual(expect.arrayContaining([`campaign:${campaignId}`, "inbox:shaky@bouncy-domain.test", "domain:complain.test"]));
      expect(result.paused).not.toContain("inbox:steady@ok-domain.test");

      const campaign = (await sql<{ status: string; status_reason: string }>("SELECT status, status_reason FROM campaigns WHERE id = ?", campaignId))[0]!;
      expect(campaign.status).toBe("paused");
      expect(campaign.status_reason).toContain("Bounce rate reached 3.3%");
      const states = Object.fromEntries((await sql<{ address: string; status: string }>("SELECT address, status FROM mailboxes WHERE id IN (?, ?, ?, ?)", steady, shaky, spammy, sibling)).map((r) => [r.address, r.status]));
      expect(states).toEqual({ "steady@ok-domain.test": "active", "shaky@bouncy-domain.test": "paused", "spammy@complain.test": "paused", "sibling@complain.test": "paused" });
      expect((await json<{ paused: string[] }>("/deliverability/check", "POST")).paused).toEqual([]); // already paused: nothing to do twice
    });
  });

  describe("placement tests", () => {
    let sender = "";
    const seeds: string[] = [];

    it("needs a seed inbox", async () => {
      sender = await inbox("placement@sender-co.test");
      const res = await call("/deliverability/placement", "POST", { senderIds: [sender], subject: "A quick idea", bodyText: "Hi there, a quick idea for you." });
      expect(res.status).toBe(409);
      expect((await res.json<{ error: string }>()).error).toContain("seed");
    });

    it("sends the test email from the sender to every seed", async () => {
      seeds.push(await inbox("seed1@gmail-seed.test", { isSeed: true }), await inbox("seed2@outlook-seed.test", { isSeed: true }));
      const res = await json<{ testId: string; sent: number; failed: number }>("/deliverability/placement", "POST", { senderIds: [sender], subject: "A quick idea", bodyText: "Hi there, a quick idea for you." });
      expect(res).toMatchObject({ sent: 2, failed: 0 });
      const tests = await json<{ results: { sender: string; seed: string; state: string; folder: string | null }[] }[]>("/deliverability/placement");
      expect(tests[0]!.results.map((r) => [r.sender, r.seed, r.state, r.folder])).toEqual([
        ["placement@sender-co.test", "seed1@gmail-seed.test", "sent", null],
        ["placement@sender-co.test", "seed2@outlook-seed.test", "sent", null],
      ]);
    });

    it("records where each copy landed and what the receiving server checked", async () => {
      const results = await sql<{ message_id: string; seed_mailbox_id: string }>("SELECT message_id, seed_mailbox_id FROM placement_results WHERE sender_mailbox_id = ? ORDER BY seed_mailbox_id", sender);
      const bySeed = Object.fromEntries(results.map((r) => [r.seed_mailbox_id, r.message_id]));
      const arrive = (seedId: string, address: string, folder: string) =>
        ingestInbound(env, db(), {
          raw: raw(["From: placement@sender-co.test", `To: ${address}`, "Subject: A quick idea", `Message-ID: ${bySeed[seedId]}`, "Authentication-Results: mx.test; spf=pass; dkim=pass; dmarc=fail", "", "Hi there, a quick idea for you."]),
          envelopeTo: address,
          envelopeFrom: "placement@sender-co.test",
          folder,
          providerId: "p1",
        });
      const first = await arrive(seeds[0]!, "seed1@gmail-seed.test", "spam");
      expect(first).toMatchObject({ stored: false, kind: "internal" }); // never shown as a reply
      expect((await sql<{ status: string }>("SELECT status FROM mailboxes WHERE id = ?", sender))[0]!.status).toBe("active"); // one answer is not enough to act on
      await arrive(seeds[1]!, "seed2@outlook-seed.test", "spam");

      const rows = await sql<Record<string, string>>("SELECT state, folder, spf, dkim, dmarc FROM placement_results WHERE sender_mailbox_id = ?", sender);
      expect(rows).toEqual([
        { state: "arrived", folder: "spam", spf: "pass", dkim: "pass", dmarc: "fail" },
        { state: "arrived", folder: "spam", spf: "pass", dkim: "pass", dmarc: "fail" },
      ]);
      const after = (await sql<{ status: string; status_reason: string }>("SELECT status, status_reason FROM mailboxes WHERE id = ?", sender))[0]!;
      expect(after.status).toBe("paused");
      expect(after.status_reason).toContain("2 of 2 placement-test emails landed in spam");
    });

    it("shows health per inbox on the overview", async () => {
      const overview = await json<{ inboxes: { address: string; inboxPlacement: number | null; health: { grade: string; reasons: string[] }; capToday: number; isSeed: boolean }[]; autoPauses: { action: string }[] }>("/deliverability");
      const tested = overview.inboxes.find((i) => i.address === "placement@sender-co.test")!;
      expect(tested.inboxPlacement).toBe(0);
      expect(tested.health.grade).not.toBe("good");
      expect(tested.health.reasons.join(" ")).toContain("0% of test emails reached an inbox");
      expect(overview.inboxes.find((i) => i.address === "seed1@gmail-seed.test")!.isSeed).toBe(true);
      expect(overview.autoPauses.map((p) => p.action)).toEqual(expect.arrayContaining(["auto_pause.campaign", "auto_pause.inbox", "auto_pause.domain"]));
    });
  });

  describe("warm-up", () => {
    it("exchanges ordinary emails between warm-up inboxes and answers some of them", async () => {
      const a = await inbox("w1@warm-a.test");
      const b = await inbox("w2@warm-b.test");
      for (const id of [a, b]) expect((await call(`/mailboxes/${id}`, "PATCH", { warmupEnabled: true, warmupDailyTarget: 10 })).status).toBe(200);
      // Only these two take part in this test.
      await run("UPDATE mailboxes SET is_seed = 0 WHERE is_seed = 1");
      await call("/settings", "PUT", { ...(await json<Record<string, unknown>>("/settings")), warmupReplyPct: 100, timezone: "Etc/UTC" });

      // A Tuesday, 09:00 UTC, well after the inboxes were enabled so the daily target has ramped.
      let now = Date.UTC(2027, 0, 5, 9, 0);
      expect(await runWarmup(env, db(), Date.UTC(2027, 0, 9, 10, 0))).toEqual({ started: 0, replied: 0 }); // a Saturday
      let started = 0;
      for (let i = 0; i < 50 && started === 0; i++) {
        started += (await runWarmup(env, db(), now)).started;
        now += 10 * 60_000;
      }
      expect(started).toBeGreaterThan(0);

      const first = (await sql<{ id: string; message_id: string; from_mailbox_id: string; to_mailbox_id: string; subject: string }>("SELECT id, message_id, from_mailbox_id, to_mailbox_id, subject FROM warmup_messages ORDER BY sent_at LIMIT 1"))[0]!;
      const addresses = Object.fromEntries((await sql<{ id: string; address: string }>("SELECT id, address FROM mailboxes WHERE id IN (?, ?)", a, b)).map((r) => [r.id, r.address]));
      const arrived = await ingestInbound(env, db(), {
        raw: raw([`From: ${addresses[first.from_mailbox_id]}`, `To: ${addresses[first.to_mailbox_id]}`, `Subject: ${first.subject}`, `Message-ID: ${first.message_id}`, "", "hello"]),
        envelopeTo: addresses[first.to_mailbox_id]!,
        envelopeFrom: addresses[first.from_mailbox_id]!,
        folder: "spam",
        providerId: "w1",
        receivedAt: now,
      });
      expect(arrived.kind).toBe("internal");
      const afterArrival = (await sql<{ state: string; folder: string }>("SELECT state, folder FROM warmup_messages WHERE id = ?", first.id))[0]!;
      expect(afterArrival).toEqual({ state: "reply_due", folder: "spam" });

      const later = await runWarmup(env, db(), now + 3 * 3600_000);
      expect(later.replied).toBe(1);
      const reply = (await sql<{ in_reply_to: string; from_mailbox_id: string }>("SELECT in_reply_to, from_mailbox_id FROM warmup_messages WHERE in_reply_to IS NOT NULL"))[0]!;
      expect(reply).toEqual({ in_reply_to: first.message_id, from_mailbox_id: first.to_mailbox_id });

      // Warm-up mail counts toward the inbox's daily volume but never shows up as outreach or a reply.
      expect((await sql("SELECT id FROM messages WHERE kind = 'warmup'")).length).toBeGreaterThanOrEqual(2);
      expect((await sql("SELECT id FROM messages WHERE direction = 'in' AND from_address LIKE '%@warm-%'")).length).toBe(0);
    });
  });
}
