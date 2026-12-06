/**
 * The TCP side of the SMTP/IMAP connector on Cloudflare Workers
 * (`cloudflare:sockets`). src/core/connectors/smtp-imap.ts holds the logic and
 * receives these functions as options.
 *
 *   SMTP: worker-mailer. It cannot send a ready-made MIME message, only
 *         structured fields, so it builds its own body (multipart/mixed
 *         around multipart/alternative, quoted-printable). Every header is
 *         passed in already encoded by buildMessageHeaders, so Date, From, To,
 *         Subject, Message-ID, Reply-To, In-Reply-To, References and the extra
 *         headers (List-Unsubscribe) go out exactly as the other connectors
 *         send them. It adds no X-Mailer header.
 *   IMAP: imapflow over createSocketsTransport(connect).
 *
 * Needs the `nodejs_compat` compatibility flag (already set in wrangler.jsonc).
 * A socket only lives as long as the request, cron run or queue batch that
 * opened it, so every call here connects, works and disconnects.
 * Outbound port 25 is blocked on Workers: use 465 or 587.
 */
import { connect } from "cloudflare:sockets";
import { ImapFlow, createSocketsTransport, type SocketsConnect } from "imapflow";
import { LogLevel, WorkerMailer } from "worker-mailer";
import {
  MailTransportError,
  type ImapConfig,
  type ImapFolder,
  type ImapFolderStatus,
  type ImapRawMessage,
  type ImapSession,
  type ImapSessionFactory,
  type SmtpConfig,
  type SmtpSend,
  type SmtpVerify,
} from "../core/connectors/smtp-imap";
import type { OutboundMessage } from "../core/connectors/types";
import { domainOf, textToHtml } from "../core/content/html";
import { buildMessageHeaders } from "../core/content/mime";

const SMTP_CONNECT_TIMEOUT_MS = 20_000;
const SMTP_RESPONSE_TIMEOUT_MS = 30_000;
const IMAP_CONNECT_TIMEOUT_MS = 20_000;
const IMAP_SOCKET_TIMEOUT_MS = 60_000;
/** Larger messages are cut here: the headers and the text of a reply sit at the start. */
const MAX_SOURCE_BYTES = 5 * 1024 * 1024;

function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// --- SMTP ------------------------------------------------------------------------

/** The SMTP reply code inside a worker-mailer error message, if there is one. */
function smtpCode(message: string): number | undefined {
  const match = /(?:^|[\s:])([245]\d\d)(?=[ -]|\r|\n|$)/.exec(message);
  return match ? Number(match[1]) : undefined;
}

function firstLine(message: string): string {
  return message.split(/\r?\n/)[0]!.trim().slice(0, 300);
}

/**
 * worker-mailer (1.3.1) treats STARTTLS as optional: when the server does not
 * offer it, it carries on and sends the password and the message over the
 * unencrypted connection. Anyone on the network path can cause that by
 * removing STARTTLS from the server's capability list. This wraps its login
 * step so a connection that was meant to be upgraded but was not is refused
 * before the password is sent.
 *
 * It relies on worker-mailer's internal field names, so it checks that they
 * are still there and refuses STARTTLS connections altogether if they are not.
 */
type MailerInternals = { auth: () => Promise<void>; startTls: unknown; secure: unknown; supportsStartTls: unknown };
const NO_STARTTLS = "The server did not offer STARTTLS, so the connection would not be encrypted. Nothing was sent. Use the TLS port (465) or check the host and port.";
const INTERNALS_CHANGED = "Cannot verify STARTTLS with this version of worker-mailer. Nothing was sent. Use the TLS port (465).";

const mailerInternals = WorkerMailer.prototype as unknown as MailerInternals;
const originalAuth: unknown = mailerInternals.auth;
const startTlsGuardInstalled = typeof originalAuth === "function";
if (startTlsGuardInstalled) {
  mailerInternals.auth = async function guardedAuth(this: MailerInternals): Promise<void> {
    if (typeof this.startTls !== "boolean" || typeof this.secure !== "boolean" || typeof this.supportsStartTls !== "boolean") {
      throw new Error(INTERNALS_CHANGED);
    }
    // `supportsStartTls` is set by the first EHLO and never cleared, and worker-mailer
    // upgrades whenever it is set: false here means the connection is still in clear.
    if (this.startTls && !this.secure && !this.supportsStartTls) throw new Error(NO_STARTTLS);
    return (originalAuth as MailerInternals["auth"]).call(this);
  };
}

/**
 * The name given in EHLO: the sender's own domain. worker-mailer's default,
 * "[127.0.0.1]", ends up in the Received header of every email.
 */
function ehloName(address: string): string {
  const domain = address.includes("@") ? domainOf(address) : "";
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? domain : "localhost";
}

async function openSmtp(config: SmtpConfig, name: string): Promise<WorkerMailer> {
  if (config.secure === "starttls" && !startTlsGuardInstalled) throw new MailTransportError(INTERNALS_CHANGED, "rejected");
  try {
    return await WorkerMailer.connect({
      host: config.host,
      port: config.port,
      secure: config.secure === "tls",
      startTls: config.secure === "starttls",
      credentials: { username: config.username, password: config.password },
      authType: ["plain", "login"],
      // The debug log would print the SMTP dialogue, including the encoded password.
      logLevel: LogLevel.NONE,
      // worker-mailer otherwise adds NOTIFY=NEVER to every recipient on servers
      // with DSN support, which tells them not to report a failed delivery.
      // Bounces are how the app learns an address is dead.
      dsn: { NOTIFY: { FAILURE: true } },
      name,
      socketTimeoutMs: SMTP_CONNECT_TIMEOUT_MS,
      responseTimeoutMs: SMTP_RESPONSE_TIMEOUT_MS,
    });
  } catch (err) {
    // connect() covers the TCP/TLS handshake, the greeting, EHLO, STARTTLS and the login.
    const message = firstLine(text(err));
    // A setup problem, not a passing one: report it instead of retrying forever.
    if (message === NO_STARTTLS || message === INTERNALS_CHANGED) throw new MailTransportError(message, "rejected");
    const auth = /authentication|invalid login|auth method|requires authentication/i.test(message);
    throw new MailTransportError(message, auth ? "auth" : "connect", smtpCode(message));
  }
}

/**
 * Sends through worker-mailer. `mime` is not used: worker-mailer has no way to
 * take a finished message (see the note at the top of this file).
 */
export const workerSmtpSend: SmtpSend = async (config: SmtpConfig, _mime: string, envelope, message: OutboundMessage): Promise<void> => {
  // Built first, so a bad header fails before any connection is made.
  const headers = Object.fromEntries(buildMessageHeaders(message));
  const mailer = await openSmtp(config, ehloName(envelope.from));
  try {
    await mailer.send({
      from: { email: envelope.from },
      to: envelope.to.map((email) => ({ email })),
      // worker-mailer uses a header from `headers` as given and only generates
      // the ones that are missing, so the subject here is never written.
      subject: message.subject,
      text: message.text,
      html: message.html ?? textToHtml(message.text),
      headers,
    });
  } catch (err) {
    const message = firstLine(text(err));
    // These four are the server answering a command with an error: nothing was
    // accepted. Everything else (a timeout, a dropped connection) can happen
    // after the message body went out, and worker-mailer does not say when.
    if (/^Invalid MAIL FROM|^Invalid RCPT TO|^Failed to send DATA|^Failed send email body/i.test(message)) {
      throw new MailTransportError(message, "rejected", smtpCode(message));
    }
    throw new MailTransportError(message, "unknown");
  } finally {
    await mailer.close().catch(() => {});
  }
};

export const workerSmtpVerify: SmtpVerify = async (config: SmtpConfig): Promise<void> => {
  const mailer = await openSmtp(config, ehloName(config.username));
  await mailer.close().catch(() => {});
};

// --- IMAP ------------------------------------------------------------------------

type ImapFlowFailure = Error & { authenticationFailed?: boolean; responseText?: string; code?: string };

function imapError(err: unknown, phase: "connect" | "unknown"): MailTransportError {
  const failure = err as ImapFlowFailure;
  const detail = firstLine(failure?.responseText || text(err));
  if (failure?.authenticationFailed) return new MailTransportError(detail, "auth");
  return new MailTransportError(failure?.code ? `${detail} (${failure.code})` : detail, phase);
}

export const workerImapSession: ImapSessionFactory = async (config: ImapConfig): Promise<ImapSession> => {
  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: config.secure,
    // On a cleartext port the password is only sent after a successful STARTTLS.
    ...(config.secure ? {} : { doSTARTTLS: true }),
    auth: { user: config.username, pass: config.password },
    transport: createSocketsTransport(connect as unknown as SocketsConnect),
    logger: false,
    // Short sessions: connect, work, log out. No IDLE in between.
    disableAutoIdle: true,
    connectionTimeout: IMAP_CONNECT_TIMEOUT_MS,
    socketTimeout: IMAP_SOCKET_TIMEOUT_MS,
  });
  // Without a listener a late socket error would be an unhandled 'error' event.
  client.on("error", () => {});

  try {
    await client.connect();
  } catch (err) {
    client.close();
    throw imapError(err, "connect");
  }

  /** Selects `path`, runs `work`, releases the folder. */
  async function inFolder<T>(path: string, readOnly: boolean, work: () => Promise<T>): Promise<T> {
    const lock = await client.getMailboxLock(path, { readOnly });
    try {
      return await work();
    } finally {
      lock.release();
    }
  }

  return {
    async listFolders(): Promise<ImapFolder[]> {
      const folders = await client.list();
      return folders.map((folder) => ({ path: folder.path, specialUse: folder.specialUse }));
    },

    async status(path: string): Promise<ImapFolderStatus> {
      const status = await client.status(path, { uidNext: true, uidValidity: true });
      if (!status || status.uidNext === undefined || status.uidValidity === undefined) {
        throw new MailTransportError(`The server did not report UIDNEXT and UIDVALIDITY for ${path}.`, "unknown");
      }
      return { uidValidity: status.uidValidity.toString(), uidNext: status.uidNext };
    },

    async fetchAfter(path: string, afterUid: number, limit: number): Promise<ImapRawMessage[]> {
      return inFolder(path, true, async () => {
        const found = await client.search({ uid: `${afterUid + 1}:*` }, { uid: true });
        // "n:*" always matches the newest message, even when its UID is below n.
        const uids = (Array.isArray(found) ? found : [])
          .filter((uid) => uid > afterUid)
          .sort((a, b) => a - b)
          .slice(0, limit);
        if (!uids.length) return [];
        // `source` is fetched with BODY.PEEK[], so nothing is marked as read.
        const fetched = await client.fetchAll(uids.join(","), { uid: true, internalDate: true, source: { maxLength: MAX_SOURCE_BYTES } }, { uid: true });
        const messages: ImapRawMessage[] = [];
        // A UID asked for that came back without a body (expunged meanwhile) is still reported, empty, so the
        // caller can tell "fewer exist" from "some vanished" and never skips the ones after it.
        const returned = new Set(fetched.map((item) => item.uid));
        for (const uid of uids) if (!returned.has(uid)) messages.push({ uid, source: new Uint8Array(0) });
        for (const item of fetched) {
          if (!item.source) {
            messages.push({ uid: item.uid, source: new Uint8Array(0) });
            continue;
          }
          const at = item.internalDate ? new Date(item.internalDate).getTime() : NaN;
          messages.push({
            uid: item.uid,
            // A plain Uint8Array copy; the Buffer is a view on imapflow's own memory.
            source: Uint8Array.from(item.source),
            internalDate: Number.isFinite(at) ? at : undefined,
          });
        }
        return messages.sort((a, b) => a.uid - b.uid);
      });
    },

    async searchMessageId(path: string, messageId: string): Promise<number[]> {
      return inFolder(path, true, async () => {
        const found = await client.search({ header: { "message-id": messageId } }, { uid: true });
        return Array.isArray(found) ? found : [];
      });
    },

    async move(path: string, uid: number, destination: string): Promise<void> {
      await inFolder(path, false, async () => {
        const moved = await client.messageMove(String(uid), destination, { uid: true });
        if (!moved) throw new MailTransportError(`The server did not move message ${uid} to ${destination}.`, "rejected");
      });
    },

    async markSeen(path: string, uid: number): Promise<void> {
      await inFolder(path, false, async () => {
        await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
      });
    },

    async logout(): Promise<void> {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    },
  };
};

/** Spread into `createSmtpImapConnector(credentials, { ...workerSmtpImapTransports })`. */
export const workerSmtpImapTransports = {
  smtpSend: workerSmtpSend,
  smtpVerify: workerSmtpVerify,
  imapSession: workerImapSession,
} as const;
