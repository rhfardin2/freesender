/**
 * Gmail / Google Workspace inbox through the Gmail REST API.
 *
 *   send          users.messages.send with a raw RFC 5322 message
 *   fetchInbound  users.history.list from the last historyId, each new message fetched raw
 *   healthCheck   users.getProfile
 *   moveToInbox / markRead   users.messages.modify
 *   findSent      users.messages.list with q=rfc822msgid:… in:sent
 *
 * Needs the gmail.send and gmail.modify scopes (see oauth.ts).
 */
import { base64ToBytes, buildMime, headersOnlyRaw, inboundFromRaw, MAX_INBOUND_BYTES, mimeToBase64Url, readCapped } from "../content/mime";
import { createAuthorizedClient, type ApiAttempt, type OAuthCredentials } from "./oauth";
import type { Connector, FetchResult, HealthResult, InboundFolder, InboundMessage, OutboundMessage, SendResult } from "./types";

export type GmailCredentials = OAuthCredentials;

export type GmailOptions = {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
  /** Called with the credentials to store whenever the access token was refreshed. */
  onCredentials?: (next: GmailCredentials) => void | Promise<void>;
  /** Default https://gmail.googleapis.com/gmail/v1/users/me */
  apiBase?: string;
  timeoutMs?: number;
  /**
   * Most messages one fetchInbound call downloads (default 25). Each message
   * is one subrequest, and a Worker invocation only gets so many; the cursor
   * resumes where the call stopped.
   */
  maxMessages?: number;
  now?: () => number;
};

/** A Gmail connector always has the optional mailbox actions. */
export type GmailConnector = Connector & Required<Pick<Connector, "moveToInbox" | "markRead" | "findSent">>;

type GmailError = {
  error?: { code?: number; message?: string; status?: string; errors?: { reason?: string; message?: string }[] };
};
type GmailMessage = { id?: string; threadId?: string; labelIds?: string[]; internalDate?: string; raw?: string };
type HistoryPage = {
  history?: { id?: string; messagesAdded?: { message?: GmailMessage }[] }[];
  nextPageToken?: string;
  historyId?: string;
};

/** 403 reasons that mean "slow down", not "never". */
const RATE_LIMIT_REASONS = /ratelimit|quota|limitexceeded|toomanyrequests|resource_exhausted/i;

/**
 * Gmail labels to the app's folder names. Spam wins, then the category tab,
 * then the plain inbox; anything else (archived, trash, forums) is "other".
 */
export function gmailFolder(labelIds: readonly string[]): InboundFolder {
  const labels = new Set(labelIds);
  if (labels.has("SPAM")) return "spam";
  if (labels.has("CATEGORY_PROMOTIONS")) return "promotions";
  if (labels.has("CATEGORY_SOCIAL")) return "social";
  if (labels.has("CATEGORY_UPDATES")) return "updates";
  if (labels.has("INBOX")) return "inbox";
  return "other";
}

function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createGmailConnector(credentials: GmailCredentials, options: GmailOptions): GmailConnector {
  const api = (options.apiBase ?? "https://gmail.googleapis.com/gmail/v1/users/me").replace(/\/$/, "");
  const maxMessages = Math.max(1, options.maxMessages ?? 25);
  const client = createAuthorizedClient("google", credentials, {
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    fetch: options.fetch,
    onCredentials: options.onCredentials,
    now: options.now,
    timeoutMs: options.timeoutMs,
  });

  const JSON_HEADERS = { "Content-Type": "application/json", accept: "application/json" };

  async function readError(res: Response): Promise<{ reason: string; summary: string }> {
    const json = (await res.json().catch(() => null)) as GmailError | null;
    const reason = json?.error?.errors?.[0]?.reason ?? json?.error?.status ?? "";
    const message = json?.error?.message ?? `Gmail answered ${res.status}`;
    return { reason, summary: [reason, message].filter(Boolean).join(": ").slice(0, 300) };
  }

  /** A read that must succeed: returns the JSON body or throws a short error. */
  async function getJson<T>(what: string, url: string, init?: RequestInit): Promise<T> {
    const res = await client.call(url, init);
    if (!res.ok) throw new Error(`Gmail ${what} failed (${res.status}): ${(await readError(res)).summary}`);
    return (await res.json()) as T;
  }

  async function currentHistoryId(): Promise<string> {
    const profile = await getJson<{ historyId?: string }>("getProfile", `${api}/profile`);
    if (!profile.historyId) throw new Error("Gmail getProfile returned no historyId.");
    return String(profile.historyId);
  }

  async function modify(providerId: string, body: { addLabelIds?: string[]; removeLabelIds?: string[] }): Promise<void> {
    const res = await client.call(`${api}/messages/${encodeURIComponent(providerId)}/modify`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Gmail messages.modify failed (${res.status}): ${(await readError(res)).summary}`);
    await res.body?.cancel().catch(() => {});
  }

  /**
   * The raw message, or null when it no longer exists (deleted between history and fetch).
   * An email over the size limit comes back as its headers only, so it can still stop a sequence.
   */
  async function getRawMessage(id: string): Promise<(Omit<GmailMessage, "raw"> & { bytes: Uint8Array }) | null> {
    const res = await client.call(`${api}/messages/${encodeURIComponent(id)}?format=raw`);
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (!res.ok) throw new Error(`Gmail messages.get failed (${res.status}): ${(await readError(res)).summary}`);
    // The raw source arrives base64url-encoded inside JSON: about 4/3 of its size.
    const body = await readCapped(res, Math.ceil(MAX_INBOUND_BYTES * 1.4) + 65_536);
    if (body) {
      const full = JSON.parse(new TextDecoder().decode(body)) as GmailMessage;
      return full.raw ? { ...full, bytes: base64ToBytes(full.raw) } : null;
    }
    const meta = await client.call(`${api}/messages/${encodeURIComponent(id)}?format=metadata`);
    if (!meta.ok) throw new Error(`Gmail messages.get (metadata) failed (${meta.status}): ${(await readError(meta)).summary}`);
    const m = (await meta.json()) as GmailMessage & { payload?: { headers?: { name: string; value: string }[] } };
    return { ...m, bytes: headersOnlyRaw(m.payload?.headers ?? []) };
  }

  return {
    kind: "gmail",

    async send(message: OutboundMessage): Promise<SendResult> {
      let raw: string;
      try {
        raw = mimeToBase64Url(buildMime(message));
      } catch (err) {
        return { ok: false, kind: "permanent", error: text(err) };
      }

      const post = (threadId?: string): Promise<ApiAttempt> =>
        client.request(`${api}/messages/send`, {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify(threadId ? { raw, threadId } : { raw }),
        });

      let attempt = await post(message.providerThreadId);
      if (attempt.stage === "response" && attempt.response.status === 404 && message.providerThreadId) {
        // The thread is gone from this mailbox (deleted by hand). A 404 means
        // nothing was sent, so send without the thread id: In-Reply-To and
        // References still thread the email for the recipient.
        await attempt.response.body?.cancel().catch(() => {});
        attempt = await post();
      }

      if (attempt.stage === "token") {
        // No access token, so the send request never left.
        return { ok: false, kind: attempt.error.permanent ? "permanent" : "retryable", error: attempt.error.message };
      }
      if (attempt.stage === "network") {
        // The request may or may not have reached Gmail. Never re-send blind.
        return { ok: false, kind: "unknown", error: `No answer from Gmail: ${attempt.error.message}` };
      }

      const res = attempt.response;
      if (res.ok) {
        const sent = (await res.json().catch(() => null)) as GmailMessage | null;
        if (sent?.id) return { ok: true, providerId: sent.id, providerThreadId: sent.threadId };
        // Accepted, but the answer is unreadable: it may well have gone out.
        return { ok: false, kind: "unknown", error: "Gmail accepted the request but returned no message id." };
      }
      const { reason, summary } = await readError(res);
      if (res.status === 429) return { ok: false, kind: "retryable", error: summary };
      if (res.status === 403 && RATE_LIMIT_REASONS.test(reason)) return { ok: false, kind: "retryable", error: summary };
      if (res.status >= 500) return { ok: false, kind: "unknown", error: summary };
      if (res.status === 401) {
        return { ok: false, kind: "permanent", error: `Gmail rejected the access token even after a refresh. Reconnect this inbox. (${summary})` };
      }
      return { ok: false, kind: "permanent", error: summary };
    },

    /**
     * `cursor` is the last historyId. The first call (null) only records where
     * the mailbox is now. Later calls return the messages added since, oldest
     * first, skipping the mailbox's own sent mail and drafts. Throws when
     * Gmail cannot be read; the caller keeps its old cursor and tries again.
     */
    async fetchInbound(cursor: string | null): Promise<FetchResult> {
      if (!cursor) return { messages: [], cursor: await currentHistoryId() };

      const messages: InboundMessage[] = [];
      const seen = new Set<string>();
      let next = cursor;
      let pageToken: string | undefined;

      for (;;) {
        const url = new URL(`${api}/history`);
        url.searchParams.set("startHistoryId", cursor);
        url.searchParams.set("historyTypes", "messageAdded");
        url.searchParams.set("maxResults", "100");
        if (pageToken) url.searchParams.set("pageToken", pageToken);

        const res = await client.call(url.toString());
        if (res.status === 404) {
          // The historyId is too old (Gmail keeps about a week). Start again from now.
          await res.body?.cancel().catch(() => {});
          return { messages: [], cursor: await currentHistoryId() };
        }
        if (!res.ok) throw new Error(`Gmail history.list failed (${res.status}): ${(await readError(res)).summary}`);
        const page = (await res.json()) as HistoryPage;

        for (const record of page.history ?? []) {
          for (const added of record.messagesAdded ?? []) {
            const stub = added.message;
            if (!stub?.id || seen.has(stub.id)) continue;
            seen.add(stub.id);
            if (stub.labelIds?.some((label) => label === "SENT" || label === "DRAFT")) continue;

            const full = await getRawMessage(stub.id);
            if (!full) continue;
            const labels = full.labelIds ?? stub.labelIds ?? [];
            if (labels.includes("SENT") || labels.includes("DRAFT")) continue;

            const received = Number(full.internalDate);
            messages.push(
              await inboundFromRaw(full.bytes, {
                providerId: stub.id,
                providerThreadId: full.threadId ?? stub.threadId,
                receivedAt: Number.isFinite(received) && received > 0 ? received : undefined,
                folder: gmailFolder(labels),
              }),
            );
          }
          // history.list returns records *after* startHistoryId, so the id of a
          // fully handled record is a safe place to resume from.
          if (record.id) next = String(record.id);
          if (messages.length >= maxMessages) return { messages, cursor: next };
        }

        if (!page.nextPageToken) {
          if (page.historyId) next = String(page.historyId);
          return { messages, cursor: next };
        }
        pageToken = page.nextPageToken;
      }
    },

    async healthCheck(): Promise<HealthResult> {
      const attempt = await client.request(`${api}/profile`);
      if (attempt.stage === "token") {
        return { ok: false, needsReconnect: attempt.error.needsReconnect, error: attempt.error.message };
      }
      if (attempt.stage === "network") {
        return { ok: false, needsReconnect: false, error: `Could not reach Gmail: ${attempt.error.message}` };
      }
      const res = attempt.response;
      if (res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: true };
      }
      const { reason, summary } = await readError(res);
      if (res.status === 401) return { ok: false, needsReconnect: true, error: `Gmail rejected the access token. Reconnect this inbox. (${summary})` };
      if (res.status === 403 && !RATE_LIMIT_REASONS.test(reason)) {
        // Usually a permission the owner unticked on the consent screen.
        return { ok: false, needsReconnect: true, error: `Gmail refused access (${summary}). Reconnect this inbox and allow every permission.` };
      }
      return { ok: false, needsReconnect: false, error: summary };
    },

    async moveToInbox(providerId: string): Promise<void> {
      await modify(providerId, { addLabelIds: ["INBOX"], removeLabelIds: ["SPAM"] });
    },

    async markRead(providerId: string): Promise<void> {
      await modify(providerId, { removeLabelIds: ["UNREAD"] });
    },

    /**
     * Looks for the Message-ID in Sent. A message sent seconds ago may not be
     * searchable yet, so callers should wait a little before trusting `false`.
     */
    async findSent(messageId: string): Promise<boolean | null> {
      const bare = messageId.trim().replace(/^<|>$/g, "");
      if (!bare || /\s/.test(bare)) return null;
      try {
        const url = new URL(`${api}/messages`);
        url.searchParams.set("q", `rfc822msgid:${bare} in:sent`);
        url.searchParams.set("maxResults", "1");
        const res = await client.call(url.toString());
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return null;
        }
        const list = (await res.json()) as { messages?: unknown[] };
        return (list.messages?.length ?? 0) > 0;
      } catch {
        return null;
      }
    },
  };
}
