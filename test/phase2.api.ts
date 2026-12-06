import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker/index";

/**
 * Phase 2 API: inboxes, DNS gate, test send, inbound email, SMTP2GO webhook,
 * history import, suppressions. Registered from api.test.ts after sign-in.
 */

const BASE = "http://localhost:8795";
// Looks like a key, is not one. Used to prove the key never leaves the server.
const FAKE_KEY = "api-TESTONLY0000000000000000000000";
const HOOK_SECRET = "test-webhook-secret";

type Zone = Record<string, string[]>;
const GOOD_ZONE: Zone = {
  "MX example.com": ["10 route1.mx.cloudflare.net"],
  "TXT example.com": ["v=spf1 include:spf.smtp2go.com ~all"],
  "TXT s1112036._domainkey.example.com": ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC"],
  "TXT _dmarc.example.com": ["v=DMARC1; p=none; rua=mailto:dmarc@example.com"],
  "CNAME em1112036.example.com": ["return.smtp2go.net"],
};
const CODE: Record<string, number> = { TXT: 16, MX: 15, CNAME: 5 };

/** Replaces outbound fetch: DNS answers from `zone`, SMTP2GO answers from `smtp2go`. */
function mockNetwork(zone: Zone, smtp2go?: (body: Record<string, unknown>) => { status: number; body: unknown }) {
  const sent: Record<string, unknown>[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    if (url.hostname === "cloudflare-dns.com") {
      const type = url.searchParams.get("type")!;
      const records = zone[`${type} ${url.searchParams.get("name")}`] ?? [];
      const Answer = records.map((data) => ({ type: CODE[type], data: type === "TXT" ? `"${data}"` : data }));
      return Response.json({ Status: 0, Answer });
    }
    if (url.hostname === "api.smtp2go.com" && smtp2go) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push(body);
      const answer = smtp2go(body);
      return Response.json(answer.body, { status: answer.status });
    }
    throw new Error(`Unexpected outbound request in a test: ${url.hostname}`);
  });
  return sent;
}

function emailMessage(raw: string, to: string, from: string) {
  const bytes = new TextEncoder().encode(raw);
  const forward = vi.fn(async () => {});
  const message = {
    from,
    to,
    raw: new Response(bytes).body!,
    rawSize: bytes.length,
    headers: new Headers(),
    forward,
    setReject: vi.fn(),
    reply: vi.fn(async () => {}),
  } as unknown as ForwardableEmailMessage;
  return { message, forward };
}

export function registerPhase2(getCookie: () => string) {
  const call = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
    SELF.fetch(`${BASE}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: getCookie(), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  let inboxId = "";

  describe("inboxes", () => {
    it("are behind the login", async () => {
      expect((await SELF.fetch(`${BASE}/api/mailboxes`)).status).toBe(401);
      expect((await SELF.fetch(`${BASE}/api/import/legacy`, { method: "POST", body: "{}" })).status).toBe(401);
    });

    it("needs a key and a forwarding address for SMTP2GO", async () => {
      const res = await call("/mailboxes", "POST", { address: "hello@example.com", connector: "smtp2go" });
      expect(res.status).toBe(400);
      const body = await res.json<{ fields: { path: string }[] }>();
      expect(body.fields.map((f) => f.path).sort()).toEqual(["apiKey", "forwardTo"]);
    });

    it("adds an inbox, switched off, and never returns the key", async () => {
      const res = await call("/mailboxes", "POST", {
        address: "Hello@Example.com",
        fromName: "Fardin",
        connector: "smtp2go",
        apiKey: FAKE_KEY,
        forwardTo: "owner-inbox@example.net",
        dkimSelector: "s1112036",
      });
      expect(res.status).toBe(201);
      inboxId = (await res.json<{ id: string }>()).id;

      const listText = await call("/mailboxes").then((r) => r.text());
      expect(listText).not.toContain(FAKE_KEY);
      expect(listText).not.toContain("credentials");
      const list = JSON.parse(listText) as { mailboxes: Record<string, unknown>[] };
      const inbox = list.mailboxes[0]!;
      expect(inbox.address).toBe("hello@example.com");
      expect(inbox.status).toBe("paused");
      expect(inbox.hasCredentials).toBe(true);
      expect(inbox.dailyCap).toBe(25); // the default saved earlier in settings

      const row = await env.DB.prepare("SELECT credentials FROM mailboxes WHERE id = ?").bind(inboxId).first<{ credentials: string }>();
      expect(row!.credentials.startsWith("v1.")).toBe(true);
      expect(row!.credentials).not.toContain(FAKE_KEY);
    });

    it("refuses the same address twice and a made-up inbox type", async () => {
      const again = await call("/mailboxes", "POST", { address: "hello@example.com", connector: "smtp2go", apiKey: FAKE_KEY, forwardTo: "a@b.test" });
      expect(again.status).toBe(409);
      expect((await call("/mailboxes", "POST", { address: "x@example.com", connector: "gmail" })).status).toBe(400);
    });

    it("cannot be switched on before a DNS check, or with failing DNS", async () => {
      expect((await call(`/mailboxes/${inboxId}`, "PATCH", { status: "active" })).status).toBe(409);

      mockNetwork({});
      const report = await call(`/mailboxes/${inboxId}/check-dns`, "POST").then((r) => r.json<{ overall: string }>());
      expect(report.overall).toBe("fail");
      const blocked = await call(`/mailboxes/${inboxId}`, "PATCH", { status: "active" });
      expect(blocked.status).toBe(409);
      expect((await blocked.json<{ error: string }>()).error).toContain("DNS");
    });

    it("switches on once DNS passes", async () => {
      mockNetwork(GOOD_ZONE);
      const report = await call(`/mailboxes/${inboxId}/check-dns`, "POST").then((r) => r.json<{ overall: string }>());
      expect(report.overall).toBe("pass");
      expect((await call(`/mailboxes/${inboxId}`, "PATCH", { status: "active" })).status).toBe(200);
      const list = await call("/mailboxes").then((r) => r.json<{ mailboxes: { address: string; status: string; domain: { dnsReport: { overall: string } } }[] }>());
      const inbox = list.mailboxes.find((m) => m.address === "hello@example.com")!;
      expect(inbox.status).toBe("active");
      expect(inbox.domain.dnsReport.overall).toBe("pass");
    });

    it("stays off while DKIM is unconfirmed, even when everything else passes", async () => {
      const res = await call("/mailboxes", "POST", { address: "hi@nodkim.test", connector: "smtp2go", apiKey: FAKE_KEY, forwardTo: "owner-inbox@example.net" });
      const id = (await res.json<{ id: string }>()).id;
      mockNetwork({
        "MX nodkim.test": ["10 mx.nodkim.test"],
        "TXT nodkim.test": ["v=spf1 include:spf.smtp2go.com ~all"],
        "TXT _dmarc.nodkim.test": ["v=DMARC1; p=none; rua=mailto:d@nodkim.test"],
      });
      const report = await call(`/mailboxes/${id}/check-dns`, "POST").then((r) => r.json<{ overall: string }>());
      expect(report.overall).toBe("warn");
      const blocked = await call(`/mailboxes/${id}`, "PATCH", { status: "active" });
      expect(blocked.status).toBe(409);
      expect((await blocked.json<{ error: string }>()).error).toContain("DKIM");
    });

    it("rejects a gap range that runs backwards", async () => {
      const res = await call(`/mailboxes/${inboxId}`, "PATCH", { minGapSeconds: 300, maxGapSeconds: 100 });
      expect(res.status).toBe(400);
    });

    it("sends a test email through SMTP2GO and records it", async () => {
      const sent = mockNetwork({}, () => ({ status: 200, body: { data: { succeeded: 1, failed: 0, failures: [], email_id: "1xTest-001" } } }));
      const res = await call(`/mailboxes/${inboxId}/test-send`, "POST", { to: "me@example.net" });
      expect(await res.json()).toMatchObject({ ok: true, providerId: "1xTest-001", dryRun: false });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.sender).toBe("Fardin <hello@example.com>");
      expect(sent[0]!.to).toEqual(["me@example.net"]);
      const headers = sent[0]!.custom_headers as { header: string; value: string }[];
      expect(headers.find((h) => h.header === "Message-ID")!.value).toMatch(/^<[0-9a-f-]{36}@example\.com>$/);

      const messages = await call("/messages?direction=out").then((r) => r.json<{ kind: string; status: string; toAddress: string }[]>());
      expect(messages[0]).toMatchObject({ kind: "test", status: "sent", toAddress: "me@example.net" });
    });

    it("marks an unanswered send as unknown, not failed", async () => {
      mockNetwork({}, () => ({ status: 502, body: {} }));
      const result = await call(`/mailboxes/${inboxId}/test-send`, "POST", { to: "me@example.net" }).then((r) => r.json<{ ok: boolean; kind: string }>());
      expect(result).toMatchObject({ ok: false, kind: "unknown" });
      const messages = await call("/messages?direction=out&limit=1").then((r) => r.json<{ status: string }[]>());
      expect(messages[0]!.status).toBe("unknown");
    });

    it("a retired inbox cannot send or be switched straight back on", async () => {
      const res = await call("/mailboxes", "POST", { address: "old@example.com", connector: "dryrun" });
      const id = (await res.json<{ id: string }>()).id;
      expect((await call(`/mailboxes/${id}`, "PATCH", { status: "retired", statusReason: "Lands in Gmail spam" })).status).toBe(200);
      expect((await call(`/mailboxes/${id}/test-send`, "POST", { to: "me@example.net" })).status).toBe(409);
      expect((await call(`/mailboxes/${id}`, "PATCH", { status: "active" })).status).toBe(409);
    });
  });

  describe("history import", () => {
    const batch = {
      messages: [
        {
          id: "leg_000000000000000000000001",
          fromAddress: "hello@example.com",
          toAddress: "Jo@Business.test",
          subject: "The Mousa Boat — website concept",
          messageId: "<legacy-1@example.com>",
          inReplyTo: null,
          providerId: "1xOld-001",
          at: Date.parse("2026-11-18T01:14:27+06:00"),
          legacyLeadId: "Y1201",
          source: "handoff/yacht-send-log.json",
        },
        {
          id: "leg_000000000000000000000002",
          fromAddress: "hello@example.com",
          toAddress: "sam@other.test",
          subject: "I made a website for Sam's",
          messageId: null,
          inReplyTo: null,
          providerId: null,
          at: Date.parse("2026-10-26T17:04:07Z"),
          legacyLeadId: null,
          source: "handoff/send-log-2026-10-26.json",
        },
      ],
      suppressions: [
        { kind: "email", value: "Stop@Optout.test", reason: "opt_out", note: "Replied stop, Nov 12", source: "outreach-suppressions.json" },
        { kind: "email", value: "gone@bounced.test", reason: "bounce" },
      ],
    };

    it("adds old sends and suppressions, and adds nothing the second time", async () => {
      expect(await call("/import/legacy", "POST", batch).then((r) => r.json())).toEqual({ messagesAdded: 2, suppressionsAdded: 2 });
      expect(await call("/import/legacy", "POST", batch).then((r) => r.json())).toEqual({ messagesAdded: 0, suppressionsAdded: 0 });
      const counts = await call("/messages/counts").then((r) => r.json<{ suppressions: number; addressesEmailed: number }>());
      expect(counts.suppressions).toBe(2);
      expect(counts.addressesEmailed).toBe(3); // two imported + the test send
    });

    it("refuses a malformed batch", async () => {
      const res = await call("/import/legacy", "POST", { messages: [{ ...batch.messages[0], toAddress: "not-an-address" }] });
      expect(res.status).toBe(400);
    });

    it("blocks a test send to a suppressed address", async () => {
      const res = await call(`/mailboxes/${inboxId}/test-send`, "POST", { to: "stop@optout.test" });
      expect(res.status).toBe(409);
    });
  });

  describe("inbound email", () => {
    const reply = [
      "From: Jo Owner <jo@business.test>",
      "To: hello@example.com",
      "Subject: Re: The Mousa Boat — website concept",
      "Message-ID: <reply-1@mail.business.test>",
      "In-Reply-To: <legacy-1@example.com>",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "yes",
      "",
    ].join("\r\n");

    it("stores a reply, links it to the email it answers, then forwards it", async () => {
      const { message, forward } = emailMessage(reply, "hello@example.com", "jo@business.test");
      await worker.email(message, env);
      expect(forward).toHaveBeenCalledExactlyOnceWith("owner-inbox@example.net");

      const row = await env.DB.prepare("SELECT kind, status, mailbox_id, matched_message_id, legacy_lead_id, raw_key, body_text FROM messages WHERE direction = 'in'").first<Record<string, string>>();
      expect(row).toMatchObject({ kind: "reply", status: "received", mailbox_id: inboxId, matched_message_id: "leg_000000000000000000000001", legacy_lead_id: "Y1201", body_text: "yes" });
      const stored = await env.RAW.get(row!.raw_key!);
      expect(await stored!.text()).toBe(reply);
    });

    it("does not store the same email twice, but still forwards it", async () => {
      const { message, forward } = emailMessage(reply, "hello@example.com", "jo@business.test");
      await worker.email(message, env);
      expect(forward).toHaveBeenCalledOnce();
      const n = await env.DB.prepare("SELECT count(*) AS n FROM messages WHERE direction = 'in'").first<{ n: number }>();
      expect(n!.n).toBe(1);
    });

    it("matches a reply with no thread headers by the sender's address", async () => {
      const raw = ["From: sam@other.test", "To: hello@example.com", "Subject: your site", "Message-ID: <fresh@other.test>", "", "call me"].join("\r\n");
      const { message } = emailMessage(raw, "hello@example.com", "sam@other.test");
      await worker.email(message, env);
      const row = await env.DB.prepare("SELECT kind, matched_message_id FROM messages WHERE message_id = '<fresh@other.test>'").first<Record<string, string>>();
      expect(row).toMatchObject({ kind: "reply", matched_message_id: "leg_000000000000000000000002" });
    });

    it("keeps mail for an unknown address without forwarding it anywhere", async () => {
      const raw = ["From: stranger@nowhere.test", "To: nobody@example.com", "Subject: hi", "Message-ID: <x@nowhere.test>", "", "hello"].join("\r\n");
      const { message, forward } = emailMessage(raw, "nobody@example.com", "stranger@nowhere.test");
      await worker.email(message, env);
      expect(forward).not.toHaveBeenCalled();
      const row = await env.DB.prepare("SELECT kind, mailbox_id FROM messages WHERE message_id = '<x@nowhere.test>'").first<Record<string, unknown>>();
      expect(row).toMatchObject({ kind: "other", mailbox_id: null });
    });
  });

  describe("SMTP2GO webhook", () => {
    const hook = (body: unknown, auth: string | null = `Bearer ${HOOK_SECRET}`, form = false) =>
      SELF.fetch(`${BASE}/api/hooks/smtp2go`, {
        method: "POST",
        headers: {
          "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json",
          ...(auth ? { Authorization: auth } : {}),
        },
        body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
      });

    it("refuses a missing or wrong secret", async () => {
      expect((await hook({ event: "bounce" }, null)).status).toBe(401);
      expect((await hook({ event: "bounce" }, "Bearer nope")).status).toBe(401);
    });

    it("records a hard bounce and suppresses the address", async () => {
      const res = await hook({ event: "bounce", bounce: "hard", rcpt: "Jo@Business.test", email_id: "1xOld-001", message: "550 no such user", host: "mx.business.test" });
      expect(await res.json()).toMatchObject({ ok: true, matched: true, suppressed: true });
      const row = await env.DB.prepare("SELECT delivery_status, delivery_detail FROM messages WHERE id = 'leg_000000000000000000000001'").first<Record<string, string>>();
      expect(row!.delivery_status).toBe("bounced_hard");
      expect(row!.delivery_detail).toContain("550 no such user");
      const list = await call("/suppressions?search=business.test").then((r) => r.json<{ value: string; reason: string }[]>());
      expect(list).toMatchObject([{ value: "jo@business.test", reason: "bounce" }]);
    });

    it("does not let a later 'delivered' hide the bounce", async () => {
      await hook({ event: "delivered", rcpt: "jo@business.test", email_id: "1xOld-001" });
      const row = await env.DB.prepare("SELECT delivery_status FROM messages WHERE id = 'leg_000000000000000000000001'").first<Record<string, string>>();
      expect(row!.delivery_status).toBe("bounced_hard");
    });

    it("reads form-encoded events and matches by Message-ID", async () => {
      const res = await hook({ event: "spam", rcpt: "me@example.net", "message-id": "unknown-id@example.com" }, undefined, true);
      expect(await res.json()).toMatchObject({ ok: true, event: "spam", matched: false, suppressed: true });
      const soft = await hook({ event: "bounce", bounce: "soft", rcpt: "sam@other.test", email_id: "nope" });
      expect(await soft.json()).toMatchObject({ suppressed: false });
    });
  });

  describe("do-not-contact list", () => {
    it("adds an address and a whole domain, ignoring duplicates", async () => {
      expect(await call("/suppressions", "POST", { kind: "email", value: "Manual@Person.test" }).then((r) => r.json())).toEqual({ added: true });
      expect(await call("/suppressions", "POST", { kind: "email", value: "manual@person.test" }).then((r) => r.json())).toEqual({ added: false });
      expect(await call("/suppressions", "POST", { kind: "domain", value: "blocked-co.test" }).then((r) => r.json())).toEqual({ added: true });
      const res = await call(`/mailboxes/${inboxId}/test-send`, "POST", { to: "anyone@blocked-co.test" });
      expect(res.status).toBe(409);
    });

    it("rejects something that is neither an address nor a domain", async () => {
      expect((await call("/suppressions", "POST", { kind: "email", value: "not an address" })).status).toBe(400);
      expect((await call("/suppressions", "POST", { kind: "domain", value: "nodot" })).status).toBe(400);
    });

    it("removes an entry", async () => {
      const list = await call("/suppressions?search=person.test").then((r) => r.json<{ id: string }[]>());
      expect((await call(`/suppressions/${list[0]!.id}`, "DELETE")).status).toBe(200);
      expect((await call(`/suppressions/${list[0]!.id}`, "DELETE")).status).toBe(404);
    });
  });
}
