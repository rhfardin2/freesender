import { env } from "cloudflare:test";
import { Hono } from "hono";
import PostalMime from "postal-mime";
import { describe, expect, it } from "vitest";
import { createGmailConnector, gmailFolder } from "../src/core/connectors/gmail";
import { nameFromAddress, normalizeAppPassword, readInboxSheet } from "../src/core/connectors/inbox-sheet";
import { createGraphConnector } from "../src/core/connectors/graph";
import {
  GOOGLE_SCOPES,
  MICROSOFT_SCOPES,
  OAuthError,
  buildAuthorizationUrl,
  createOAuthState,
  exchangeAuthorizationCode,
  fetchAccountAddress,
  missingScopes,
  refreshAccessToken,
  verifyOAuthState,
  type OAuthCredentials,
} from "../src/core/connectors/oauth";
import {
  MailTransportError,
  createSmtpImapConnector,
  findSpecialFolder,
  type ImapConfig,
  type ImapSession,
  type SmtpConfig,
  type SmtpEnvelope,
  type SmtpImapCredentials,
  type SmtpImapOptions,
} from "../src/core/connectors/smtp-imap";
import type { OutboundMessage } from "../src/core/connectors/types";
import {
  base64ToBytes,
  buildMessageHeaders,
  buildMime,
  encodeQuotedPrintable,
  formatMimeDate,
  inboundFromRaw,
  mimeToBase64,
  mimeToBase64Url,
} from "../src/core/content/mime";
import { decryptSecret } from "../src/core/crypto";
import type { AppContext } from "../src/worker/env";
import { createOAuthRoute } from "../src/worker/routes/oauth";
import { createDb, getMailboxByAddress, listAudit, updateMailbox } from "../src/worker/store";

// Nothing in this file reaches the network: every connector gets a fake fetch
// or fake SMTP/IMAP transports, and every token and address is made up.

const message: OutboundMessage = {
  messageId: "<abc123@example.com>",
  from: { name: "Fardin", address: "hello@example.com" },
  to: { address: "owner@business.test" },
  subject: "Acme — website concept",
  text: "Hey there,\nI made a website: https://demo.example.com/acme/?ref=a=b\n\nFardin",
};

const REPLY = [
  "From: Jo Owner <Jo@Business.test>",
  "To: hello@example.com",
  "Subject: Re: Acme website concept",
  "Message-ID: <reply-1@mail.business.test>",
  "In-Reply-To: <abc123@example.com>",
  "References: <older@example.com> <abc123@example.com>",
  "Date: Tue, 24 Nov 2026 10:00:00 +0000",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "yes, send it over",
  "",
].join("\r\n");
const REPLY_BYTES = new TextEncoder().encode(REPLY);

type Call = { url: string; method: string; headers: Headers; body: string };

/** A fake fetch driven by one handler; records every call it receives. */
function scripted(handler: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const dropped = (): never => {
  throw new Error("connection reset");
};

const CLIENT = { clientId: "client-id-fake", clientSecret: "client-secret-fake" };
const freshCredentials = (): OAuthCredentials => ({
  refreshToken: "refresh-token-fake",
  accessToken: "access-token-fake",
  expiresAt: Date.now() + 3_600_000,
});

const decodeText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const kindOf = (result: { ok: boolean; kind?: string }) => (result.ok ? "ok" : result.kind);

// ---------------------------------------------------------------------------

describe("MIME builder", () => {
  const DATE = new Date("2026-11-26T09:05:00Z");

  it("builds a multipart/alternative message a mail parser reads back exactly", async () => {
    const mime = buildMime(message, { date: DATE });
    const parsed = await PostalMime.parse(mime);
    expect(parsed.subject).toBe("Acme — website concept");
    expect(parsed.from).toMatchObject({ name: "Fardin", address: "hello@example.com" });
    expect(parsed.to?.[0]).toMatchObject({ address: "owner@business.test" });
    expect(parsed.messageId).toBe("<abc123@example.com>");
    expect(parsed.text?.replace(/\r\n/g, "\n").trim()).toBe(message.text);
    expect(parsed.html).toContain('<a href="https://demo.example.com/acme/?ref=a=b">');
    expect(parsed.date).toBe(DATE.toISOString());
    expect(mime).toContain("MIME-Version: 1.0\r\n");
    expect(mime).toMatch(/Content-Type: multipart\/alternative;\r\n boundary="[0-9a-f]{32}"\r\n/);
    expect(mime).toContain('Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n');
    expect(mime).toContain('Content-Type: text/html; charset="UTF-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n');
  });

  it("encodes a non-ASCII subject as an RFC 2047 encoded-word", async () => {
    expect((await PostalMime.parse(buildMime({ ...message, subject: "Re: Acme — für Zoë, 2nd try" }))).subject).toBe("Re: Acme — für Zoë, 2nd try");
    const mime = buildMime(message, { date: DATE });
    // Only the part that needs it is encoded; the plain words stay readable.
    expect(mime).toContain("Subject: Acme =?UTF-8?B?4oCU?= website concept\r\n");
    expect(buildMime({ ...message, subject: "Re: Acme — für Zoë, 2nd try" })).toMatch(/Subject: Re: Acme =\?UTF-8\?[QB]\?[^? ]+\?= 2nd try\r\n/);
    expect(mime).toContain("Date: Thu, 26 Nov 2026 09:05:00 +0000\r\n");
    expect(formatMimeDate(new Date("2026-01-04T23:59:07Z"))).toBe("Sun, 04 Jan 2026 23:59:07 +0000");
  });

  it("is pure ASCII with CRLF line endings, short lines and no tool fingerprint", () => {
    const long = { ...message, text: `${"word ".repeat(60)}\nnaïve café — ${"é".repeat(120)}\n` };
    const mime = buildMime(long);
    expect(/^[\x00-\x7f]*$/.test(mime)).toBe(true);
    expect(mime.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    for (const line of mime.split("\r\n")) expect(line.length).toBeLessThanOrEqual(78);
    const body = mime.slice(mime.indexOf("\r\n\r\n"));
    for (const line of body.split("\r\n")) expect(line.length).toBeLessThanOrEqual(76);
    expect(mime).not.toMatch(/^(X-Mailer|User-Agent|X-[A-Za-z-]*):/im);
    expect(mime.endsWith("--\r\n")).toBe(true);
  });

  it("uses a new random boundary for every message", () => {
    const boundary = (mime: string) => /boundary="([^"]+)"/.exec(mime)?.[1];
    expect(boundary(buildMime(message))).not.toBe(boundary(buildMime(message)));
  });

  it("threads a follow-up and carries Reply-To and extra headers", async () => {
    const followUp: OutboundMessage = {
      ...message,
      messageId: "<second@example.com>",
      subject: "Re: Acme — website concept",
      replyTo: "replies@example.com",
      inReplyTo: "<first@example.com>",
      headers: {
        "List-Unsubscribe": "<https://go.example.com/u/token>, <mailto:unsubscribe@example.com?subject=unsubscribe>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    };
    const mime = buildMime(followUp);
    expect(mime).toContain("In-Reply-To: <first@example.com>\r\n");
    expect(mime).toContain("References: <first@example.com>\r\n");
    expect(mime).toContain("Reply-To: replies@example.com\r\n");
    expect(mime).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n");
    const parsed = await PostalMime.parse(mime);
    expect(parsed.inReplyTo).toBe("<first@example.com>");
    expect(parsed.headers.find((h) => h.key === "list-unsubscribe")?.value).toBe(
      "<https://go.example.com/u/token>, <mailto:unsubscribe@example.com?subject=unsubscribe>",
    );
    // No Reply-To unless one is asked for.
    expect(buildMime(message)).not.toContain("Reply-To:");
  });

  it("writes the whole References chain and folds it instead of passing 78 characters", async () => {
    const references = Array.from({ length: 6 }, (_, i) => `<message-number-${i}-in-a-long-thread@mail.example.com>`);
    const mime = buildMime({ ...message, inReplyTo: references[5], references });
    const header = /References: [\s\S]*?\r\n(?! )/.exec(mime)![0];
    expect(header.split("\r\n").filter(Boolean).length).toBeGreaterThan(1);
    const parsed = await PostalMime.parse(mime);
    expect(parsed.references?.match(/<[^<>\s]+>/g)).toEqual(references);
  });

  it("splits a long non-ASCII subject into encoded-words without cutting a character", async () => {
    const subject = "Ünïcödé 🚀 ".repeat(12).trim();
    const mime = buildMime({ ...message, subject });
    const words = mime.match(/=\?UTF-8\?[QB]\?[^?]+\?=/g)!;
    expect(words.length).toBeGreaterThan(1);
    for (const word of words) expect(word.length).toBeLessThanOrEqual(75);
    expect((await PostalMime.parse(mime)).subject).toBe(subject);

    // Mostly non-ASCII text takes the shorter base64 form.
    const cjk = "網站概念設計提案與報價單".repeat(4);
    const cjkMime = buildMime({ ...message, subject: cjk });
    expect(cjkMime).toContain("Subject: =?UTF-8?B?");
    expect((await PostalMime.parse(cjkMime)).subject).toBe(cjk);
  });

  it("encodes or quotes display names", async () => {
    const mime = buildMime({ ...message, from: { name: "Zoë Müller", address: "zoe@example.com" }, to: { name: "Smith, Jo", address: "jo@business.test" } });
    // Base64 here: it is the shorter of the two encodings for this name.
    expect(mime).toContain("From: =?UTF-8?B?Wm/DqyBNw7xsbGVy?= <zoe@example.com>\r\n");
    expect(mime).toContain('To: "Smith, Jo" <jo@business.test>\r\n');
    const parsed = await PostalMime.parse(mime);
    expect(parsed.from).toMatchObject({ name: "Zoë Müller", address: "zoe@example.com" });
    expect(parsed.to?.[0]).toMatchObject({ name: "Smith, Jo", address: "jo@business.test" });
  });

  it("refuses header injection and unusable values", () => {
    const bad: Partial<OutboundMessage>[] = [
      { subject: "Hi\r\nBcc: someone@else.test" },
      { subject: "Hi\nthere" },
      { from: { name: "Fardin\r\nBcc: x@else.test", address: "hello@example.com" } },
      { from: { address: "hello@example.com\r\nBcc: x@else.test" } },
      { to: { address: "owner@business.test>\n<x@else.test" } },
      { to: { address: "not-an-address" } },
      { replyTo: "a@example.com\r\nX-Injected: 1" },
      { messageId: "<abc@example.com>\r\nBcc: x@else.test" },
      { messageId: "no-brackets@example.com" },
      { inReplyTo: "<first@example.com> <second@example.com>" },
      { references: ["<ok@example.com>", "broken"] },
      { headers: { "List-Unsubscribe": "<https://go.example.com/u/t>\r\nBcc: x@else.test" } },
      { headers: { "X-Bad Name": "1" } },
      { headers: { "X-Bad:Name": "1" } },
      { headers: { Bcc: "x@else.test" } },
      { headers: { "content-type": "text/plain" } },
      { headers: { Subject: "another subject" } },
    ];
    for (const patch of bad) {
      expect(() => buildMime({ ...message, ...patch }), JSON.stringify(patch)).toThrow();
    }
  });

  it("gives structured transports the same encoded headers", () => {
    const headers = buildMessageHeaders({ ...message, inReplyTo: "<first@example.com>", headers: { "List-Unsubscribe": "<https://go.example.com/u/t>" } }, { date: DATE });
    expect(headers.map(([name]) => name)).toEqual(["Date", "From", "To", "Subject", "Message-ID", "In-Reply-To", "References", "List-Unsubscribe"]);
    expect(Object.fromEntries(headers)).toMatchObject({
      From: "Fardin <hello@example.com>",
      Subject: "Acme =?UTF-8?B?4oCU?= website concept",
      "Message-ID": "<abc123@example.com>",
      References: "<first@example.com>",
    });
  });

  it("quoted-printable keeps lines short and protects what relays rewrite", () => {
    expect(encodeQuotedPrintable("a=b")).toBe("a=3Db");
    expect(encodeQuotedPrintable("trailing space \nnext\t")).toBe("trailing space=20\r\nnext=09");
    expect(encodeQuotedPrintable("From here\n.\nFromage")).toBe("=46rom here\r\n=2E\r\nFromage");
    expect(encodeQuotedPrintable("é")).toBe("=C3=A9");
    expect(encodeQuotedPrintable("one\r\ntwo\rthree")).toBe("one\r\ntwo\r\nthree");
    const wrapped = encodeQuotedPrintable("x".repeat(200));
    for (const line of wrapped.split("\r\n")) expect(line.length).toBeLessThanOrEqual(76);
    expect(wrapped.replace(/=\r\n/g, "")).toBe("x".repeat(200));
  });

  it("converts to and from the base64 forms the APIs want", () => {
    const mime = buildMime({ ...message, text: "???>>>~~~ÿÿÿ" });
    expect(decodeText(base64ToBytes(mimeToBase64(mime)))).toBe(mime);
    const urlSafe = mimeToBase64Url(mime);
    expect(urlSafe).not.toMatch(/[+/=]/);
    expect(decodeText(base64ToBytes(urlSafe))).toBe(mime);
  });

  it("turns a raw inbound email into the connector shape, and survives garbage", async () => {
    const inbound = await inboundFromRaw(REPLY_BYTES, { providerId: "p1", providerThreadId: "t1", receivedAt: 1234, folder: "spam" });
    expect(inbound).toMatchObject({
      providerId: "p1",
      providerThreadId: "t1",
      messageId: "<reply-1@mail.business.test>",
      inReplyTo: "<abc123@example.com>",
      references: ["<older@example.com>", "<abc123@example.com>"],
      from: { address: "jo@business.test", name: "Jo Owner" },
      to: [{ address: "hello@example.com" }],
      subject: "Re: Acme website concept",
      receivedAt: 1234,
      folder: "spam",
    });
    expect(inbound.raw).toBe(REPLY_BYTES);
    const dated = await inboundFromRaw(REPLY_BYTES, { providerId: "p2" });
    expect(dated.receivedAt).toBe(Date.parse("2026-11-24T10:00:00Z"));
    const garbage = await inboundFromRaw(new Uint8Array([0, 255, 1, 254]), { providerId: "p3", receivedAt: 5 });
    expect(garbage.providerId).toBe("p3");
    expect(garbage.references).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe("OAuth helpers", () => {
  const SECRET = "state-signing-secret-for-tests";

  it("builds the Google authorization URL", () => {
    const url = new URL(buildAuthorizationUrl("google", { clientId: "cid", redirectUri: "https://seq.example.com/api/oauth/google/callback", state: "st" }));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "cid",
      redirect_uri: "https://seq.example.com/api/oauth/google/callback",
      response_type: "code",
      scope: "https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.modify openid email",
      access_type: "offline",
      prompt: "consent",
      state: "st",
    });
    expect(GOOGLE_SCOPES).toHaveLength(4);
  });

  it("builds the Microsoft authorization URL on the common tenant", () => {
    const url = new URL(
      buildAuthorizationUrl("microsoft", { clientId: "cid", redirectUri: "https://seq.example.com/api/oauth/microsoft/callback", state: "st", loginHint: "me@example.com" }),
    );
    expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    expect(url.searchParams.get("scope")).toBe("offline_access Mail.Send Mail.ReadWrite User.Read");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("response_mode")).toBe("query");
    expect(url.searchParams.get("login_hint")).toBe("me@example.com");
    expect(url.searchParams.get("state")).toBe("st");
    expect(MICROSOFT_SCOPES).toContain("offline_access");
  });

  it("round-trips a signed state", async () => {
    const state = await createOAuthState(SECRET, "google", { subject: "user_1", now: 1_000 });
    const check = await verifyOAuthState(SECRET, "google", state, { subject: "user_1", now: 2_000 });
    expect(check.ok).toBe(true);
    expect(check.ok && check.expiresAt).toBe(1_000 + 10 * 60 * 1000);
    expect(check.ok && check.nonce.length).toBeGreaterThanOrEqual(16);
    // Each state carries a fresh nonce.
    expect(await createOAuthState(SECRET, "google", { now: 1_000 })).not.toBe(await createOAuthState(SECRET, "google", { now: 1_000 }));
  });

  it("rejects a tampered, expired, misdirected or foreign state", async () => {
    const reason = async (state: string | null, options: { subject?: string; now?: number } = { subject: "user_1", now: 2_000 }, provider: "google" | "microsoft" = "google") => {
      const check = await verifyOAuthState(SECRET, provider, state, options);
      return check.ok ? "ok" : check.reason;
    };
    const state = await createOAuthState(SECRET, "google", { subject: "user_1", now: 1_000, ttlMs: 5_000 });
    const [body, signature] = state.split(".") as [string, string];

    expect(await reason(state)).toBe("ok");
    expect(await reason(state, { subject: "user_1", now: 6_000 })).toBe("expired");
    expect(await reason(state, { subject: "user_1", now: 999_999 })).toBe("expired");
    expect(await reason(state, { subject: "user_2", now: 2_000 })).toBe("wrong_subject");
    expect(await reason(state, { now: 2_000 })).toBe("wrong_subject");
    expect(await reason(state, { subject: "user_1", now: 2_000 }, "microsoft")).toBe("wrong_provider");

    // A payload rewritten to never expire no longer matches its signature.
    const forged = btoa(JSON.stringify({ p: "google", n: "x", e: 9e15, s: "user_1" })).replace(/=+$/, "");
    expect(await reason(`${forged}.${signature}`)).toBe("bad_signature");
    expect(await reason(`${body}.${signature.slice(0, -2)}AA`)).toBe("bad_signature");
    expect(await reason(`${body}.!!!`)).toBe("bad_signature");
    expect(await reason(body)).toBe("malformed");
    expect(await reason(`${state}.extra`)).toBe("malformed");
    expect(await reason("")).toBe("malformed");
    expect(await reason(null)).toBe("malformed");

    // Signed with another secret.
    const foreign = await createOAuthState("another-secret", "google", { subject: "user_1", now: 1_000 });
    expect(await reason(foreign)).toBe("bad_signature");
  });

  it("exchanges an authorization code", async () => {
    const { fetch: fetchImpl, calls } = scripted(() =>
      json(200, { access_token: "access-fake", refresh_token: "refresh-fake", expires_in: 3599, scope: "openid email", token_type: "Bearer" }),
    );
    const tokens = await exchangeAuthorizationCode("google", CLIENT, { code: "code-fake", redirectUri: "https://seq.example.com/cb" }, fetchImpl, 10_000);
    expect(tokens).toEqual({ accessToken: "access-fake", refreshToken: "refresh-fake", expiresAt: 10_000 + 3_599_000, scope: "openid email" });
    expect(calls[0]!.url).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({
      grant_type: "authorization_code",
      code: "code-fake",
      redirect_uri: "https://seq.example.com/cb",
      client_id: "client-id-fake",
      client_secret: "client-secret-fake",
    });
  });

  it("refreshes a token, keeping Microsoft's rotated refresh token", async () => {
    const google = scripted(() => json(200, { access_token: "access-2", expires_in: 3600 }));
    const g = await refreshAccessToken("google", CLIENT, "refresh-fake", google.fetch, 0);
    expect(g).toEqual({ accessToken: "access-2", refreshToken: undefined, expiresAt: 3_600_000, scope: undefined });
    expect(Object.fromEntries(new URLSearchParams(google.calls[0]!.body))).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-fake" });

    const microsoft = scripted(() => json(200, { access_token: "access-3", refresh_token: "refresh-rotated", expires_in: "3600" }));
    const m = await refreshAccessToken("microsoft", CLIENT, "refresh-fake", microsoft.fetch, 0);
    expect(m.refreshToken).toBe("refresh-rotated");
    expect(m.expiresAt).toBe(3_600_000);
    expect(microsoft.calls[0]!.url).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/token");
  });

  it("tells a revoked grant from a wrong client and from a network failure", async () => {
    const failure = async (fetchImpl: typeof fetch) => {
      try {
        await refreshAccessToken("google", CLIENT, "refresh-fake", fetchImpl);
      } catch (err) {
        return err as OAuthError;
      }
      throw new Error("expected a failure");
    };
    const revoked = await failure(scripted(() => json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." })).fetch);
    expect(revoked).toBeInstanceOf(OAuthError);
    expect([revoked.code, revoked.status, revoked.needsReconnect, revoked.permanent]).toEqual(["invalid_grant", 400, true, true]);
    expect(revoked.message).not.toContain("refresh-fake");
    expect(revoked.message).not.toContain("client-secret-fake");

    const wrongClient = await failure(scripted(() => json(401, { error: "invalid_client" })).fetch);
    expect([wrongClient.needsReconnect, wrongClient.permanent]).toEqual([false, true]);

    const down = await failure(scripted(dropped).fetch);
    expect([down.code, down.needsReconnect, down.permanent]).toEqual(["network", false, false]);

    const serverError = await failure(scripted(() => new Response("oops", { status: 503 })).fetch);
    expect([serverError.code, serverError.permanent]).toEqual(["server_error", false]);

    const empty = await failure(scripted(() => json(200, {})).fetch);
    expect(empty.code).toBe("invalid_response");
  });

  it("spots permissions the owner did not grant", () => {
    expect(missingScopes("https://www.googleapis.com/auth/gmail.modify openid", ["https://www.googleapis.com/auth/gmail.modify"])).toEqual([]);
    expect(missingScopes("openid email https://www.googleapis.com/auth/gmail.send", ["https://www.googleapis.com/auth/gmail.modify"])).toEqual([
      "https://www.googleapis.com/auth/gmail.modify",
    ]);
    expect(missingScopes("https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/mail.readwrite", ["Mail.Send", "Mail.ReadWrite"])).toEqual([]);
    expect(missingScopes("Mail.Send User.Read", ["Mail.Send", "Mail.ReadWrite"])).toEqual(["Mail.ReadWrite"]);
    expect(missingScopes(undefined, ["Mail.Send"])).toEqual([]);
  });

  it("reads the account address from Google userinfo and Graph /me", async () => {
    const google = scripted(() => json(200, { email: "Owner@Example.com", email_verified: true }));
    expect(await fetchAccountAddress("google", "access-fake", google.fetch)).toBe("owner@example.com");
    expect(google.calls[0]!.url).toBe("https://openidconnect.googleapis.com/v1/userinfo");
    expect(google.calls[0]!.headers.get("authorization")).toBe("Bearer access-fake");

    const graph = scripted(() => json(200, { mail: null, userPrincipalName: "Owner@Example.onmicrosoft.com" }));
    expect(await fetchAccountAddress("microsoft", "access-fake", graph.fetch)).toBe("owner@example.onmicrosoft.com");
    expect(graph.calls[0]!.url).toBe("https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName");

    await expect(fetchAccountAddress("microsoft", "access-fake", scripted(() => json(200, { mail: null })).fetch)).rejects.toThrow();
    await expect(fetchAccountAddress("google", "access-fake", scripted(() => json(401, {})).fetch)).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";

describe("Gmail connector", () => {
  const gmail = (handler: Parameters<typeof scripted>[0], credentials = freshCredentials(), extra: { maxMessages?: number; saved?: OAuthCredentials[] } = {}) => {
    const fake = scripted(handler);
    const connector = createGmailConnector(credentials, {
      ...CLIENT,
      fetch: fake.fetch,
      maxMessages: extra.maxMessages,
      onCredentials: (next) => void extra.saved?.push(next),
    });
    return { connector, calls: fake.calls };
  };

  it("sends the raw message and returns Gmail's ids", async () => {
    const { connector, calls } = gmail(() => json(200, { id: "msg-1", threadId: "thread-1", labelIds: ["SENT"] }));
    expect(await connector.send(message)).toEqual({ ok: true, providerId: "msg-1", providerThreadId: "thread-1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${GMAIL}/messages/send`);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer access-token-fake");
    const body = JSON.parse(calls[0]!.body) as { raw: string; threadId?: string };
    expect(body.threadId).toBeUndefined();
    expect(body.raw).not.toMatch(/[+/=]/);
    const parsed = await PostalMime.parse(base64ToBytes(body.raw));
    expect(parsed.messageId).toBe("<abc123@example.com>");
    expect(parsed.subject).toBe(message.subject);
    expect(connector.kind).toBe("gmail");
  });

  it("puts a follow-up in the same Gmail thread", async () => {
    const { connector, calls } = gmail(() => json(200, { id: "msg-2", threadId: "thread-1" }));
    const result = await connector.send({ ...message, messageId: "<second@example.com>", inReplyTo: "<abc123@example.com>", providerThreadId: "thread-1" });
    expect(result).toEqual({ ok: true, providerId: "msg-2", providerThreadId: "thread-1" });
    expect((JSON.parse(calls[0]!.body) as { threadId?: string }).threadId).toBe("thread-1");
  });

  it("sends without the thread id when Gmail no longer has that thread", async () => {
    const { connector, calls } = gmail((_call, index) => (index === 0 ? json(404, { error: { code: 404, message: "Requested entity was not found." } }) : json(200, { id: "msg-3", threadId: "thread-new" })));
    const result = await connector.send({ ...message, providerThreadId: "thread-gone" });
    expect(result).toEqual({ ok: true, providerId: "msg-3", providerThreadId: "thread-new" });
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[1]!.body)).not.toHaveProperty("threadId");
  });

  it("gets an access token first when none is stored, and reports it for saving", async () => {
    const saved: OAuthCredentials[] = [];
    const { connector, calls } = gmail(
      (call) => (call.url === GOOGLE_TOKEN ? json(200, { access_token: "access-new", expires_in: 3600 }) : json(200, { id: "msg-1", threadId: "t" })),
      { refreshToken: "refresh-token-fake" },
      { saved },
    );
    expect((await connector.send(message)).ok).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([GOOGLE_TOKEN, `${GMAIL}/messages/send`]);
    expect(calls[1]!.headers.get("authorization")).toBe("Bearer access-new");
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ refreshToken: "refresh-token-fake", accessToken: "access-new" });
    expect(saved[0]!.expiresAt).toBeGreaterThan(Date.now());

    // The new token is reused: a second send does not refresh again.
    await connector.send(message);
    expect(calls.filter((c) => c.url === GOOGLE_TOKEN)).toHaveLength(1);
  });

  it("refreshes an expired token before sending", async () => {
    const { connector, calls } = gmail(
      (call) => (call.url === GOOGLE_TOKEN ? json(200, { access_token: "access-new", expires_in: 3600 }) : json(200, { id: "m", threadId: "t" })),
      { refreshToken: "refresh-token-fake", accessToken: "access-old", expiresAt: Date.now() - 1000 },
    );
    await connector.send(message);
    expect(calls[0]!.url).toBe(GOOGLE_TOKEN);
    expect(calls[1]!.headers.get("authorization")).toBe("Bearer access-new");
  });

  it("refreshes once after a 401 and sends again", async () => {
    const saved: OAuthCredentials[] = [];
    const { connector, calls } = gmail(
      (call) => {
        if (call.url === GOOGLE_TOKEN) return json(200, { access_token: "access-new", expires_in: 3600 });
        return call.headers.get("authorization") === "Bearer access-new" ? json(200, { id: "msg-1", threadId: "t" }) : json(401, { error: { code: 401, message: "Invalid Credentials" } });
      },
      freshCredentials(),
      { saved },
    );
    expect(await connector.send(message)).toEqual({ ok: true, providerId: "msg-1", providerThreadId: "t" });
    expect(calls.map((c) => c.url)).toEqual([`${GMAIL}/messages/send`, GOOGLE_TOKEN, `${GMAIL}/messages/send`]);
    expect(saved[0]!.accessToken).toBe("access-new");
  });

  it("sorts send failures into retryable, permanent and unknown", async () => {
    const send = async (handler: Parameters<typeof scripted>[0], credentials = freshCredentials()) => {
      const { connector, calls } = gmail(handler, credentials);
      return { result: await connector.send(message), calls };
    };
    const gmailError = (code: number, reason: string) => json(code, { error: { code, message: `${reason} happened`, errors: [{ reason }] } });

    expect(kindOf((await send(() => gmailError(429, "rateLimitExceeded"))).result)).toBe("retryable");
    expect(kindOf((await send(() => gmailError(403, "userRateLimitExceeded"))).result)).toBe("retryable");
    expect(kindOf((await send(() => gmailError(403, "dailyLimitExceeded"))).result)).toBe("retryable");
    expect(kindOf((await send(() => gmailError(403, "insufficientPermissions"))).result)).toBe("permanent");
    const badRequest = (await send(() => gmailError(400, "invalidArgument"))).result;
    expect(kindOf(badRequest)).toBe("permanent");
    expect(!badRequest.ok && badRequest.error).toContain("invalidArgument");
    expect(kindOf((await send(() => gmailError(500, "backendError"))).result)).toBe("unknown");
    expect(kindOf((await send(() => new Response("bad gateway", { status: 502 }))).result)).toBe("unknown");
    expect(kindOf((await send(dropped)).result)).toBe("unknown");
    expect(kindOf((await send(() => json(200, {}))).result)).toBe("unknown");

    // 401, refresh works, 401 again: the grant is no good.
    const twice = await send((call) => (call.url === GOOGLE_TOKEN ? json(200, { access_token: "access-new", expires_in: 3600 }) : gmailError(401, "authError")));
    expect(kindOf(twice.result)).toBe("permanent");
    expect(twice.calls).toHaveLength(3);

    // The refresh itself is refused: nothing was sent, and it never will be without a reconnect.
    const revoked = await send((call) => (call.url === GOOGLE_TOKEN ? json(400, { error: "invalid_grant" }) : json(200, { id: "x" })), { refreshToken: "refresh-token-fake" });
    expect(kindOf(revoked.result)).toBe("permanent");
    expect(revoked.calls.map((c) => c.url)).toEqual([GOOGLE_TOKEN]);

    // The token endpoint is unreachable: the send request never left, so it is safe to retry.
    const tokenDown = await send(
      (call) => {
        if (call.url === GOOGLE_TOKEN) throw new Error("connection reset");
        return json(200, { id: "x" });
      },
      { refreshToken: "refresh-token-fake" },
    );
    expect(kindOf(tokenDown.result)).toBe("retryable");
    expect(tokenDown.calls.map((c) => c.url)).toEqual([GOOGLE_TOKEN]);
  });

  it("refuses a header injection without calling Gmail", async () => {
    const { connector, calls } = gmail(() => json(200, { id: "x" }));
    const result = await connector.send({ ...message, subject: "Hi\r\nBcc: someone@else.test" });
    expect(kindOf(result)).toBe("permanent");
    expect(calls).toHaveLength(0);
  });

  it("starts the inbound cursor at the current historyId without returning mail", async () => {
    const { connector, calls } = gmail(() => json(200, { emailAddress: "hello@example.com", historyId: "5000" }));
    expect(await connector.fetchInbound(null)).toEqual({ messages: [], cursor: "5000" });
    expect(calls.map((c) => c.url)).toEqual([`${GMAIL}/profile`]);
  });

  it("returns new mail since the cursor with its folder, skipping sent mail and drafts", async () => {
    const rawMessage = (id: string, labelIds: string[]) => ({ id, threadId: `thread-${id}`, labelIds, internalDate: "1795514400000", raw: mimeToBase64Url(REPLY) });
    const labels: Record<string, string[]> = {
      "in-1": ["INBOX", "UNREAD", "CATEGORY_PERSONAL"],
      "spam-1": ["SPAM", "UNREAD"],
      "promo-1": ["INBOX", "CATEGORY_PROMOTIONS"],
      "late-sent": ["SENT"],
    };
    const { connector, calls } = gmail((call) => {
      const url = new URL(call.url);
      if (url.pathname.endsWith("/history")) {
        expect(url.searchParams.get("startHistoryId")).toBe("5000");
        expect(url.searchParams.get("historyTypes")).toBe("messageAdded");
        if (!url.searchParams.get("pageToken")) {
          return json(200, {
            history: [
              { id: "5001", messagesAdded: [{ message: { id: "in-1", threadId: "thread-in-1", labelIds: labels["in-1"] } }] },
              { id: "5002", messagesAdded: [{ message: { id: "sent-1", threadId: "t", labelIds: ["SENT"] } }, { message: { id: "draft-1", labelIds: ["DRAFT"] } }] },
              { id: "5003", messagesAdded: [{ message: { id: "in-1" } }, { message: { id: "spam-1" } }] },
            ],
            nextPageToken: "page-2",
            historyId: "5010",
          });
        }
        return json(200, {
          history: [{ id: "5004", messagesAdded: [{ message: { id: "promo-1" } }, { message: { id: "deleted-1" } }, { message: { id: "late-sent" } }] }],
          historyId: "5010",
        });
      }
      const id = url.pathname.split("/").pop()!;
      expect(url.searchParams.get("format")).toBe("raw");
      return labels[id] ? json(200, rawMessage(id, labels[id])) : json(404, { error: { code: 404, message: "Not Found" } });
    });

    const result = await connector.fetchInbound("5000");
    expect(result.cursor).toBe("5010");
    expect(result.messages.map((m) => [m.providerId, m.folder])).toEqual([
      ["in-1", "inbox"],
      ["spam-1", "spam"],
      ["promo-1", "promotions"],
    ]);
    expect(result.messages[0]).toMatchObject({
      providerThreadId: "thread-in-1",
      messageId: "<reply-1@mail.business.test>",
      inReplyTo: "<abc123@example.com>",
      from: { address: "jo@business.test", name: "Jo Owner" },
      subject: "Re: Acme website concept",
      receivedAt: 1795514400000,
    });
    expect(decodeText(result.messages[0]!.raw!)).toBe(REPLY);
    // Sent mail and drafts flagged in the history record are never downloaded; a repeated id is fetched once.
    const downloads = calls.filter((c) => c.url.includes("/messages/")).map((c) => new URL(c.url).pathname.split("/").pop());
    expect(downloads).toEqual(["in-1", "spam-1", "promo-1", "deleted-1", "late-sent"]);
  });

  it("stops at the message limit and resumes from the last finished history record", async () => {
    const { connector } = gmail(
      (call) => {
        if (call.url.includes("/history")) {
          return json(200, {
            history: [
              { id: "5001", messagesAdded: [{ message: { id: "a" } }] },
              { id: "5002", messagesAdded: [{ message: { id: "b" } }] },
              { id: "5003", messagesAdded: [{ message: { id: "c" } }] },
            ],
            historyId: "5010",
          });
        }
        return json(200, { id: "x", labelIds: ["INBOX"], raw: mimeToBase64Url(REPLY) });
      },
      freshCredentials(),
      { maxMessages: 2 },
    );
    const result = await connector.fetchInbound("5000");
    expect(result.messages.map((m) => m.providerId)).toEqual(["a", "b"]);
    expect(result.cursor).toBe("5002");
  });

  it("starts over from now when the historyId has expired", async () => {
    const { connector, calls } = gmail((call) => (call.url.includes("/history") ? json(404, { error: { code: 404, message: "Requested entity was not found." } }) : json(200, { historyId: "9000" })));
    expect(await connector.fetchInbound("12")).toEqual({ messages: [], cursor: "9000" });
    expect(calls.map((c) => new URL(c.url).pathname.split("/").pop())).toEqual(["history", "profile"]);
  });

  it("throws when Gmail cannot be read, so the caller keeps its cursor", async () => {
    const { connector } = gmail(() => json(500, { error: { code: 500, message: "Backend Error" } }));
    await expect(connector.fetchInbound("5000")).rejects.toThrow(/history\.list failed \(500\)/);
  });

  it("maps labels to folders", () => {
    expect(gmailFolder(["INBOX", "UNREAD"])).toBe("inbox");
    expect(gmailFolder(["SPAM", "INBOX", "CATEGORY_PROMOTIONS"])).toBe("spam");
    expect(gmailFolder(["INBOX", "CATEGORY_PROMOTIONS"])).toBe("promotions");
    expect(gmailFolder(["CATEGORY_SOCIAL"])).toBe("social");
    expect(gmailFolder(["INBOX", "CATEGORY_UPDATES"])).toBe("updates");
    expect(gmailFolder(["INBOX", "CATEGORY_FORUMS"])).toBe("inbox");
    expect(gmailFolder(["TRASH"])).toBe("other");
    expect(gmailFolder([])).toBe("other");
  });

  it("checks health and says when a reconnect is needed", async () => {
    expect(await gmail(() => json(200, { historyId: "1" })).connector.healthCheck()).toEqual({ ok: true });

    const refused = await gmail((call) => (call.url === GOOGLE_TOKEN ? json(200, { access_token: "n", expires_in: 3600 }) : json(401, { error: { code: 401, message: "Invalid Credentials" } }))).connector.healthCheck();
    expect(refused).toMatchObject({ ok: false, needsReconnect: true });

    const revoked = await gmail(() => json(400, { error: "invalid_grant" }), { refreshToken: "refresh-token-fake" }).connector.healthCheck();
    expect(revoked).toMatchObject({ ok: false, needsReconnect: true });

    const scope = await gmail(() => json(403, { error: { code: 403, message: "Request had insufficient authentication scopes.", errors: [{ reason: "insufficientPermissions" }] } })).connector.healthCheck();
    expect(scope).toMatchObject({ ok: false, needsReconnect: true });

    const limited = await gmail(() => json(429, { error: { code: 429, message: "slow down", errors: [{ reason: "rateLimitExceeded" }] } })).connector.healthCheck();
    expect(limited).toMatchObject({ ok: false, needsReconnect: false });

    const down = await gmail(dropped).connector.healthCheck();
    expect(down).toMatchObject({ ok: false, needsReconnect: false });
  });

  it("moves a message out of spam and marks it read", async () => {
    const { connector, calls } = gmail(() => json(200, { id: "spam-1" }));
    await connector.moveToInbox("spam-1");
    await connector.markRead("spam-1");
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["POST", `${GMAIL}/messages/spam-1/modify`],
      ["POST", `${GMAIL}/messages/spam-1/modify`],
    ]);
    expect(JSON.parse(calls[0]!.body)).toEqual({ addLabelIds: ["INBOX"], removeLabelIds: ["SPAM"] });
    expect(JSON.parse(calls[1]!.body)).toEqual({ removeLabelIds: ["UNREAD"] });
    await expect(gmail(() => json(404, { error: { code: 404, message: "Not Found" } })).connector.markRead("gone")).rejects.toThrow();
  });

  it("looks a Message-ID up in Sent", async () => {
    const found = gmail(() => json(200, { messages: [{ id: "msg-1", threadId: "t" }], resultSizeEstimate: 1 }));
    expect(await found.connector.findSent("<abc123@example.com>")).toBe(true);
    const url = new URL(found.calls[0]!.url);
    expect(url.pathname).toBe("/gmail/v1/users/me/messages");
    expect(url.searchParams.get("q")).toBe("rfc822msgid:abc123@example.com in:sent");

    expect(await gmail(() => json(200, { resultSizeEstimate: 0 })).connector.findSent("<abc123@example.com>")).toBe(false);
    expect(await gmail(() => json(500, {})).connector.findSent("<abc123@example.com>")).toBeNull();
    expect(await gmail(dropped).connector.findSent("<abc123@example.com>")).toBeNull();
    expect(await gmail(() => json(200, {})).connector.findSent("  ")).toBeNull();
  });
});

// ---------------------------------------------------------------------------

const GRAPH = "https://graph.microsoft.com/v1.0";
const MS_TOKEN = "https://login.microsoftonline.com/common/oauth2/v2.0/token";

describe("Microsoft Graph connector", () => {
  const graph = (handler: Parameters<typeof scripted>[0], credentials = freshCredentials(), extra: { maxMessages?: number; saved?: OAuthCredentials[]; now?: () => number } = {}) => {
    const fake = scripted(handler);
    const connector = createGraphConnector(credentials, {
      ...CLIENT,
      fetch: fake.fetch,
      maxMessages: extra.maxMessages,
      now: extra.now,
      onCredentials: (next) => void extra.saved?.push(next),
    });
    return { connector, calls: fake.calls };
  };
  const accepted = () => new Response(null, { status: 202 });
  const graphError = (status: number, code: string) => json(status, { error: { code, message: `${code} happened` } });
  const cursorOf = (inbox: string, junk: string, priming = false) => JSON.stringify({ v: 1, inbox: { url: inbox, priming }, junk: { url: junk, priming } });

  it("sends the MIME message as base64 text and uses the Message-ID as the provider id", async () => {
    const { connector, calls } = graph(accepted);
    const result = await connector.send({ ...message, providerThreadId: "conversation-1", headers: { "List-Unsubscribe": "<https://go.example.com/u/t>" } });
    expect(result).toEqual({ ok: true, providerId: "<abc123@example.com>", providerThreadId: "conversation-1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${GRAPH}/me/sendMail`);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.get("content-type")).toBe("text/plain");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer access-token-fake");
    expect(calls[0]!.body).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const mime = decodeText(base64ToBytes(calls[0]!.body));
    expect(mime).toContain("Message-ID: <abc123@example.com>\r\n");
    expect(mime).toContain("List-Unsubscribe: <https://go.example.com/u/t>\r\n");
    expect((await PostalMime.parse(mime)).subject).toBe(message.subject);
    expect(connector.kind).toBe("graph");
  });

  it("sorts send failures into retryable, permanent and unknown", async () => {
    const send = async (handler: Parameters<typeof scripted>[0], credentials = freshCredentials()) => {
      const { connector, calls } = graph(handler, credentials);
      return { result: await connector.send(message), calls };
    };
    expect(kindOf((await send(() => graphError(429, "TooManyRequests"))).result)).toBe("retryable");
    expect(kindOf((await send(() => graphError(403, "ApplicationThrottled"))).result)).toBe("retryable");
    expect(kindOf((await send(() => graphError(403, "ErrorSendAsDenied"))).result)).toBe("permanent");
    const badMime = (await send(() => graphError(400, "ErrorMimeContentInvalidBase64String"))).result;
    expect(kindOf(badMime)).toBe("permanent");
    expect(!badMime.ok && badMime.error).toContain("ErrorMimeContentInvalidBase64String");
    expect(kindOf((await send(() => graphError(503, "ServiceUnavailable"))).result)).toBe("unknown");
    expect(kindOf((await send(dropped)).result)).toBe("unknown");

    const twice = await send((call) => (call.url === MS_TOKEN ? json(200, { access_token: "access-new", refresh_token: "refresh-rotated", expires_in: 3600 }) : graphError(401, "InvalidAuthenticationToken")));
    expect(kindOf(twice.result)).toBe("permanent");

    const revoked = await send((call) => (call.url === MS_TOKEN ? json(400, { error: "invalid_grant", error_description: "AADSTS70000: revoked" }) : accepted()), { refreshToken: "refresh-token-fake" });
    expect(kindOf(revoked.result)).toBe("permanent");
    expect(revoked.calls.map((c) => c.url)).toEqual([MS_TOKEN]);

    const injected = graph(accepted);
    expect(kindOf(await injected.connector.send({ ...message, headers: { "X-Test": "a\r\nBcc: x@else.test" } }))).toBe("permanent");
    expect(injected.calls).toHaveLength(0);
  });

  it("refreshes after a 401, sends again and saves the rotated refresh token", async () => {
    const saved: OAuthCredentials[] = [];
    const { connector, calls } = graph(
      (call) => {
        if (call.url === MS_TOKEN) return json(200, { access_token: "access-new", refresh_token: "refresh-rotated", expires_in: 3600 });
        return call.headers.get("authorization") === "Bearer access-new" ? accepted() : graphError(401, "InvalidAuthenticationToken");
      },
      freshCredentials(),
      { saved },
    );
    expect((await connector.send(message)).ok).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([`${GRAPH}/me/sendMail`, MS_TOKEN, `${GRAPH}/me/sendMail`]);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ refreshToken: "refresh-rotated", accessToken: "access-new" });
  });

  it("walks Inbox and Junk to their delta links on the first call, returning nothing", async () => {
    const { connector, calls } = graph(
      (call) => {
        if (call.url.endsWith("$skiptoken=inbox-page-2")) return json(200, { value: [], "@odata.deltaLink": `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-1` });
        if (call.url.includes("/mailFolders/inbox/messages/delta?changeType=created")) {
          // Old mail on the first page (as if Graph ignored the date filter): it must not be reported.
          return json(200, { value: [{ id: "old-1" }], "@odata.nextLink": `${GRAPH}/me/mailFolders/inbox/messages/delta?$skiptoken=inbox-page-2` });
        }
        if (call.url.includes("/mailFolders/junkemail/messages/delta?changeType=created")) return json(200, { value: [], "@odata.deltaLink": `${GRAPH}/me/mailFolders/junkemail/messages/delta?$deltatoken=junk-1` });
        throw new Error(`unexpected request ${call.url}`);
      },
      freshCredentials(),
      { now: () => Date.parse("2026-11-26T09:05:00.123Z") },
    );
    const result = await connector.fetchInbound(null);
    expect(result.messages).toEqual([]);
    expect(JSON.parse(result.cursor!)).toEqual({
      v: 1,
      inbox: { url: `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-1`, priming: false },
      junk: { url: `${GRAPH}/me/mailFolders/junkemail/messages/delta?$deltatoken=junk-1`, priming: false },
    });
    expect(calls).toHaveLength(3);
    const first = new URL(calls[0]!.url);
    expect(first.pathname).toBe("/v1.0/me/mailFolders/inbox/messages/delta");
    expect(first.searchParams.get("changeType")).toBe("created");
    expect(first.searchParams.get("$filter")).toBe("receivedDateTime ge 2026-11-26T09:05:00Z");
    expect(first.searchParams.get("$select")).toContain("internetMessageId");
    expect(calls[0]!.headers.get("prefer")).toContain('IdType="ImmutableId"');
  });

  it("pauses a very long first walk and continues it on the next call, still returning nothing", async () => {
    let page = 0;
    const handler = (call: Call) => {
      if (call.url.includes("junkemail")) return json(200, { value: [], "@odata.deltaLink": `${GRAPH}/me/mailFolders/junkemail/messages/delta?$deltatoken=junk-1` });
      page += 1;
      return page < 25
        ? json(200, { value: [{ id: `old-${page}` }], "@odata.nextLink": `${GRAPH}/me/mailFolders/inbox/messages/delta?$skiptoken=page-${page + 1}` })
        : json(200, { value: [{ id: "old-last" }], "@odata.deltaLink": `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-1` });
    };
    const { connector, calls } = graph(handler);
    const first = await connector.fetchInbound(null);
    expect(first.messages).toEqual([]);
    expect(JSON.parse(first.cursor!).inbox).toEqual({ url: `${GRAPH}/me/mailFolders/inbox/messages/delta?$skiptoken=page-21`, priming: true });
    const second = await connector.fetchInbound(first.cursor);
    expect(second.messages).toEqual([]);
    expect(JSON.parse(second.cursor!).inbox).toEqual({ url: `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-1`, priming: false });
    expect(calls.some((c) => c.url.includes("/$value"))).toBe(false);
  });

  it("returns new mail from both folders with the raw source and advances the cursor", async () => {
    const inboxLink = `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-1`;
    const junkLink = `${GRAPH}/me/mailFolders/junkemail/messages/delta?$deltatoken=junk-1`;
    const { connector, calls } = graph((call) => {
      if (call.url === inboxLink) {
        return json(200, {
          value: [
            { id: "AAA=", conversationId: "conv-1", internetMessageId: "<reply-1@mail.business.test>", receivedDateTime: "2026-11-24T10:00:05Z" },
            { id: "removed-1", "@removed": { reason: "deleted" } },
            { id: "gone-1" },
          ],
          "@odata.deltaLink": `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-2`,
        });
      }
      if (call.url === junkLink) {
        return json(200, { value: [{ id: "BBB/1", conversationId: "conv-2", receivedDateTime: "2026-11-24T11:00:00Z" }], "@odata.deltaLink": `${GRAPH}/me/mailFolders/junkemail/messages/delta?$deltatoken=junk-2` });
      }
      if (call.url === `${GRAPH}/me/messages/gone-1/$value`) return graphError(404, "ErrorItemNotFound");
      if (call.url.endsWith("/$value")) return new Response(REPLY, { status: 200, headers: { "content-type": "text/plain" } });
      throw new Error(`unexpected request ${call.url}`);
    });

    const result = await connector.fetchInbound(cursorOf(inboxLink, junkLink));
    expect(result.messages.map((m) => [m.providerId, m.folder, m.providerThreadId])).toEqual([
      ["AAA=", "inbox", "conv-1"],
      ["BBB/1", "spam", "conv-2"],
    ]);
    expect(result.messages[0]).toMatchObject({
      messageId: "<reply-1@mail.business.test>",
      inReplyTo: "<abc123@example.com>",
      from: { address: "jo@business.test", name: "Jo Owner" },
      receivedAt: Date.parse("2026-11-24T10:00:05Z"),
    });
    expect(decodeText(result.messages[0]!.raw!)).toBe(REPLY);
    expect(JSON.parse(result.cursor!)).toMatchObject({ inbox: { url: expect.stringContaining("inbox-2"), priming: false }, junk: { url: expect.stringContaining("junk-2"), priming: false } });
    // Ids are escaped in the path; removed entries are never downloaded.
    expect(calls.map((c) => c.url)).toContain(`${GRAPH}/me/messages/AAA%3D/$value`);
    expect(calls.map((c) => c.url)).toContain(`${GRAPH}/me/messages/BBB%2F1/$value`);
    expect(calls.some((c) => c.url.includes("removed-1"))).toBe(false);
  });

  it("stops at the message limit and keeps the next link for the following call", async () => {
    const inboxLink = `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-1`;
    const junkLink = `${GRAPH}/me/mailFolders/junkemail/messages/delta?$deltatoken=junk-1`;
    const nextLink = `${GRAPH}/me/mailFolders/inbox/messages/delta?$skiptoken=more`;
    const { connector, calls } = graph(
      (call) => {
        if (call.url === inboxLink) return json(200, { value: [{ id: "one" }], "@odata.nextLink": nextLink });
        if (call.url.endsWith("/$value")) return new Response(REPLY, { status: 200 });
        throw new Error(`unexpected request ${call.url}`);
      },
      freshCredentials(),
      { maxMessages: 1 },
    );
    const result = await connector.fetchInbound(cursorOf(inboxLink, junkLink));
    expect(result.messages.map((m) => m.providerId)).toEqual(["one"]);
    expect(JSON.parse(result.cursor!)).toEqual({ v: 1, inbox: { url: nextLink, priming: false }, junk: { url: junkLink, priming: false } });
    expect(calls[0]!.headers.get("prefer")).toContain("odata.maxpagesize=1");
    // Junk is left for the next call: the budget is spent.
    expect(calls.some((c) => c.url === junkLink)).toBe(false);
  });

  it("starts a new round when a delta token has expired, and never follows a link outside Graph", async () => {
    const stale = `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=stale`;
    const { connector, calls } = graph((call) => {
      if (call.url === stale) return graphError(410, "SyncStateNotFound");
      if (call.url.includes("/mailFolders/inbox/messages/delta?changeType=created")) return json(200, { value: [], "@odata.deltaLink": `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=fresh` });
      if (call.url.includes("/mailFolders/junkemail/messages/delta?changeType=created")) return json(200, { value: [], "@odata.deltaLink": `${GRAPH}/me/mailFolders/junkemail/messages/delta?$deltatoken=junk-fresh` });
      throw new Error(`unexpected request ${call.url}`);
    });
    const result = await connector.fetchInbound(cursorOf(stale, "https://evil.example.net/steal-the-token"));
    expect(result.messages).toEqual([]);
    expect(JSON.parse(result.cursor!)).toMatchObject({ inbox: { url: expect.stringContaining("fresh") }, junk: { url: expect.stringContaining("junk-fresh") } });
    expect(calls.every((c) => c.url.startsWith(GRAPH))).toBe(true);

    // A cursor that is not JSON at all is treated like a first call.
    const garbled = graph((call) => json(200, { value: [], "@odata.deltaLink": `${call.url.split("?")[0]}?$deltatoken=x` }));
    expect((await garbled.connector.fetchInbound("not json")).messages).toEqual([]);
    expect(garbled.calls).toHaveLength(2);
  });

  it("throws when Graph cannot be read, so the caller keeps its cursor", async () => {
    const link = `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-1`;
    await expect(graph(() => graphError(503, "ServiceUnavailable")).connector.fetchInbound(cursorOf(link, link))).rejects.toThrow(/delta query on inbox failed \(503\)/);
  });

  it("checks health against /me and the Inbox folder", async () => {
    const healthy = graph(() => json(200, { id: "x" }));
    expect(await healthy.connector.healthCheck()).toEqual({ ok: true });
    expect(healthy.calls.map((c) => c.url)).toEqual([`${GRAPH}/me?$select=id`, `${GRAPH}/me/mailFolders/inbox?$select=id`]);

    const refused = await graph((call) => (call.url === MS_TOKEN ? json(200, { access_token: "n", expires_in: 3600 }) : graphError(401, "InvalidAuthenticationToken"))).connector.healthCheck();
    expect(refused).toMatchObject({ ok: false, needsReconnect: true });
    const revoked = await graph(() => json(400, { error: "invalid_grant" }), { refreshToken: "refresh-token-fake" }).connector.healthCheck();
    expect(revoked).toMatchObject({ ok: false, needsReconnect: true });
    const noMailScope = await graph((call) => (call.url.includes("mailFolders") ? graphError(403, "ErrorAccessDenied") : json(200, { id: "x" }))).connector.healthCheck();
    expect(noMailScope).toMatchObject({ ok: false, needsReconnect: true });
    expect(await graph(dropped).connector.healthCheck()).toMatchObject({ ok: false, needsReconnect: false });
    expect(await graph(() => graphError(503, "ServiceUnavailable")).connector.healthCheck()).toMatchObject({ ok: false, needsReconnect: false });
  });

  it("moves a message to the Inbox and marks it read", async () => {
    const { connector, calls } = graph(() => json(200, { id: "AAA=" }));
    await connector.moveToInbox("AAA=");
    await connector.markRead("AAA=");
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ["POST", `${GRAPH}/me/messages/AAA%3D/move`, '{"destinationId":"inbox"}'],
      ["PATCH", `${GRAPH}/me/messages/AAA%3D`, '{"isRead":true}'],
    ]);
    expect(calls[0]!.headers.get("prefer")).toBe('IdType="ImmutableId"');
    await expect(graph(() => graphError(404, "ErrorItemNotFound")).connector.moveToInbox("gone")).rejects.toThrow(/ErrorItemNotFound/);
  });

  it("looks a Message-ID up in Sent Items by internetMessageId", async () => {
    const found = graph(() => json(200, { value: [{ id: "sent-1" }] }));
    expect(await found.connector.findSent("<it's+odd&id@example.com>")).toBe(true);
    const url = new URL(found.calls[0]!.url);
    expect(url.pathname).toBe("/v1.0/me/mailFolders/sentitems/messages");
    expect(url.searchParams.get("$filter")).toBe("internetMessageId eq '<it''s+odd&id@example.com>'");
    expect(url.searchParams.get("$top")).toBe("1");

    expect(await graph(() => json(200, { value: [] })).connector.findSent("<abc123@example.com>")).toBe(false);
    expect(await graph(() => graphError(503, "ServiceUnavailable")).connector.findSent("<abc123@example.com>")).toBeNull();
    expect(await graph(dropped).connector.findSent("<abc123@example.com>")).toBeNull();
  });
});

// ---------------------------------------------------------------------------

const SMTP_IMAP: SmtpImapCredentials = {
  smtpHost: "smtp.mailhost.test",
  smtpPort: 465,
  smtpSecure: "tls",
  imapHost: "imap.mailhost.test",
  imapPort: 993,
  username: "hello@example.com",
  password: "app-password-fake",
};

type FakeMessage = { uid: number; source: Uint8Array; seen?: boolean };
type FakeFolder = { path: string; specialUse?: string; uidValidity: string; uidNext: number; messages: FakeMessage[] };

/** An in-memory mailbox behind the ImapSession interface. */
function fakeMailbox(folders: FakeFolder[]) {
  const log = { sessions: 0, logouts: 0, configs: [] as ImapConfig[], fetches: [] as [path: string, afterUid: number, limit: number][] };
  const folder = (path: string) => {
    const found = folders.find((f) => f.path === path);
    if (!found) throw new Error(`no such folder: ${path}`);
    return found;
  };
  const imapSession = async (config: ImapConfig): Promise<ImapSession> => {
    log.sessions += 1;
    log.configs.push(config);
    return {
      listFolders: async () => folders.map((f) => ({ path: f.path, specialUse: f.specialUse })),
      status: async (path) => ({ uidValidity: folder(path).uidValidity, uidNext: folder(path).uidNext }),
      fetchAfter: async (path, afterUid, limit) => {
        log.fetches.push([path, afterUid, limit]);
        const all = folder(path).messages;
        const newer = all.filter((m) => m.uid > afterUid).slice(0, limit);
        // Like a real server answering "UID FETCH n:*": the newest message always comes back.
        const newest = all[all.length - 1];
        return newer.length || !newest ? newer.map((m) => ({ uid: m.uid, source: m.source, internalDate: 1_000 + m.uid })) : [{ uid: newest.uid, source: newest.source }];
      },
      searchMessageId: async (path, messageId) => folder(path).messages.filter((m) => decodeText(m.source).includes(`Message-ID: ${messageId}`)).map((m) => m.uid),
      move: async (path, uid, destination) => {
        const from = folder(path);
        const index = from.messages.findIndex((m) => m.uid === uid);
        if (index < 0) throw new Error("no such message");
        const [moved] = from.messages.splice(index, 1);
        const to = folder(destination);
        to.messages.push({ ...moved!, uid: to.uidNext });
        to.uidNext += 1;
      },
      markSeen: async (path, uid) => {
        const found = folder(path).messages.find((m) => m.uid === uid);
        if (!found) throw new Error("no such message");
        found.seen = true;
      },
      logout: async () => {
        log.logouts += 1;
      },
    };
  };
  return { imapSession, log, folder };
}

const mail = (uid: number): FakeMessage => ({ uid, source: REPLY_BYTES });

describe("SMTP/IMAP connector", () => {
  const smtpCalls: { config: SmtpConfig; mime: string; envelope: SmtpEnvelope; message: OutboundMessage }[] = [];
  const recordingSmtp: SmtpImapOptions["smtpSend"] = async (config, mime, envelope, sent) => {
    smtpCalls.push({ config, mime, envelope, message: sent });
  };
  const noImap: SmtpImapOptions["imapSession"] = async () => {
    throw new Error("IMAP is not used in this test");
  };

  it("hands the transport the finished message and the envelope", async () => {
    smtpCalls.length = 0;
    const connector = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: noImap });
    const outbound = { ...message, inReplyTo: "<first@example.com>", providerThreadId: "kept", headers: { "List-Unsubscribe": "<https://go.example.com/u/t>" } };
    expect(await connector.send(outbound)).toEqual({ ok: true, providerId: "<abc123@example.com>", providerThreadId: "kept" });
    expect(smtpCalls).toHaveLength(1);
    const call = smtpCalls[0]!;
    expect(call.config).toEqual({ host: "smtp.mailhost.test", port: 465, secure: "tls", username: "hello@example.com", password: "app-password-fake" });
    expect(call.envelope).toEqual({ from: "hello@example.com", to: ["owner@business.test"] });
    expect(call.mime).toContain("Message-ID: <abc123@example.com>\r\n");
    expect(call.mime).toContain("In-Reply-To: <first@example.com>\r\n");
    expect(call.mime).toContain("List-Unsubscribe: <https://go.example.com/u/t>\r\n");
    expect(call.message).toBe(outbound);
    expect(connector.kind).toBe("smtp_imap");
  });

  it("sorts transport failures into retryable, permanent and unknown", async () => {
    const send = (failure: unknown) =>
      createSmtpImapConnector(SMTP_IMAP, {
        smtpSend: async () => {
          throw failure;
        },
        imapSession: noImap,
      }).send(message);

    expect(kindOf(await send(new MailTransportError("Socket timeout!", "connect")))).toBe("retryable");
    expect(kindOf(await send(new MailTransportError("535 5.7.8 Authentication failed", "auth", 535)))).toBe("permanent");
    expect(kindOf(await send(new MailTransportError("454 4.7.0 Temporary authentication failure", "auth", 454)))).toBe("retryable");
    const refused = await send(new MailTransportError("Invalid RCPT TO: <owner@business.test> 550 5.1.1 User unknown", "rejected", 550));
    expect(kindOf(refused)).toBe("permanent");
    expect(!refused.ok && refused.error).toContain("550 5.1.1");
    expect(kindOf(await send(new MailTransportError("451 4.7.1 Try again later", "rejected", 451)))).toBe("retryable");
    expect(kindOf(await send(new MailTransportError("Timeout while waiting for smtp server response", "unknown")))).toBe("unknown");
    // Anything the transport did not classify could have happened after the message went out.
    expect(kindOf(await send(new Error("socket hang up")))).toBe("unknown");
    expect(kindOf(await send("boom"))).toBe("unknown");
  });

  it("refuses a header injection without opening a connection", async () => {
    smtpCalls.length = 0;
    const connector = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: noImap });
    expect(kindOf(await connector.send({ ...message, subject: "Hi\r\nBcc: someone@else.test" }))).toBe("permanent");
    expect(smtpCalls).toHaveLength(0);
  });

  it("records the highest UID of INBOX and Junk on the first call, returning nothing", async () => {
    const box = fakeMailbox([
      { path: "INBOX", uidValidity: "1700000000", uidNext: 42, messages: [mail(40), mail(41)] },
      { path: "Junk", specialUse: "\\Junk", uidValidity: "1700000001", uidNext: 8, messages: [mail(7)] },
      { path: "Sent", specialUse: "\\Sent", uidValidity: "1700000002", uidNext: 3, messages: [] },
    ]);
    const connector = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: box.imapSession });
    expect(await connector.fetchInbound(null)).toEqual({ messages: [], cursor: "1700000000:41|1700000001:7" });
    expect(box.log).toMatchObject({ sessions: 1, logouts: 1, fetches: [] });
    expect(box.log.configs[0]).toEqual({ host: "imap.mailhost.test", port: 993, secure: true, username: "hello@example.com", password: "app-password-fake" });
  });

  it("uses a single-part cursor when the mailbox has no Junk folder, and an empty folder starts at 0", async () => {
    const box = fakeMailbox([{ path: "INBOX", uidValidity: "9", uidNext: 1, messages: [] }]);
    const connector = createSmtpImapConnector({ ...SMTP_IMAP, imapPort: 143 }, { smtpSend: recordingSmtp, imapSession: box.imapSession });
    expect(await connector.fetchInbound(null)).toEqual({ messages: [], cursor: "9:0" });
    // Port 143 is the cleartext port: the transport is told to require STARTTLS.
    expect(box.log.configs[0]!.secure).toBe(false);
  });

  it("returns what arrived after the cursor from INBOX and Junk, and logs out every time", async () => {
    const box = fakeMailbox([
      { path: "INBOX", uidValidity: "1700000000", uidNext: 44, messages: [mail(40), mail(41), mail(42), mail(43)] },
      { path: "[Gmail]/Spam", uidValidity: "1700000001", uidNext: 9, messages: [mail(7), mail(8)] },
    ]);
    const connector = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: box.imapSession });
    const result = await connector.fetchInbound("1700000000:41|1700000001:7");
    expect(result.cursor).toBe("1700000000:43|1700000001:8");
    expect(result.messages.map((m) => [m.providerId, m.folder, m.receivedAt])).toEqual([
      ["1700000000:42:INBOX", "inbox", 1042],
      ["1700000000:43:INBOX", "inbox", 1043],
      ["1700000001:8:[Gmail]/Spam", "spam", 1008],
    ]);
    expect(result.messages[0]).toMatchObject({ messageId: "<reply-1@mail.business.test>", inReplyTo: "<abc123@example.com>", from: { address: "jo@business.test" } });
    expect(decodeText(result.messages[0]!.raw!)).toBe(REPLY);
    expect(box.log).toMatchObject({ sessions: 1, logouts: 1 });

    // Nothing new: same cursor, no download at all.
    box.log.fetches.length = 0;
    expect(await connector.fetchInbound(result.cursor)).toEqual({ messages: [], cursor: result.cursor });
    expect(box.log.fetches).toEqual([]);
    expect(box.log).toMatchObject({ sessions: 2, logouts: 2 });
  });

  it("ignores the newest message a server always returns for n:*", async () => {
    // uidNext says 45, but 44 was deleted before the fetch: the server answers with message 43 again.
    const box = fakeMailbox([{ path: "INBOX", uidValidity: "5", uidNext: 45, messages: [mail(43)] }]);
    const connector = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: box.imapSession });
    expect(await connector.fetchInbound("5:43")).toEqual({ messages: [], cursor: "5:44" });
  });

  it("starts over without replaying old mail when UIDVALIDITY changed or the cursor is unreadable", async () => {
    const folders = (): FakeFolder[] => [{ path: "INBOX", uidValidity: "777", uidNext: 4, messages: [mail(1), mail(2), mail(3)] }];
    for (const cursor of ["1700000000:41", "garbage", "777:x"]) {
      const box = fakeMailbox(folders());
      const connector = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: box.imapSession });
      expect(await connector.fetchInbound(cursor), cursor).toEqual({ messages: [], cursor: "777:3" });
    }
  });

  it("shares one message limit between the folders and resumes where it stopped", async () => {
    const box = fakeMailbox([
      { path: "INBOX", uidValidity: "1", uidNext: 6, messages: [mail(1), mail(2), mail(3), mail(4), mail(5)] },
      { path: "Spam", uidValidity: "2", uidNext: 3, messages: [mail(1), mail(2)] },
    ]);
    const connector = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: box.imapSession, maxMessages: 3 });
    const first = await connector.fetchInbound("1:0|2:0");
    expect(first.messages.map((m) => m.providerId)).toEqual(["1:1:INBOX", "1:2:INBOX", "1:3:INBOX"]);
    expect(first.cursor).toBe("1:3|2:0");
    const second = await connector.fetchInbound(first.cursor);
    expect(second.messages.map((m) => m.providerId)).toEqual(["1:4:INBOX", "1:5:INBOX", "2:1:Spam"]);
    expect(second.cursor).toBe("1:5|2:1");
    const third = await connector.fetchInbound(second.cursor);
    expect(third.messages.map((m) => m.providerId)).toEqual(["2:2:Spam"]);
    expect(third.cursor).toBe("1:5|2:2");
  });

  it("finds the Junk and Sent folders by SPECIAL-USE first, then by name", () => {
    const paths = (list: { path: string; specialUse?: string }[], kind: "junk" | "sent") => findSpecialFolder(list, kind)?.path;
    expect(paths([{ path: "INBOX" }, { path: "Spam" }, { path: "Bulk", specialUse: "\\Junk" }], "junk")).toBe("Bulk");
    expect(paths([{ path: "INBOX" }, { path: "[Gmail]/Spam" }], "junk")).toBe("[Gmail]/Spam");
    expect(paths([{ path: "INBOX" }, { path: "INBOX.Junk" }], "junk")).toBe("INBOX.Junk");
    expect(paths([{ path: "INBOX" }, { path: "Junk E-mail" }], "junk")).toBe("Junk E-mail");
    expect(paths([{ path: "INBOX" }, { path: "Archive" }], "junk")).toBeUndefined();
    expect(paths([{ path: "INBOX" }, { path: "Sent Items" }], "sent")).toBe("Sent Items");
    expect(paths([{ path: "INBOX" }, { path: "[Gmail]/Sent Mail", specialUse: "\\Sent" }, { path: "Sent" }], "sent")).toBe("[Gmail]/Sent Mail");
    expect(paths([{ path: "INBOX" }, { path: "Presents" }], "sent")).toBeUndefined();
  });

  it("logs out even when reading the mailbox fails", async () => {
    const box = fakeMailbox([{ path: "INBOX", uidValidity: "1", uidNext: 2, messages: [mail(1)] }]);
    const failing: SmtpImapOptions["imapSession"] = async (config) => ({
      ...(await box.imapSession(config)),
      status: async () => {
        throw new Error("connection lost");
      },
    });
    const connector = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: failing });
    await expect(connector.fetchInbound("1:0")).rejects.toThrow("connection lost");
    expect(box.log).toMatchObject({ sessions: 1, logouts: 1 });
  });

  it("marks a spam message read and moves it to the Inbox", async () => {
    const box = fakeMailbox([
      { path: "INBOX", uidValidity: "1", uidNext: 10, messages: [] },
      { path: "Junk", uidValidity: "2", uidNext: 6, messages: [mail(5)] },
    ]);
    const connector = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: box.imapSession });
    await connector.markRead("2:5:Junk");
    expect(box.folder("Junk").messages[0]!.seen).toBe(true);
    await connector.moveToInbox("2:5:Junk");
    expect(box.folder("Junk").messages).toHaveLength(0);
    expect(box.folder("INBOX").messages.map((m) => m.uid)).toEqual([10]);
    expect(box.log).toMatchObject({ sessions: 2, logouts: 2 });

    // Already in the Inbox: nothing to do, no connection.
    await connector.moveToInbox("1:10:INBOX");
    expect(box.log.sessions).toBe(2);
    // An id from before the folder was renumbered, or not from this connector at all.
    await expect(connector.markRead("999:5:Junk")).rejects.toThrow(/renumbered/);
    await expect(connector.moveToInbox("gmail-style-id")).rejects.toThrow();
    expect(box.log.sessions).toBe(box.log.logouts);
  });

  it("only says a message was not sent when the server keeps a copy of everything sent", async () => {
    const sentCopy: FakeMessage = { uid: 1, source: new TextEncoder().encode("Message-ID: <abc123@example.com>\r\n\r\nbody") };
    const withSent = () => fakeMailbox([{ path: "INBOX", uidValidity: "1", uidNext: 1, messages: [] }, { path: "Sent", specialUse: "\\Sent", uidValidity: "3", uidNext: 2, messages: [sentCopy] }]);

    const generic = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: withSent().imapSession });
    expect(await generic.findSent("<abc123@example.com>")).toBe(true);
    // A plain SMTP host files nothing in Sent, so a missing copy proves nothing.
    expect(await generic.findSent("<never-sent@example.com>")).toBeNull();

    const google = createSmtpImapConnector({ ...SMTP_IMAP, smtpHost: "smtp.gmail.com" }, { smtpSend: recordingSmtp, imapSession: withSent().imapSession });
    expect(await google.findSent("<never-sent@example.com>")).toBe(false);
    const declared = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: withSent().imapSession, sentCopies: true });
    expect(await declared.findSent("<never-sent@example.com>")).toBe(false);

    const noSentFolder = fakeMailbox([{ path: "INBOX", uidValidity: "1", uidNext: 1, messages: [] }]);
    expect(await createSmtpImapConnector({ ...SMTP_IMAP, smtpHost: "smtp.gmail.com" }, { smtpSend: recordingSmtp, imapSession: noSentFolder.imapSession }).findSent("<abc123@example.com>")).toBeNull();
    expect(await createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: noImap, sentCopies: true }).findSent("<abc123@example.com>")).toBeNull();
  });

  it("checks IMAP, then SMTP, and asks for new credentials only when a login is refused", async () => {
    const box = () => fakeMailbox([{ path: "INBOX", uidValidity: "1", uidNext: 1, messages: [] }]);
    const verified: SmtpConfig[] = [];
    const healthy = box();
    const ok = createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: healthy.imapSession, smtpVerify: async (config) => void verified.push(config) });
    expect(await ok.healthCheck()).toEqual({ ok: true });
    expect(verified).toHaveLength(1);
    expect(healthy.log).toMatchObject({ sessions: 1, logouts: 1 });
    expect(await createSmtpImapConnector(SMTP_IMAP, { smtpSend: recordingSmtp, imapSession: box().imapSession }).healthCheck()).toEqual({ ok: true });

    const imapFails = (failure: Error) =>
      createSmtpImapConnector(SMTP_IMAP, {
        smtpSend: recordingSmtp,
        imapSession: async () => {
          throw failure;
        },
      }).healthCheck();
    expect(await imapFails(new MailTransportError("Invalid credentials", "auth"))).toMatchObject({ ok: false, needsReconnect: true });
    expect(await imapFails(new MailTransportError("connect timed out", "connect"))).toMatchObject({ ok: false, needsReconnect: false });

    const smtpFails = (failure: Error) =>
      createSmtpImapConnector(SMTP_IMAP, {
        smtpSend: recordingSmtp,
        imapSession: box().imapSession,
        smtpVerify: async () => {
          throw failure;
        },
      }).healthCheck();
    expect(await smtpFails(new MailTransportError("535 Authentication failed", "auth", 535))).toMatchObject({ ok: false, needsReconnect: true });
    expect(await smtpFails(new MailTransportError("Socket timeout!", "connect"))).toMatchObject({ ok: false, needsReconnect: false });
  });

  it("loads the Workers transports (imapflow, worker-mailer, cloudflare:sockets) inside workerd", async ({ skip }) => {
    // Proves the modules resolve and evaluate in the Workers runtime. No connection is opened.
    const loaded = await import("../src/worker/smtp-imap-transport").catch((err: unknown) => err);
    if (loaded instanceof Error && /No such module/.test(loaded.message)) {
      // The test pool cannot follow imapflow's CommonJS dependencies (pino and
      // others) unless Vite pre-bundles them. Until vitest.config.ts has
      //   test.deps.optimizer.ssr = { enabled: true, include: ["imapflow"],
      //     rolldownOptions: { external: [/^node:/, ...builtinModules] } }
      // this check cannot run. `wrangler deploy` bundles them without help.
      skip("imapflow is not pre-bundled for the test pool; see the note in this test");
    }
    if (loaded instanceof Error) throw loaded;
    const transports = (loaded as typeof import("../src/worker/smtp-imap-transport")).workerSmtpImapTransports;
    expect(typeof transports.smtpSend).toBe("function");
    expect(typeof transports.smtpVerify).toBe("function");
    expect(typeof transports.imapSession).toBe("function");
    // A bad header is refused before any socket is opened.
    await expect(
      transports.smtpSend({ host: "smtp.mailhost.test", port: 465, secure: "tls", username: "u", password: "p" }, "", { from: "hello@example.com", to: ["owner@business.test"] }, { ...message, subject: "Hi\r\nBcc: x@else.test" }),
    ).rejects.toThrow(/line break/);
  });
});

// ---------------------------------------------------------------------------

describe("OAuth route", () => {
  const USER = { id: "user_oauth_test" };
  const ORIGIN = "http://localhost:8795";
  const SECRETS = { GOOGLE_CLIENT_ID: "google-client-id-fake", GOOGLE_CLIENT_SECRET: "google-client-secret-fake", MS_CLIENT_ID: "ms-client-id-fake", MS_CLIENT_SECRET: "ms-client-secret-fake" };

  /** The route as index.ts will mount it, with the login middleware replaced by a fixed user. */
  function appWith(handler: Parameters<typeof scripted>[0] = () => json(500, {})) {
    const fake = scripted(handler);
    const app = new Hono<AppContext>();
    app.use("*", async (c, next) => {
      c.set("db", createDb(c.env.DB));
      c.set("user", USER as never);
      await next();
    });
    app.route("/api/oauth", createOAuthRoute(fake.fetch));
    const get = (path: string, bindings: Record<string, unknown> = SECRETS) => app.request(`${ORIGIN}${path}`, { redirect: "manual" }, { ...env, ...bindings });
    return { get, calls: fake.calls };
  }

  /** What the providers answer during a successful callback. */
  const provider = (address: string, tokens: Record<string, unknown> = {}) => (call: Call) => {
    if (call.url.endsWith("/token")) {
      return json(200, { access_token: "access-fake", refresh_token: "refresh-fake", expires_in: 3600, ...tokens });
    }
    if (call.url.includes("userinfo")) return json(200, { email: address });
    if (call.url.includes("graph.microsoft.com")) return json(200, { mail: address, userPrincipalName: "upn@example.test" });
    throw new Error(`unexpected request ${call.url}`);
  };

  const stateFor = (which: "google" | "microsoft", subject = USER.id) => createOAuthState(env.BETTER_AUTH_SECRET, which, { subject });
  const db = () => createDb(env.DB);

  it("answers 503 naming the missing secret", async () => {
    const { get } = appWith();
    const none = await get("/api/oauth/google/start", {});
    expect(none.status).toBe(503);
    const body = await none.json<{ error: string; missing: string[] }>();
    expect(body.missing).toEqual(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]);
    expect(body.error).toContain("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set");

    const half = await get("/api/oauth/microsoft/start", { MS_CLIENT_ID: "ms-client-id-fake" });
    expect(half.status).toBe(503);
    expect((await half.json<{ missing: string[] }>()).missing).toEqual(["MS_CLIENT_SECRET"]);
    expect((await get("/api/oauth/yahoo/start")).status).toBe(404);
  });

  it("redirects to the provider with a state signed for this user", async () => {
    const { get } = appWith();
    const res = await get("/api/oauth/google/start");
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(location.searchParams.get("client_id")).toBe("google-client-id-fake");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/oauth/google/callback`);
    expect(location.toString()).not.toContain("google-client-secret-fake");
    const state = location.searchParams.get("state");
    expect((await verifyOAuthState(env.BETTER_AUTH_SECRET, "google", state, { subject: USER.id })).ok).toBe(true);
    expect((await verifyOAuthState(env.BETTER_AUTH_SECRET, "google", state, { subject: "someone-else" })).ok).toBe(false);

    const microsoft = await get("/api/oauth/microsoft/start");
    const msLocation = new URL(microsoft.headers.get("location")!);
    expect(msLocation.origin + msLocation.pathname).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    expect(msLocation.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/oauth/microsoft/callback`);
  });

  it("creates a paused Gmail inbox with sealed credentials and an audit entry", async () => {
    const address = "oauth-google-inbox@example.test";
    const { get, calls } = appWith(provider("OAuth-Google-Inbox@Example.test", { scope: "openid https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send" }));
    const res = await get(`/api/oauth/google/callback?code=code-fake&state=${encodeURIComponent(await stateFor("google"))}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/inboxes?connected=${encodeURIComponent(address)}`);

    const exchange = Object.fromEntries(new URLSearchParams(calls[0]!.body));
    expect(calls[0]!.url).toBe("https://oauth2.googleapis.com/token");
    expect(exchange).toMatchObject({ grant_type: "authorization_code", code: "code-fake", redirect_uri: `${ORIGIN}/api/oauth/google/callback`, client_id: "google-client-id-fake" });

    const mailbox = (await getMailboxByAddress(db(), address))!;
    expect(mailbox).toMatchObject({ address, connector: "gmail", status: "paused" });
    // Stored encrypted, never in the clear.
    expect(mailbox.credentials).toMatch(/^v1\./);
    expect(mailbox.credentials).not.toContain("refresh-fake");
    const stored = JSON.parse(await decryptSecret(env.CREDENTIALS_KEY, mailbox.credentials!)) as OAuthCredentials;
    expect(stored).toMatchObject({ refreshToken: "refresh-fake", accessToken: "access-fake" });
    expect(stored.expiresAt).toBeGreaterThan(Date.now());

    const entry = (await listAudit(db(), 20)).find((row) => row.entityId === mailbox.id);
    expect(entry).toMatchObject({ actor: `user:${USER.id}`, action: "mailbox.oauth_connect", entity: "mailbox" });
    expect(JSON.stringify(entry)).not.toContain("refresh-fake");
  });

  it("replaces the credentials of an inbox that is connected again, and never switches it on", async () => {
    const address = "oauth-google-inbox@example.test";
    const before = (await getMailboxByAddress(db(), address))!;
    await updateMailbox(db(), before.id, { status: "error", statusReason: "The connection was refused. Re-enter the credentials.", lastError: "invalid_grant" });

    const { get } = appWith(provider(address, { refresh_token: "refresh-second" }));
    const res = await get(`/api/oauth/google/callback?code=code-2&state=${encodeURIComponent(await stateFor("google"))}`);
    expect(res.headers.get("location")).toBe(`/inboxes?connected=${encodeURIComponent(address)}`);

    const after = (await getMailboxByAddress(db(), address))!;
    expect(after.id).toBe(before.id);
    expect(after).toMatchObject({ status: "paused", lastError: null });
    expect((JSON.parse(await decryptSecret(env.CREDENTIALS_KEY, after.credentials!)) as OAuthCredentials).refreshToken).toBe("refresh-second");
    expect((await listAudit(db(), 20)).some((row) => row.entityId === before.id && row.action === "mailbox.oauth_reconnect")).toBe(true);
  });

  it("creates a Microsoft inbox from Graph /me", async () => {
    const address = "oauth-microsoft-inbox@example.test";
    const { get, calls } = appWith(provider(address, { scope: "Mail.ReadWrite Mail.Send User.Read" }));
    const res = await get(`/api/oauth/microsoft/callback?code=code-fake&state=${encodeURIComponent(await stateFor("microsoft"))}`);
    expect(res.headers.get("location")).toBe(`/inboxes?connected=${encodeURIComponent(address)}`);
    expect(calls[0]!.url).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/token");
    expect(await getMailboxByAddress(db(), address)).toMatchObject({ connector: "graph", status: "paused" });
  });

  it("ends every failure in a redirect with a short reason and creates nothing", async () => {
    const reasonOf = async (path: string, handler?: Parameters<typeof scripted>[0], bindings?: Record<string, unknown>) => {
      const { get, calls } = appWith(handler);
      const res = await get(path, bindings);
      expect(res.status).toBe(302);
      const location = new URL(res.headers.get("location")!, ORIGIN);
      expect(location.pathname).toBe("/inboxes");
      return { reason: location.searchParams.get("oauth_error"), calls };
    };
    const good = encodeURIComponent(await stateFor("google"));
    const fresh = "oauth-never-created@example.test";

    expect((await reasonOf("/api/oauth/google/callback?error=access_denied")).reason).toBe("denied");
    expect((await reasonOf(`/api/oauth/google/callback?state=${good}`)).reason).toBe("invalid_request");

    // No state, a forged one, one for the other provider, one from another user, an expired one: no token request is made.
    const forged = `${good.slice(0, -4)}AAAA`;
    const otherUser = encodeURIComponent(await stateFor("google", "someone-else"));
    const expired = encodeURIComponent(await createOAuthState(env.BETTER_AUTH_SECRET, "google", { subject: USER.id, now: Date.now() - 3_600_000 }));
    for (const [state, expected] of [["", "bad_state"], [forged, "bad_state"], [encodeURIComponent(await stateFor("microsoft")), "bad_state"], [otherUser, "bad_state"], [expired, "state_expired"]] as const) {
      const { reason, calls } = await reasonOf(`/api/oauth/google/callback?code=code-fake&state=${state}`, provider(fresh));
      expect(reason, state).toBe(expected);
      expect(calls).toHaveLength(0);
    }

    expect((await reasonOf(`/api/oauth/google/callback?code=c&state=${good}`, provider(fresh), {})).reason).toBe("not_configured");
    expect((await reasonOf(`/api/oauth/google/callback?code=c&state=${good}`, () => json(400, { error: "invalid_grant" }))).reason).toBe("exchange_failed");
    expect((await reasonOf(`/api/oauth/google/callback?code=c&state=${good}`, provider(fresh, { refresh_token: undefined }))).reason).toBe("no_refresh_token");
    expect((await reasonOf(`/api/oauth/google/callback?code=c&state=${good}`, provider(fresh, { scope: "openid email https://www.googleapis.com/auth/gmail.send" }))).reason).toBe("missing_permissions");
    expect((await reasonOf(`/api/oauth/google/callback?code=c&state=${good}`, (call) => (call.url.endsWith("/token") ? json(200, { access_token: "a", refresh_token: "r", expires_in: 3600 }) : json(200, {})))).reason).toBe("no_address");
    // The Microsoft inbox's address cannot be taken over by a Gmail connection.
    expect((await reasonOf(`/api/oauth/google/callback?code=c&state=${good}`, provider("oauth-microsoft-inbox@example.test"))).reason).toBe("address_in_use");

    expect(await getMailboxByAddress(db(), fresh)).toBeNull();
    expect(await getMailboxByAddress(db(), "oauth-microsoft-inbox@example.test")).toMatchObject({ connector: "graph" });
  });
});

describe("inbox sheet (2026-12-01)", () => {
  // Fake values only. Shaped like a seller's sheet: login password and app password side by side.
  const sheet = {
    headers: ["Email Accounts", "Password", "App Passwords"],
    rows: [
      ["Pat@Example.test", "Login123#", "abcd efgh ijkl mnop"],
      ["sam.lee@example.test", "Login456#", "qrstuvwxyzabcdef"],
      ["", "", ""],
      ["no-app@example.test", "Login789#", ""],
      ["pat@example.test", "Login123#", "abcd efgh ijkl mnop"],
      ["not an address", "x", "abcd efgh ijkl mnop"],
    ],
  };

  it("takes the app password column, never the Google login password", () => {
    const { inboxes, problems } = readInboxSheet(sheet);
    expect(inboxes).toEqual([
      { address: "pat@example.test", fromName: "Pat", appPassword: "abcdefghijklmnop" },
      { address: "sam.lee@example.test", fromName: "Sam", appPassword: "qrstuvwxyzabcdef" },
    ]);
    expect(problems).toEqual([
      "Row 5: no-app@example.test has no 16-letter app password.",
      "Row 6: pat@example.test is listed twice.",
      'Row 7: "not an address" is not an email address.',
    ]);
  });

  it("finds the columns by their values when the headers say nothing", () => {
    const { inboxes } = readInboxSheet({ headers: ["a", "b", "c"], rows: [["x@example.test", "Login123#", "abcd efgh ijkl mnop"]] });
    expect(inboxes).toEqual([{ address: "x@example.test", fromName: "X", appPassword: "abcdefghijklmnop" }]);
  });

  it("uses a name column when there is one, and says so when there are no app passwords", () => {
    const named = readInboxSheet({ headers: ["Name", "Email", "App password"], rows: [["Patrick O'Neil", "p@example.test", "abcdefghijklmnop"]] });
    expect(named.inboxes[0]!.fromName).toBe("Patrick O'Neil");
    const none = readInboxSheet({ headers: ["Email", "Password"], rows: [["p@example.test", "Login123#"]] });
    expect(none.inboxes).toEqual([]);
    expect(none.problems[0]).toMatch(/No app passwords found/);
    expect(normalizeAppPassword("ABCD-EFGH")).toBeNull();
    expect(nameFromAddress("o_neil+x@example.test")).toBe("O");
  });
});

describe("switching an inbox off (2026-12-03)", () => {
  it("only a refused sign-in does it; Gmail's passing System Error does not", async () => {
    const { isPermanentInboxProblem } = await import("../src/worker/deliverability");
    const { MailTransportError } = await import("../src/core/connectors/smtp-imap");
    const check = (err: Error) => isPermanentInboxProblem(err, `Could not read new mail: ${err.message}`);
    expect(check(new MailTransportError("Invalid credentials (Failure)", "auth"))).toBe(true);
    expect(check(new MailTransportError("System Error (Failure)", "auth"))).toBe(false);
    expect(check(new MailTransportError("Too many simultaneous connections. (Failure)", "auth"))).toBe(false);
  });
});
