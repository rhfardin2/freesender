/**
 * Any mailbox with SMTP and IMAP (Zoho, Fastmail, cPanel hosts, Gmail and
 * Outlook with an app password, ...).
 *
 * SMTP and IMAP need raw TCP, which is not part of the web platform, so this
 * module only holds the logic: what to send, how to read a cursor, which
 * folder is Junk, how a failure maps to a SendResult. The sockets come in
 * through `options.smtpSend` and `options.imapSession`. On Cloudflare Workers
 * those are `workerSmtpImapTransports` from src/worker/smtp-imap-transport.ts.
 *
 * Cursor: `"<UIDVALIDITY>:<lastUid>"` for INBOX, followed by `"|<UIDVALIDITY>:<lastUid>"`
 * for the Junk folder when the mailbox has one (each IMAP folder numbers its
 * own messages).
 *
 * providerId of an inbound message: `"<UIDVALIDITY>:<uid>:<folder path>"`.
 * A UID is only valid inside its folder, so it changes when a message moves:
 * call markRead before moveToInbox.
 */
import { buildMime, inboundFromRaw } from "../content/mime";
import type { Connector, FetchResult, HealthResult, InboundFolder, InboundMessage, OutboundMessage, SendResult } from "./types";

export type SmtpImapCredentials = {
  smtpHost: string;
  smtpPort: number;
  /** "tls": TLS from the first byte (port 465). "starttls": upgrade after connecting (port 587). */
  smtpSecure: "tls" | "starttls";
  imapHost: string;
  imapPort: number;
  username: string;
  password: string;
};

export type SmtpConfig = {
  host: string;
  port: number;
  secure: "tls" | "starttls";
  username: string;
  password: string;
};

export type ImapConfig = {
  host: string;
  port: number;
  /** TLS from the first byte (993). False means connect in clear and require STARTTLS (143). */
  secure: boolean;
  username: string;
  password: string;
};

export type SmtpEnvelope = { from: string; to: string[] };

/**
 * Why a transport call failed, in the terms the connector needs:
 *   connect  - never got a working session (DNS, TCP, TLS, greeting, timeout before login)
 *   auth     - the server refused the username or password
 *   rejected - the server answered a command with an error; nothing was accepted
 *   unknown  - the connection broke at a point where the message may have been accepted
 * Anything a transport throws that is not a MailTransportError counts as "unknown".
 */
export class MailTransportError extends Error {
  readonly phase: "connect" | "auth" | "rejected" | "unknown";
  /** SMTP reply code (e.g. 550) when the server gave one. */
  readonly code?: number;

  constructor(message: string, phase: MailTransportError["phase"], code?: number) {
    super(message);
    this.name = "MailTransportError";
    this.phase = phase;
    this.code = code;
  }
}

/**
 * Delivers one message over SMTP. Resolves once the server has accepted it
 * (250 after DATA); throws a MailTransportError otherwise.
 *
 * `mime` is the finished RFC 5322 message from `buildMime`. A transport that
 * can only take structured fields builds its own from `message` instead (see
 * the worker-mailer transport), which is why both are passed.
 */
export type SmtpSend = (config: SmtpConfig, mime: string, envelope: SmtpEnvelope, message: OutboundMessage) => Promise<void>;

/** Logs in to the SMTP server and leaves again without sending. */
export type SmtpVerify = (config: SmtpConfig) => Promise<void>;

export type ImapFolder = {
  path: string;
  /** SPECIAL-USE flag when the server reports one: "\\Junk", "\\Sent", "\\Inbox", ... */
  specialUse?: string;
};

export type ImapFolderStatus = {
  /** Changes when the server renumbers the folder; UIDs from before are then meaningless. */
  uidValidity: string;
  /** The UID the next arriving message will get. */
  uidNext: number;
};

export type ImapRawMessage = { uid: number; source: Uint8Array; internalDate?: number };

/** One logged-in IMAP connection. Every method addresses messages by UID. */
export interface ImapSession {
  listFolders(): Promise<ImapFolder[]>;
  status(path: string): Promise<ImapFolderStatus>;
  /** Up to `limit` messages with UID greater than `afterUid`, lowest UID first, without marking them read. */
  fetchAfter(path: string, afterUid: number, limit: number): Promise<ImapRawMessage[]>;
  /** UIDs in `path` whose Message-ID header matches. */
  searchMessageId(path: string, messageId: string): Promise<number[]>;
  move(path: string, uid: number, destination: string): Promise<void>;
  markSeen(path: string, uid: number): Promise<void>;
  logout(): Promise<void>;
}

/** Connects and logs in. Throws a MailTransportError ("auth" for a refused login). */
export type ImapSessionFactory = (config: ImapConfig) => Promise<ImapSession>;

export type SmtpImapOptions = {
  smtpSend: SmtpSend;
  imapSession: ImapSessionFactory;
  /** When given, healthCheck also proves the SMTP login. */
  smtpVerify?: SmtpVerify;
  /**
   * Does the SMTP server file a copy of every sent message in the Sent folder?
   * Gmail and Microsoft do; most other hosts do not. Only when it does can a
   * missing Sent copy prove that a message was not sent. Default: true for
   * Gmail and Microsoft SMTP hosts, false otherwise.
   */
  sentCopies?: boolean;
  /** Most messages one fetchInbound call downloads, over both folders (default 25). */
  maxMessages?: number;
};

/** A SMTP/IMAP connector always has the optional mailbox actions. */
export type SmtpImapConnector = Connector & Required<Pick<Connector, "moveToInbox" | "markRead" | "findSent">>;

// --- folders -------------------------------------------------------------------

const JUNK_NAMES = new Set(["junk", "spam", "junk e-mail", "junk email", "junk mail", "bulk", "bulk mail"]);
const SENT_NAMES = new Set(["sent", "sent items", "sent mail", "sent messages", "sent-mail"]);

/** Last segment of a folder path ("[Gmail]/Spam" -> "spam", "INBOX.Junk" -> "junk"). */
function leafName(path: string): string {
  return (path.split(/[/.]/).pop() ?? path).trim().toLowerCase();
}

/**
 * The Junk or Sent folder: the one the server flags with SPECIAL-USE, else
 * the first one with a well-known name. Undefined when there is none.
 */
export function findSpecialFolder(folders: readonly ImapFolder[], kind: "junk" | "sent"): ImapFolder | undefined {
  const flag = kind === "junk" ? "\\junk" : "\\sent";
  const names = kind === "junk" ? JUNK_NAMES : SENT_NAMES;
  return (
    folders.find((folder) => folder.specialUse?.toLowerCase() === flag) ??
    folders.find((folder) => names.has(folder.path.trim().toLowerCase())) ??
    folders.find((folder) => names.has(leafName(folder.path)))
  );
}

// --- cursor and ids ------------------------------------------------------------

type Position = { uidValidity: string; lastUid: number };

function parsePosition(part: string | undefined): Position | null {
  const match = /^(\d+):(\d+)$/.exec(part?.trim() ?? "");
  return match ? { uidValidity: match[1]!, lastUid: Number(match[2]) } : null;
}

function parseCursor(cursor: string | null): { inbox: Position | null; junk: Position | null } {
  const [inbox, junk] = (cursor ?? "").split("|");
  return { inbox: parsePosition(inbox), junk: parsePosition(junk) };
}

function formatCursor(inbox: Position, junk: Position | null): string {
  const part = (p: Position) => `${p.uidValidity}:${p.lastUid}`;
  return junk ? `${part(inbox)}|${part(junk)}` : part(inbox);
}

function parseProviderId(providerId: string): { uidValidity: string; uid: number; path: string } {
  const match = /^(\d+):(\d+):(.+)$/s.exec(providerId);
  if (!match) throw new Error("Not an IMAP message id from this connector.");
  return { uidValidity: match[1]!, uid: Number(match[2]), path: match[3]! };
}

// --- helpers -------------------------------------------------------------------

const SENT_COPY_HOSTS = /(^|\.)(gmail\.com|googlemail\.com|office365\.com|outlook\.com|live\.com|hotmail\.com)$/i;

function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isInbox(path: string): boolean {
  return path.trim().toUpperCase() === "INBOX";
}

export function createSmtpImapConnector(credentials: SmtpImapCredentials, options: SmtpImapOptions): SmtpImapConnector {
  const smtp: SmtpConfig = {
    host: credentials.smtpHost,
    port: credentials.smtpPort,
    secure: credentials.smtpSecure,
    username: credentials.username,
    password: credentials.password,
  };
  const imap: ImapConfig = {
    host: credentials.imapHost,
    port: credentials.imapPort,
    // 143 is the cleartext port (upgraded with STARTTLS); everything else is TLS from the start.
    secure: credentials.imapPort !== 143,
    username: credentials.username,
    password: credentials.password,
  };
  const maxMessages = Math.max(1, options.maxMessages ?? 25);
  const sentCopies = options.sentCopies ?? SENT_COPY_HOSTS.test(credentials.smtpHost.trim());

  /** Runs `work` in a fresh IMAP session and always logs out, whatever happens. */
  async function withSession<T>(work: (session: ImapSession) => Promise<T>): Promise<T> {
    const session = await options.imapSession(imap);
    try {
      return await work(session);
    } finally {
      await session.logout().catch(() => {});
    }
  }

  /**
   * New messages of one folder. Without a usable previous position (first
   * call, or the server renumbered the folder) it only records the highest
   * UID there is now.
   */
  async function syncFolder(
    session: ImapSession,
    path: string,
    folder: InboundFolder,
    previous: Position | null,
    budget: { left: number },
    messages: InboundMessage[],
  ): Promise<Position> {
    const status = await session.status(path);
    const top = Math.max(status.uidNext - 1, 0);
    if (!previous || previous.uidValidity !== status.uidValidity) return { uidValidity: status.uidValidity, lastUid: top };
    if (top <= previous.lastUid || budget.left <= 0) return previous;

    const limit = budget.left;
    // `UID FETCH n:*` always includes the newest message, even when its UID is below n.
    const fetched = (await session.fetchAfter(path, previous.lastUid, limit))
      .filter((message) => message.uid > previous.lastUid)
      .sort((a, b) => a.uid - b.uid)
      .slice(0, limit);

    let lastUid = previous.lastUid;
    for (const item of fetched) {
      // Gone between the search and the fetch: nothing to read, but it counts as handled.
      if (item.source.byteLength === 0) {
        lastUid = item.uid;
        continue;
      }
      messages.push(
        await inboundFromRaw(item.source, {
          providerId: `${status.uidValidity}:${item.uid}:${path}`,
          receivedAt: item.internalDate,
          folder,
        }),
      );
      lastUid = item.uid;
      budget.left -= 1;
    }
    // Fewer than asked for means nothing else exists up to `top` (the gaps are deleted messages).
    if (fetched.length < limit) lastUid = Math.max(lastUid, top);
    return { uidValidity: status.uidValidity, lastUid };
  }

  return {
    kind: "smtp_imap",

    async send(message: OutboundMessage): Promise<SendResult> {
      let mime: string;
      try {
        mime = buildMime(message);
      } catch (err) {
        return { ok: false, kind: "permanent", error: text(err) };
      }

      try {
        await options.smtpSend(smtp, mime, { from: message.from.address, to: [message.to.address] }, message);
      } catch (err) {
        if (err instanceof MailTransportError) {
          const temporary = err.code !== undefined && err.code >= 400 && err.code < 500;
          switch (err.phase) {
            case "connect":
              return { ok: false, kind: "retryable", error: `Could not connect to the SMTP server: ${err.message}` };
            case "auth":
              // 4xx during login is the server asking to try later (e.g. 454), not a wrong password.
              return { ok: false, kind: temporary ? "retryable" : "permanent", error: `The SMTP server refused the login: ${err.message}` };
            case "rejected":
              return { ok: false, kind: temporary ? "retryable" : "permanent", error: err.message };
            case "unknown":
              break;
          }
        }
        // The message may have been accepted before the connection failed. Never re-send blind.
        return { ok: false, kind: "unknown", error: `No clear answer from the SMTP server: ${text(err)}` };
      }
      // SMTP gives no message handle; the Message-ID is the one thing both sides know.
      return { ok: true, providerId: message.messageId, providerThreadId: message.providerThreadId };
    },

    /**
     * The first call (null cursor) records the highest UID of INBOX and Junk
     * and returns nothing. Later calls return what arrived since, INBOX first.
     * Throws when the mailbox cannot be read; the caller keeps its old cursor.
     */
    async fetchInbound(cursor: string | null): Promise<FetchResult> {
      const previous = parseCursor(cursor);
      return withSession(async (session) => {
        const messages: InboundMessage[] = [];
        const budget = { left: maxMessages };
        const junkFolder = findSpecialFolder(await session.listFolders(), "junk");

        const inbox = await syncFolder(session, "INBOX", "inbox", previous.inbox, budget, messages);
        const junk =
          junkFolder && !isInbox(junkFolder.path)
            ? await syncFolder(session, junkFolder.path, "spam", previous.junk, budget, messages)
            : null;
        return { messages, cursor: formatCursor(inbox, junk) };
      });
    },

    async healthCheck(): Promise<HealthResult> {
      try {
        await withSession((session) => session.status("INBOX"));
      } catch (err) {
        const auth = err instanceof MailTransportError && err.phase === "auth";
        return {
          ok: false,
          needsReconnect: auth,
          error: auth ? `The IMAP server refused the login: ${text(err)}` : `Could not read the mailbox over IMAP: ${text(err)}`,
        };
      }
      if (options.smtpVerify) {
        try {
          await options.smtpVerify(smtp);
        } catch (err) {
          const auth = err instanceof MailTransportError && err.phase === "auth";
          return {
            ok: false,
            needsReconnect: auth,
            error: auth ? `The SMTP server refused the login: ${text(err)}` : `Could not connect to the SMTP server: ${text(err)}`,
          };
        }
      }
      return { ok: true };
    },

    async moveToInbox(providerId: string): Promise<void> {
      const id = parseProviderId(providerId);
      if (isInbox(id.path)) return;
      await withSession(async (session) => {
        const status = await session.status(id.path);
        if (status.uidValidity !== id.uidValidity) throw new Error("The folder was renumbered by the server; this message id is no longer valid.");
        await session.move(id.path, id.uid, "INBOX");
      });
    },

    async markRead(providerId: string): Promise<void> {
      const id = parseProviderId(providerId);
      await withSession(async (session) => {
        const status = await session.status(id.path);
        if (status.uidValidity !== id.uidValidity) throw new Error("The folder was renumbered by the server; this message id is no longer valid.");
        await session.markSeen(id.path, id.uid);
      });
    },

    /**
     * true when the Sent folder holds the Message-ID. When it does not: false
     * only if this server files every sent message there (`sentCopies`),
     * otherwise null, because a plain SMTP server keeps no copy and a missing
     * one proves nothing. Also null when there is no Sent folder or it cannot
     * be read.
     */
    async findSent(messageId: string): Promise<boolean | null> {
      const id = messageId.trim();
      if (!id) return null;
      try {
        return await withSession(async (session) => {
          const sent = findSpecialFolder(await session.listFolders(), "sent");
          if (!sent) return null;
          const found = await session.searchMessageId(sent.path, id);
          if (found.length > 0) return true;
          return sentCopies ? false : null;
        });
      } catch {
        return null;
      }
    },
  };
}
