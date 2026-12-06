import { describe, expect, it } from "vitest";
import { buildSmtp2goPayload, createSmtp2goConnector } from "../src/core/connectors/smtp2go";
import type { OutboundMessage } from "../src/core/connectors/types";
import { domainOf, formatAddress, isEmailAddress, textToHtml } from "../src/core/content/html";
import { checkDomain, dohResolver, organizationalDomain, type DnsResolver } from "../src/core/deliverability/dns";
import { classifyInbound, normalizeMessageId, parseInbound, parseMessageIdList } from "../src/core/inbound/parse";

const message: OutboundMessage = {
  messageId: "<abc123@example.com>",
  from: { name: "Fardin", address: "hello@example.com" },
  to: { address: "owner@business.test" },
  subject: "The Mousa Boat — website concept",
  text: "Hey there,\nI made a website: https://demo.example.com/mousa/\n\nFardin",
};

function fakeFetch(status: number, body: unknown, seen: { url: string; init: RequestInit }[] = []): typeof fetch {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

describe("plain email as HTML", () => {
  it("escapes text, links https URLs and keeps line breaks", () => {
    const html = textToHtml('Tom & "Co" <b>\nsee https://demo.example.com/a/ now');
    expect(html).toContain("Tom &amp; &quot;Co&quot; &lt;b&gt;<br>");
    expect(html).toContain('<a href="https://demo.example.com/a/">https://demo.example.com/a/</a> now');
    expect(html).not.toContain("<img");
  });

  it("formats and validates addresses", () => {
    expect(formatAddress("a@b.co", "Fardin")).toBe("Fardin <a@b.co>");
    expect(formatAddress("a@b.co", 'Smith, "Jo"')).toBe('"Smith, \\"Jo\\"" <a@b.co>');
    expect(formatAddress("a@b.co")).toBe("a@b.co");
    expect(isEmailAddress("owner@business.co.uk")).toBe(true);
    expect(isEmailAddress("owner@business")).toBe(false);
    expect(isEmailAddress("a b@c.com")).toBe(false);
    expect(domainOf("Hello@Mail.Example.com")).toBe("mail.example.com");
  });
});

describe("SMTP2GO connector", () => {
  it("builds the same payload as the old send script", () => {
    const payload = buildSmtp2goPayload(message);
    expect(payload.sender).toBe("Fardin <hello@example.com>");
    expect(payload.to).toEqual(["owner@business.test"]);
    expect(payload.text_body).toBe(message.text);
    expect(payload.html_body).toContain('<a href="https://demo.example.com/mousa/">');
    expect(payload.custom_headers).toEqual([
      { header: "Message-ID", value: "<abc123@example.com>" },
      { header: "Reply-To", value: "hello@example.com" },
    ]);
  });

  it("threads a follow-up and carries extra headers", () => {
    const payload = buildSmtp2goPayload({
      ...message,
      subject: "Re: The Mousa Boat — website concept",
      inReplyTo: "<first@example.com>",
      headers: { "List-Unsubscribe": "<https://go.example.com/u/t>" },
    });
    expect(payload.custom_headers).toContainEqual({ header: "In-Reply-To", value: "<first@example.com>" });
    expect(payload.custom_headers).toContainEqual({ header: "References", value: "<first@example.com>" });
    expect(payload.custom_headers).toContainEqual({ header: "List-Unsubscribe", value: "<https://go.example.com/u/t>" });
  });

  it("sends with the API key header and returns the provider id", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const connector = createSmtp2goConnector(
      { apiKey: "api-TESTKEY" },
      { fetch: fakeFetch(200, { data: { succeeded: 1, failed: 0, failures: [], email_id: "1xAbc-123" } }, seen) },
    );
    expect(await connector.send(message)).toEqual({ ok: true, providerId: "1xAbc-123" });
    expect(seen[0]!.url).toBe("https://api.smtp2go.com/v3/email/send");
    expect((seen[0]!.init.headers as Record<string, string>)["X-Smtp2go-Api-Key"]).toBe("api-TESTKEY");
  });

  it("treats a 200 with failures as a failure", async () => {
    const connector = createSmtp2goConnector(
      { apiKey: "k" },
      { fetch: fakeFetch(200, { data: { succeeded: 0, failed: 1, failures: ["bad recipient"] } }) },
    );
    const result = await connector.send(message);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.kind).toBe("permanent");
  });

  it("sorts errors: rate limit can retry, bad key cannot, no answer is unknown", async () => {
    const send = (fetchImpl: typeof fetch) => createSmtp2goConnector({ apiKey: "k" }, { fetch: fetchImpl }).send(message);
    const limited = await send(fakeFetch(429, { data: { error: "API key ratelimit exceeded" } }));
    expect(!limited.ok && limited.kind).toBe("retryable");
    const badKey = await send(fakeFetch(401, { data: { error_code: "E_ApiResponseCodes.ENDPOINT_PERMISSION_DENIED", error: "no" } }));
    expect(!badKey.ok && badKey.kind).toBe("permanent");
    expect(!badKey.ok && badKey.error).toContain("ENDPOINT_PERMISSION_DENIED");
    const serverError = await send(fakeFetch(502, {}));
    expect(!serverError.ok && serverError.kind).toBe("unknown");
    const dropped = await send((async () => {
      throw new Error("connection reset");
    }) as unknown as typeof fetch);
    expect(!dropped.ok && dropped.kind).toBe("unknown");
  });

  it("refuses a header injection without calling SMTP2GO", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const connector = createSmtp2goConnector({ apiKey: "k" }, { fetch: fakeFetch(200, {}, seen) });
    const result = await connector.send({ ...message, subject: "Hi\r\nBcc: someone@else.test" });
    expect(!result.ok && result.kind).toBe("permanent");
    expect(seen).toHaveLength(0);
  });

  it("checks the key without sending anything", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const good = createSmtp2goConnector({ apiKey: "k" }, { fetch: fakeFetch(400, { data: { error: "missing fields" } }, seen) });
    expect(await good.healthCheck()).toEqual({ ok: true });
    expect(seen[0]!.init.body).toBe("{}");
    const bad = await createSmtp2goConnector({ apiKey: "k" }, { fetch: fakeFetch(401, {}) }).healthCheck();
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.needsReconnect).toBe(true);
  });
});

type Zone = Record<string, string[]>;
const resolverFor =
  (zone: Zone): DnsResolver =>
  async (name, type) =>
    zone[`${type} ${name}`] ?? [];

const GOOD_SMTP2GO: Zone = {
  "MX example.com": ["10 route1.mx.cloudflare.net"],
  "TXT example.com": ["v=spf1 include:_spf.mx.cloudflare.net include:spf.smtp2go.com ~all", "some-other-verification=1"],
  "TXT s1112036._domainkey.example.com": ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC"],
  "TXT _dmarc.example.com": ["v=DMARC1; p=none; rua=mailto:dmarc@example.com"],
  "CNAME em1112036.example.com": ["return.smtp2go.net"],
};

describe("DNS check", () => {
  it("passes a correctly set up SMTP2GO domain", async () => {
    const report = await checkDomain("Example.com", { resolve: resolverFor(GOOD_SMTP2GO), connector: "smtp2go", dkimSelector: "s1112036", now: 1 });
    expect(report.overall).toBe("pass");
    expect(Object.keys(report.checks).sort()).toEqual(["dkim", "dmarc", "mx", "returnPath", "spf"]);
    expect(report.domain).toBe("example.com");
  });

  it("fails without MX, DKIM, DMARC or return path, and says how to fix each", async () => {
    const report = await checkDomain("example.com", { resolve: resolverFor({}), connector: "smtp2go", dkimSelector: "s1112036" });
    expect(report.overall).toBe("fail");
    for (const key of ["mx", "dkim", "dmarc", "returnPath"]) {
      expect(report.checks[key]!.status).toBe("fail");
      expect(report.checks[key]!.fix).toBeTruthy();
    }
    expect(report.checks.spf!.status).toBe("warn"); // SMTP2GO aligns SPF through the return path
  });

  it("asks for the selector instead of guessing", async () => {
    const report = await checkDomain("example.com", { resolve: resolverFor(GOOD_SMTP2GO), connector: "smtp2go" });
    expect(report.checks.dkim!.status).toBe("warn");
    expect(report.overall).toBe("warn");
  });

  it("catches broken SPF records", async () => {
    const check = async (records: string[], connector: "gmail" | "smtp2go" = "gmail") =>
      (await checkDomain("example.com", { resolve: resolverFor({ ...GOOD_SMTP2GO, "TXT example.com": records }), connector })).checks.spf!;
    expect((await check(["v=spf1 include:_spf.google.com ~all", "v=spf1 include:other.test ~all"])).status).toBe("fail");
    expect((await check(["v=spf1 include:_spf.google.com +all"])).status).toBe("fail");
    expect((await check(["v=spf1 include:other.test ~all"])).detail).toContain("Google");
    expect((await check(["v=spf1 include:_spf.google.com ?all"])).status).toBe("warn");
    expect((await check(["v=spf1 include:_spf.google.com -all"])).status).toBe("pass");
    expect((await check([])).status).toBe("fail");
  });

  it("fails a domain that announces it accepts no mail, and an SPF record that allows nobody", async () => {
    const zone = { ...GOOD_SMTP2GO, "MX example.com": ["0 ."], "TXT example.com": ["v=spf1 -all"] };
    const smtp2go = await checkDomain("example.com", { resolve: resolverFor(zone), connector: "smtp2go", dkimSelector: "s1112036" });
    expect(smtp2go.checks.mx!.status).toBe("fail");
    expect(smtp2go.checks.spf!.status).toBe("warn");
    const gmail = await checkDomain("example.com", { resolve: resolverFor(zone), connector: "gmail" });
    expect(gmail.checks.spf!.status).toBe("fail");
  });

  it("uses the parent domain's DMARC record for a subdomain sender", async () => {
    const zone: Zone = {
      "MX mail.example.co.uk": ["10 mx.test"],
      "TXT _dmarc.example.co.uk": ["v=DMARC1; p=quarantine"],
    };
    const report = await checkDomain("mail.example.co.uk", { resolve: resolverFor(zone), connector: "smtp2go" });
    expect(report.checks.dmarc!.status).toBe("pass");
    expect(report.checks.dmarc!.detail).toContain("_dmarc.example.co.uk");
    expect(organizationalDomain("a.b.example.com")).toBe("example.com");
  });

  it("warns on p=none with no report address and fails on two DMARC records", async () => {
    const dmarc = async (records: string[]) =>
      (await checkDomain("example.com", { resolve: resolverFor({ ...GOOD_SMTP2GO, "TXT _dmarc.example.com": records }), connector: "smtp2go" })).checks.dmarc!;
    expect((await dmarc(["v=DMARC1; p=none"])).status).toBe("warn");
    expect((await dmarc(["v=DMARC1; p=none", "v=DMARC1; p=reject"])).status).toBe("fail");
  });

  it("turns a failed lookup into a warning, never a pass", async () => {
    const report = await checkDomain("example.com", {
      resolve: async () => {
        throw new Error("network down");
      },
      connector: "smtp2go",
      dkimSelector: "s1112036",
    });
    expect(report.overall).toBe("warn");
    expect(Object.values(report.checks).every((c) => c.status === "warn")).toBe(true);
  });

  it("reads DNS-over-HTTPS answers, joining split TXT chunks and skipping CNAME hops", async () => {
    const resolve = dohResolver(
      fakeFetch(200, {
        Answer: [
          { type: 5, data: "dkim.smtp2go.net." },
          { type: 16, data: '"v=DKIM1; k=rsa; " "p=ABC"' },
        ],
      }),
    );
    expect(await resolve("s1._domainkey.example.com", "TXT")).toEqual(["v=DKIM1; k=rsa; p=ABC"]);
    expect(await resolve("em1.example.com", "CNAME")).toEqual(["dkim.smtp2go.net"]);
  });
});

const REPLY = [
  "From: Jo Owner <Jo@Business.test>",
  "To: hello@example.com",
  "Subject: Re: The Mousa Boat — website concept",
  "Message-ID: <reply-1@mail.business.test>",
  "In-Reply-To: <abc123@example.com>",
  "References: <older@example.com> <abc123@example.com>",
  "Date: Tue, 24 Nov 2026 10:00:00 +0000",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "yes, send it over",
  "",
].join("\r\n");

describe("inbound parsing", () => {
  it("reads the headers needed to thread a reply", async () => {
    const parsed = await parseInbound(REPLY);
    expect(parsed.from).toEqual({ address: "jo@business.test", name: "Jo Owner" });
    expect(parsed.to).toEqual(["hello@example.com"]);
    expect(parsed.messageId).toBe("<reply-1@mail.business.test>");
    expect(parsed.inReplyTo).toBe("<abc123@example.com>");
    expect(parsed.references).toEqual(["<older@example.com>", "<abc123@example.com>"]);
    expect(parsed.text).toBe("yes, send it over");
    expect(parsed.date).toBe(Date.parse("2026-11-24T10:00:00Z"));
    expect(classifyInbound(parsed, true)).toBe("reply");
    expect(classifyInbound(parsed, false)).toBe("other");
  });

  it("recognises bounces and automatic replies", async () => {
    const bounce = await parseInbound(
      ["From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>", "To: hello@example.com", "Subject: Delivery Status Notification (Failure)", "", "Address not found"].join("\r\n"),
    );
    expect(classifyInbound(bounce, true)).toBe("bounce");
    const ooo = await parseInbound(
      ["From: jo@business.test", "To: hello@example.com", "Subject: Automatic reply: website", "Auto-Submitted: auto-replied", "", "I am away until Monday"].join("\r\n"),
    );
    expect(classifyInbound(ooo, true)).toBe("auto_reply");
    // A person who happens to use postmaster@ is answering, not bouncing.
    const person = await parseInbound(["From: postmaster@smallbiz.test", "To: hello@example.com", "Subject: Re: website", "", "Yes, call me Tuesday."].join("\r\n"));
    expect(classifyInbound(person, true)).toBe("reply");
  });

  it("normalises Message-IDs", () => {
    expect(normalizeMessageId("abc@x.test")).toBe("<abc@x.test>");
    expect(normalizeMessageId(" <abc@x.test> ")).toBe("<abc@x.test>");
    expect(normalizeMessageId("")).toBeNull();
    expect(parseMessageIdList("<a@x> <b@y>\r\n <a@x>")).toEqual(["<a@x>", "<b@y>"]);
  });
});
