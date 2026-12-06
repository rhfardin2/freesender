/**
 * Outlook.com / Microsoft 365 inbox through Microsoft Graph v1.0.
 *
 *   send          POST /me/sendMail in MIME format (Content-Type: text/plain,
 *                 body = base64 of the whole RFC 5322 message). Graph answers
 *                 202 with an empty body, so there is no provider id: the
 *                 Message-ID header is used instead.
 *   fetchInbound  delta query on the Inbox and Junk Email folders; each new
 *                 message is fetched raw with /me/messages/{id}/$value
 *   healthCheck   GET /me, then the Inbox folder (proves the mail permission)
 *   moveToInbox   POST /me/messages/{id}/move
 *   markRead      PATCH /me/messages/{id}
 *   findSent      Sent Items filtered by internetMessageId
 *
 * Needs the Mail.Send, Mail.ReadWrite, User.Read and offline_access scopes.
 */
import { buildMime, headersOnlyRaw, inboundFromRaw, MAX_INBOUND_BYTES, mimeToBase64, readCapped } from "../content/mime";
import { createAuthorizedClient, type OAuthCredentials } from "./oauth";
import type { Connector, FetchResult, HealthResult, InboundFolder, InboundMessage, OutboundMessage, SendResult } from "./types";

export type GraphCredentials = OAuthCredentials;

export type GraphOptions = {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
  /** Called with the credentials to store after a refresh. Microsoft rotates the refresh token every time. */
  onCredentials?: (next: GraphCredentials) => void | Promise<void>;
  /** Default https://graph.microsoft.com/v1.0 */
  apiBase?: string;
  timeoutMs?: number;
  /** Most messages one fetchInbound call downloads, over both folders (default 25). */
  maxMessages?: number;
  now?: () => number;
};

/** A Graph connector always has the optional mailbox actions. */
export type GraphConnector = Connector & Required<Pick<Connector, "moveToInbox" | "markRead" | "findSent">>;

type GraphError = { error?: { code?: string; message?: string } };
type GraphRecipient = { emailAddress?: { name?: string; address?: string } };
type DeltaEntry = {
  id?: string;
  "@removed"?: unknown;
  conversationId?: string;
  internetMessageId?: string;
  receivedDateTime?: string;
  subject?: string;
  from?: GraphRecipient;
  toRecipients?: GraphRecipient[];
};
type DeltaPage = { value?: DeltaEntry[]; "@odata.nextLink"?: string; "@odata.deltaLink"?: string };

/** Where one folder's delta round stands. */
type FolderState = {
  /** The nextLink or deltaLink to request next. */
  url: string;
  /** True until the first deltaLink is reached; nothing is reported while priming. */
  priming: boolean;
};
type GraphCursor = { v: 1; inbox: FolderState | null; junk: FolderState | null };

const FOLDERS = [
  { key: "inbox", wellKnownName: "inbox", folder: "inbox" },
  { key: "junk", wellKnownName: "junkemail", folder: "spam" },
] as const satisfies readonly { key: "inbox" | "junk"; wellKnownName: string; folder: InboundFolder }[];

const DELTA_SELECT = "id,conversationId,internetMessageId,receivedDateTime,subject,from,toRecipients";
/** Pages walked per call while priming, in case Graph ignores the date filter on a large folder. */
const MAX_PRIMING_PAGES = 20;
/** Error codes Graph uses for throttling and send limits: refused for now, not for good. */
const THROTTLE_CODES = /throttl|toomanyrequests|quota|exceededmessagelimit|serverbusy/i;
/** Error codes that mean a delta token can no longer be used. */
const RESYNC_CODES = /syncstate|resync/i;

function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseCursor(cursor: string | null): GraphCursor {
  const empty: GraphCursor = { v: 1, inbox: null, junk: null };
  if (!cursor) return empty;
  try {
    const parsed = JSON.parse(cursor) as Partial<GraphCursor> | null;
    const state = (value: unknown): FolderState | null => {
      const candidate = value as Partial<FolderState> | null | undefined;
      return candidate && typeof candidate.url === "string" ? { url: candidate.url, priming: candidate.priming === true } : null;
    };
    return { v: 1, inbox: state(parsed?.inbox), junk: state(parsed?.junk) };
  } catch {
    return empty;
  }
}

export function createGraphConnector(credentials: GraphCredentials, options: GraphOptions): GraphConnector {
  const api = (options.apiBase ?? "https://graph.microsoft.com/v1.0").replace(/\/$/, "");
  const apiOrigin = new URL(api).origin;
  const maxMessages = Math.max(1, options.maxMessages ?? 25);
  const now = options.now ?? Date.now;
  const client = createAuthorizedClient("microsoft", credentials, {
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    fetch: options.fetch,
    onCredentials: options.onCredentials,
    now: options.now,
    timeoutMs: options.timeoutMs,
  });

  // Immutable ids survive a move between folders, so an id reported from Junk
  // still works for markRead after moveToInbox.
  const IMMUTABLE = 'IdType="ImmutableId"';

  async function readError(res: Response): Promise<{ code: string; summary: string }> {
    const json = (await res.json().catch(() => null)) as GraphError | null;
    const code = json?.error?.code ?? "";
    const message = json?.error?.message ?? `Microsoft Graph answered ${res.status}`;
    return { code, summary: [code, message].filter(Boolean).join(": ").slice(0, 300) };
  }

  const messageUrl = (id: string, suffix = "") => `${api}/me/messages/${encodeURIComponent(id)}${suffix}`;

  /**
   * First request of a delta round. Only messages created from now on: the
   * date filter keeps the first round short on a full mailbox, and Graph
   * carries both options inside every later nextLink / deltaLink.
   */
  function initialDeltaUrl(wellKnownName: string): string {
    const since = new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z");
    return (
      `${api}/me/mailFolders/${wellKnownName}/messages/delta?changeType=created` +
      `&$select=${DELTA_SELECT}&$filter=${encodeURIComponent(`receivedDateTime ge ${since}`)}`
    );
  }

  /** A stored link is only followed (with the access token attached) when it points at Graph. */
  function trusted(url: string): boolean {
    try {
      return new URL(url).origin === apiOrigin;
    } catch {
      return false;
    }
  }

  /** Raw RFC 822 source, or null when the message is gone. */
  async function getRaw(id: string): Promise<Uint8Array | null> {
    const res = await client.call(messageUrl(id, "/$value"), { headers: { Prefer: IMMUTABLE } });
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (!res.ok) throw new Error(`Graph message download failed (${res.status}): ${(await readError(res)).summary}`);
    const raw = await readCapped(res, MAX_INBOUND_BYTES);
    if (raw) return raw;
    // Too large to hold: keep its headers, which are enough to match the reply and stop the sequence.
    const meta = await client.call(messageUrl(id, "?$select=internetMessageHeaders"), { headers: { Prefer: IMMUTABLE } });
    if (!meta.ok) throw new Error(`Graph message headers failed (${meta.status}): ${(await readError(meta)).summary}`);
    const m = (await meta.json()) as { internetMessageHeaders?: { name: string; value: string }[] };
    return headersOnlyRaw(m.internetMessageHeaders ?? []);
  }

  async function toInbound(entry: DeltaEntry & { id: string }, folder: InboundFolder): Promise<InboundMessage | null> {
    const raw = await getRaw(entry.id);
    if (!raw) return null;
    const received = entry.receivedDateTime ? Date.parse(entry.receivedDateTime) : NaN;
    const message = await inboundFromRaw(raw, {
      providerId: entry.id,
      providerThreadId: entry.conversationId,
      receivedAt: Number.isFinite(received) ? received : undefined,
      folder,
    });
    // Graph's own fields fill anything the raw source did not give.
    if (!message.messageId && entry.internetMessageId) message.messageId = entry.internetMessageId;
    if (!message.subject && entry.subject) message.subject = entry.subject;
    if (!message.from.address && entry.from?.emailAddress?.address) {
      message.from = { address: entry.from.emailAddress.address.toLowerCase(), name: entry.from.emailAddress.name || undefined };
    }
    if (!message.to.length) {
      for (const recipient of entry.toRecipients ?? []) {
        if (recipient.emailAddress?.address) message.to.push({ address: recipient.emailAddress.address.toLowerCase() });
      }
    }
    return message;
  }

  /**
   * Advances one folder's delta round. While priming it only walks towards the
   * first deltaLink. Afterwards it reports created messages until the budget
   * is used up, and returns the link to continue from.
   */
  async function syncFolder(
    spec: (typeof FOLDERS)[number],
    previous: FolderState | null,
    budget: { left: number },
    messages: InboundMessage[],
  ): Promise<FolderState> {
    let state: FolderState = previous && trusted(previous.url) ? previous : { url: initialDeltaUrl(spec.wellKnownName), priming: true };
    let primingPages = 0;
    let restarted = false;

    for (;;) {
      if (!state.priming && budget.left <= 0) return state;
      const pageSize = state.priming ? 50 : Math.min(budget.left, 50);
      const res = await client.call(state.url, { headers: { Prefer: `${IMMUTABLE}, odata.maxpagesize=${pageSize}` } });

      if (!res.ok) {
        const { code, summary } = await readError(res);
        if ((res.status === 410 || RESYNC_CODES.test(code)) && !restarted) {
          // The delta token expired. Start a new round from now; what arrived in between is not replayed.
          restarted = true;
          state = { url: initialDeltaUrl(spec.wellKnownName), priming: true };
          continue;
        }
        throw new Error(`Graph delta query on ${spec.wellKnownName} failed (${res.status}): ${summary}`);
      }

      const page = (await res.json()) as DeltaPage;
      if (!state.priming) {
        // Every entry of a fetched page is handled: the next link skips past all of them.
        for (const entry of page.value ?? []) {
          if (!entry.id || entry["@removed"]) continue;
          const message = await toInbound({ ...entry, id: entry.id }, spec.folder);
          if (!message) continue;
          messages.push(message);
          budget.left -= 1;
        }
      }

      const nextLink = page["@odata.nextLink"];
      const deltaLink = page["@odata.deltaLink"];
      if (nextLink) {
        state = { url: nextLink, priming: state.priming };
        if (state.priming && ++primingPages >= MAX_PRIMING_PAGES) return state;
        continue;
      }
      if (deltaLink) return { url: deltaLink, priming: false };
      throw new Error(`Graph delta query on ${spec.wellKnownName} returned neither a nextLink nor a deltaLink.`);
    }
  }

  return {
    kind: "graph",

    async send(message: OutboundMessage): Promise<SendResult> {
      let body: string;
      try {
        body = mimeToBase64(buildMime(message));
      } catch (err) {
        return { ok: false, kind: "permanent", error: text(err) };
      }

      const attempt = await client.request(`${api}/me/sendMail`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body,
      });

      if (attempt.stage === "token") {
        // No access token, so the send request never left.
        return { ok: false, kind: attempt.error.permanent ? "permanent" : "retryable", error: attempt.error.message };
      }
      if (attempt.stage === "network") {
        // The request may or may not have reached Graph. Never re-send blind.
        return { ok: false, kind: "unknown", error: `No answer from Microsoft Graph: ${attempt.error.message}` };
      }

      const res = attempt.response;
      if (res.status === 202 || res.status === 200) {
        await res.body?.cancel().catch(() => {});
        // 202 carries no id. The Message-ID is the handle; findSent looks it up in Sent Items.
        return { ok: true, providerId: message.messageId, providerThreadId: message.providerThreadId };
      }
      const { code, summary } = await readError(res);
      if (res.status === 429) return { ok: false, kind: "retryable", error: summary };
      if (res.status === 403 && THROTTLE_CODES.test(code)) return { ok: false, kind: "retryable", error: summary };
      if (res.status >= 500) return { ok: false, kind: "unknown", error: summary };
      if (res.status === 401) {
        return { ok: false, kind: "permanent", error: `Microsoft rejected the access token even after a refresh. Reconnect this inbox. (${summary})` };
      }
      return { ok: false, kind: "permanent", error: summary };
    },

    /**
     * `cursor` is a JSON string with one link per folder (Inbox, Junk Email).
     * The first call (null) walks both folders to their deltaLink and returns
     * nothing. Later calls return the messages created since, Inbox first.
     * Throws when Graph cannot be read; the caller keeps its old cursor.
     */
    async fetchInbound(cursor: string | null): Promise<FetchResult> {
      const previous = parseCursor(cursor);
      const messages: InboundMessage[] = [];
      const budget = { left: maxMessages };
      const next: GraphCursor = { v: 1, inbox: null, junk: null };
      for (const spec of FOLDERS) {
        next[spec.key] = await syncFolder(spec, previous[spec.key], budget, messages);
      }
      return { messages, cursor: JSON.stringify(next) };
    },

    async healthCheck(): Promise<HealthResult> {
      for (const url of [`${api}/me?$select=id`, `${api}/me/mailFolders/inbox?$select=id`]) {
        const attempt = await client.request(url);
        if (attempt.stage === "token") {
          return { ok: false, needsReconnect: attempt.error.needsReconnect, error: attempt.error.message };
        }
        if (attempt.stage === "network") {
          return { ok: false, needsReconnect: false, error: `Could not reach Microsoft Graph: ${attempt.error.message}` };
        }
        const res = attempt.response;
        if (res.ok) {
          await res.body?.cancel().catch(() => {});
          continue;
        }
        const { code, summary } = await readError(res);
        if (res.status === 401) {
          return { ok: false, needsReconnect: true, error: `Microsoft rejected the access token. Reconnect this inbox. (${summary})` };
        }
        if (res.status === 403 && !THROTTLE_CODES.test(code)) {
          return { ok: false, needsReconnect: true, error: `Microsoft refused access (${summary}). Reconnect this inbox and allow every permission.` };
        }
        return { ok: false, needsReconnect: false, error: summary };
      }
      return { ok: true };
    },

    async moveToInbox(providerId: string): Promise<void> {
      const res = await client.call(messageUrl(providerId, "/move"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Prefer: IMMUTABLE },
        body: JSON.stringify({ destinationId: "inbox" }),
      });
      if (!res.ok) throw new Error(`Graph move to Inbox failed (${res.status}): ${(await readError(res)).summary}`);
      await res.body?.cancel().catch(() => {});
    },

    async markRead(providerId: string): Promise<void> {
      const res = await client.call(messageUrl(providerId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Prefer: IMMUTABLE },
        body: JSON.stringify({ isRead: true }),
      });
      if (!res.ok) throw new Error(`Graph mark as read failed (${res.status}): ${(await readError(res)).summary}`);
      await res.body?.cancel().catch(() => {});
    },

    /**
     * Looks the Message-ID up in Sent Items. sendMail is asynchronous (202), so
     * a message accepted seconds ago may not be there yet: callers should wait
     * a little before trusting `false`.
     */
    async findSent(messageId: string): Promise<boolean | null> {
      const id = messageId.trim();
      if (!id) return null;
      try {
        const filter = `internetMessageId eq '${id.replace(/'/g, "''")}'`;
        const res = await client.call(`${api}/me/mailFolders/sentitems/messages?$filter=${encodeURIComponent(filter)}&$select=id&$top=1`);
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return null;
        }
        const list = (await res.json()) as { value?: unknown[] };
        return (list.value?.length ?? 0) > 0;
      } catch {
        return null;
      }
    },
  };
}
