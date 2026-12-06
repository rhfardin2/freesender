import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBackup } from "../src/worker/backup";
import { hmacSign, hmacVerify, sha256HexBytes } from "../src/core/crypto";
import { pickWinner } from "../src/core/sequencing/ab";
import { runAbWinners } from "../src/worker/sequencer";
import { createDb } from "../src/worker/store";
import { deliverWebhooks, isSafeWebhookUrl } from "../src/worker/webhooks";

/** Phase 9: API keys, webhooks, follow-up paths, A/B winners, AI switch, backup, satellite relay. Registered from api.test.ts. */

const BASE = "http://localhost:8795";

export function registerPhase9(getCookie: () => string) {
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

  describe("API keys", () => {
    let key = "";
    let keyId = "";
    const withKey = (path: string, method = "GET", body?: unknown) =>
      SELF.fetch(`${BASE}/api${path}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });

    it("shows a new key once and stores only its hash", async () => {
      const created = await json<{ id: string; key: string; prefix: string }>("/keys", "POST", { name: "Research agent" });
      key = created.key;
      keyId = created.id;
      expect(key).toMatch(/^seq_[a-z0-9]{40}$/);
      const listText = await (await call("/keys")).text();
      expect(listText).not.toContain(key);
      expect(listText).toContain(created.prefix);
      const row = (await sql<{ hash: string }>("SELECT hash FROM api_keys WHERE id = ?", keyId))[0]!;
      expect(row.hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it("lets a script prepare work and read results", async () => {
      const imported = await withKey("/leads/import", "POST", { listName: "From the agent", leads: [{ email: "agent-lead@fresh-co.test", firstName: "Lee", custom: { email_1: "Hey Lee" } }] });
      expect(imported.status).toBe(200);
      expect((await withKey("/campaigns")).status).toBe(200);
      expect((await withKey("/reports?days=30")).status).toBe(200);
      const campaign = await (await withKey("/campaigns", "POST", { name: "Agent draft" })).json<{ id: string }>();
      expect((await withKey(`/campaigns/${campaign.id}/sequence`, "PUT", { steps: [{ delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "Hello", body: "{{email_1}}", weight: 1, active: true }] }] })).status).toBe(200);
      const audit = await sql<{ actor: string }>("SELECT actor FROM audit_log WHERE action = 'campaign.create' ORDER BY at DESC LIMIT 1");
      expect(audit[0]!.actor).toBe(`user:api:${keyId}`);
    });

    it("can never approve, start, send, or touch inboxes, settings and keys", async () => {
      const campaigns = await json<{ id: string }[]>("/campaigns");
      const id = campaigns[0]!.id;
      const forbidden: [string, string, unknown?][] = [
        [`/campaigns/${id}/approve`, "POST", { all: true }],
        [`/campaigns/${id}/start`, "POST"],
        ["/mailboxes", "GET"],
        ["/mailboxes", "POST", { address: "x@y.test", connector: "dryrun" }],
        ["/settings", "GET"],
        ["/settings", "PUT", {}],
        ["/keys", "POST", { name: "another" }],
        ["/webhooks", "GET"],
        ["/deliverability/placement", "POST", {}],
        ["/backup", "POST"],
        ["/me", "GET"],
      ];
      for (const [path, method, body] of forbidden) {
        expect((await withKey(path, method, body)).status, `${method} ${path}`).toBe(403);
      }
    });

    it("stops working the moment it is revoked", async () => {
      expect((await call(`/keys/${keyId}`, "DELETE")).status).toBe(200);
      expect((await withKey("/campaigns")).status).toBe(401);
      expect((await SELF.fetch(`${BASE}/api/campaigns`, { headers: { Authorization: "Bearer seq_notarealkeynotarealkeynotarealkey0000" } })).status).toBe(401);
    });
  });

  describe("webhooks", () => {
    it("accepts only public https addresses", () => {
      expect(isSafeWebhookUrl("https://hooks.example.test/x")).toBe(true);
      for (const url of ["http://hooks.example.test/x", "https://localhost/x", "https://10.0.0.5/x", "https://[::1]/x", "https://intranet/x", "https://user:pw@hooks.example.test/x", "nonsense"]) {
        expect(isSafeWebhookUrl(url), url).toBe(false);
      }
    });

    it("queues an event, signs the delivery, and retries a failure with a growing wait", async () => {
      expect((await call("/webhooks", "POST", { url: "http://insecure.test/x", events: ["reply"] })).status).toBe(400);
      const created = await json<{ id: string; secret: string }>("/webhooks", "POST", { url: "https://hooks.example.test/seq", events: ["opt_out", "reply"] });
      expect(created.secret).toMatch(/^whsec_/);
      expect(await (await call("/webhooks")).text()).not.toContain(created.secret);

      // An opt-out through the SMTP2GO webhook raises the event.
      await SELF.fetch(`${BASE}/api/hooks/smtp2go`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer test-webhook-secret" }, body: JSON.stringify({ event: "unsubscribe", rcpt: "leaver@webhook-co.test" }) });
      const pending = await sql<{ id: string; event: string; payload: string }>("SELECT id, event, payload FROM webhook_deliveries WHERE webhook_id = ?", created.id);
      expect(pending).toHaveLength(1);
      expect(JSON.parse(pending[0]!.payload)).toMatchObject({ event: "opt_out", data: { address: "leaver@webhook-co.test", via: "smtp2go" } });

      const seen: { headers: Headers; body: string }[] = [];
      const now = Date.now() + 1000;
      const failing = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        seen.push({ headers: new Headers(init?.headers), body: String(init?.body) });
        return new Response("down", { status: 500 });
      }) as typeof fetch;
      expect(await deliverWebhooks(env, db(), now, failing)).toEqual({ delivered: 0, failed: 1 });
      expect(await deliverWebhooks(env, db(), now + 30_000, failing)).toEqual({ delivered: 0, failed: 0 }); // not due again yet
      const ok = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        seen.push({ headers: new Headers(init?.headers), body: String(init?.body) });
        return new Response("ok");
      }) as typeof fetch;
      expect(await deliverWebhooks(env, db(), now + 61_000, ok)).toEqual({ delivered: 1, failed: 0 });

      const last = seen.at(-1)!;
      expect(last.headers.get("x-seq-event")).toBe("opt_out");
      const signature = last.headers.get("x-seq-signature")!.replace("sha256=", "");
      expect(await hmacVerify(created.secret, last.body, signature)).toBe(true);
      const deliveries = await json<{ state: string; attempts: number }[]>(`/webhooks/${created.id}/deliveries`);
      expect(deliveries).toMatchObject([{ state: "delivered", attempts: 2 }]);
    });
  });

  describe("follow-up paths", () => {
    it("moves a lead into another campaign when their reply is marked interested", async () => {
      const [source, target] = [(await json<{ id: string }>("/campaigns", "POST", { name: "Cold" })).id, (await json<{ id: string }>("/campaigns", "POST", { name: "Warm follow-up" })).id];
      expect((await call(`/campaigns/${source}/triggers`, "PUT", { triggers: [{ event: "reply:interested", targetCampaignId: source }] })).status).toBe(400);
      expect((await call(`/campaigns/${source}/triggers`, "PUT", { triggers: [{ event: "reply:interested", targetCampaignId: target }] })).status).toBe(200);
      expect(await json(`/campaigns/${source}/triggers`)).toMatchObject([{ event: "reply:interested", targetName: "Warm follow-up" }]);

      // A reply that belongs to the source campaign and has no category yet.
      const lead = (await sql<{ id: string }>("SELECT id FROM leads WHERE email = 'agent-lead@fresh-co.test'"))[0]!;
      await run(
        "INSERT INTO messages (id, direction, from_address, to_address, subject, kind, status, at, campaign_id, lead_id, created_at) VALUES ('msg_trigger_1', 'in', 'agent-lead@fresh-co.test', 'seq@example.com', 'Re: Hello', 'reply', 'received', ?1, ?2, ?3, ?1)",
        Date.now(),
        source,
        lead.id,
      );
      expect((await call("/inbox/msg_trigger_1", "PATCH", { category: "interested" })).status).toBe(200);
      const enrolled = await sql<{ state: string }>("SELECT state FROM campaign_leads WHERE campaign_id = ? AND lead_id = ?", target, lead.id);
      expect(enrolled).toEqual([{ state: "active" }]);
      // Marking it again does not enrol twice.
      await call("/inbox/msg_trigger_1", "PATCH", { category: "meeting_booked" });
      await call("/inbox/msg_trigger_1", "PATCH", { category: "interested" });
      expect((await sql("SELECT id FROM campaign_leads WHERE campaign_id = ? AND lead_id = ?", target, lead.id)).length).toBe(1);
    });
  });

  describe("A/B testing", () => {
    it("declares a winner only with enough sends and a clear lead", () => {
      expect(pickWinner([{ id: "a", sent: 80, replied: 20 }, { id: "b", sent: 200, replied: 2 }])).toBeNull(); // too few sends on A
      expect(pickWinner([{ id: "a", sent: 150, replied: 12 }, { id: "b", sent: 150, replied: 9 }])).toBeNull(); // too close
      expect(pickWinner([{ id: "a", sent: 150, replied: 4 }, { id: "b", sent: 150, replied: 0 }])).toBeNull(); // too few replies
      expect(pickWinner([{ id: "a", sent: 40, replied: 4 }, { id: "b", sent: 40, replied: 0 }])).toBeNull(); // noise, however it looks
      expect(pickWinner([{ id: "a", sent: 150, replied: 18 }, { id: "b", sent: 150, replied: 5 }])).toBe("a");
      expect(pickWinner([{ id: "a", sent: 120, replied: 0 }, { id: "b", sent: 120, replied: 8 }])).toBe("b");
      expect(pickWinner([{ id: "a", sent: 500, replied: 50 }])).toBeNull();
    });

    it("switches off the losing version of a running campaign", async () => {
      const id = (await json<{ id: string }>("/campaigns", "POST", { name: "AB" })).id;
      await call(`/campaigns/${id}/sequence`, "PUT", {
        steps: [{ delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "One", body: "Version one.", weight: 1, active: true }, { label: "B", subject: "Two", body: "Version two.", weight: 1, active: true }] }],
      });
      await run("UPDATE campaigns SET status = 'active' WHERE id = ?", id);
      const variants = await sql<{ id: string; label: string; step_id: string }>("SELECT id, label, step_id FROM step_variants WHERE campaign_id = ? ORDER BY label", id);
      const [a, b] = variants;
      const rows: { id: string; variant: string }[] = [];
      for (let i = 0; i < 120; i++) rows.push({ id: `msg_ab_a_${i}`, variant: a!.id }, { id: `msg_ab_b_${i}`, variant: b!.id });
      await run(
        `INSERT INTO messages (id, direction, from_address, to_address, subject, kind, status, at, campaign_id, step_id, variant_id, created_at)
         SELECT json_extract(value, '$.id'), 'out', 'ab@example.com', 'r' || key || '@ab.test', 'x', 'campaign', 'sent', ?1, ?2, ?3, json_extract(value, '$.variant'), ?1 FROM json_each(?4)`,
        Date.now(),
        id,
        a!.step_id,
        JSON.stringify(rows),
      );
      // Twelve good replies to version B and two to version A, plus five "stop" replies to A that must not count for it.
      const replies = [
        ...Array.from({ length: 12 }, (_, i) => ({ matched: `msg_ab_b_${i}`, category: null })),
        { matched: "msg_ab_a_0", category: "interested" },
        { matched: "msg_ab_a_1", category: null },
        ...Array.from({ length: 5 }, (_, i) => ({ matched: `msg_ab_a_${10 + i}`, category: "do_not_contact" })),
      ].map((r, i) => ({ id: `msg_ab_reply_${i}`, ...r }));
      await run(
        `INSERT INTO messages (id, direction, from_address, to_address, subject, kind, status, at, matched_message_id, category, created_at)
         SELECT json_extract(value, '$.id'), 'in', 'r@ab.test', 'ab@example.com', 'Re: x', 'reply', 'received', ?1, json_extract(value, '$.matched'), json_extract(value, '$.category'), ?1 FROM json_each(?2)`,
        Date.now(),
        JSON.stringify(replies),
      );
      expect(await runAbWinners(db())).toBeGreaterThanOrEqual(1);
      const after = Object.fromEntries((await sql<{ label: string; active: number }>("SELECT label, active FROM step_variants WHERE campaign_id = ?", id)).map((v) => [v.label, v.active]));
      expect(after).toEqual({ A: 0, B: 1 });
      expect(await runAbWinners(db())).toBe(0);
    });
  });

  describe("AI helpers", () => {
    it("are off without a key and say so plainly", async () => {
      expect(await json("/ai/status")).toEqual({ enabled: false });
      const res = await call("/ai/draft-reply", "POST", { messageId: "msg_trigger_1" });
      expect(res.status).toBe(409);
      expect((await res.json<{ error: string }>()).error).toContain("ANTHROPIC_API_KEY");
    });
  });

  describe("backup", () => {
    it("copies every table to storage, with credentials still encrypted", async () => {
      const summary = await runBackup(env, Date.UTC(2027, 0, 2));
      expect(summary.date).toBe("2027-01-02");
      expect(summary.rows).toBeGreaterThan(100);
      const marker = await env.RAW.get("backups/2027-01-02/_complete.json");
      expect(await marker!.json()).toMatchObject({ files: summary.files, rows: summary.rows });
      const mailboxes = await (await env.RAW.get("backups/2027-01-02/mailboxes-0001.ndjson"))!.text();
      expect(mailboxes).toContain('"credentials":"v1.');
      expect(mailboxes).not.toContain("api-TESTONLY");
      expect(await env.RAW.get("backups/2027-01-02/session-0001.ndjson")).toBeNull();
      const listed = await json<{ date: string }[]>("/backup");
      expect(listed[0]!.date).toBe("2027-01-02");
    });
  });

  describe("satellite relay", () => {
    const raw = new TextEncoder().encode(["From: stranger@far.test", "To: hello@other-account.test", "Subject: hello", "Message-ID: <sat-1@far.test>", "", "hi"].join("\r\n"));
    const post = async (secret: string, ts: number, body: Uint8Array = raw) => {
      const signature = await hmacSign(secret, `${ts}.hello@other-account.test.stranger@far.test.${await sha256HexBytes(raw)}`);
      return SELF.fetch(`${BASE}/api/hooks/inbound`, { method: "POST", headers: { "Content-Type": "message/rfc822", "X-Seq-To": "hello@other-account.test", "X-Seq-From": "stranger@far.test", "X-Seq-Ts": String(ts), "X-Seq-Signature": signature }, body });
    };

    it("is closed until a shared secret is configured", async () => {
      expect((await post("anything", Date.now())).status).toBe(503);
    });
  });
}
