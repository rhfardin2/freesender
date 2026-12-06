/**
 * The one interface every inbox type implements: SMTP2GO + Email Routing,
 * Gmail API, Microsoft Graph, SMTP/IMAP, and the dry-run connector.
 */

export type ConnectorKind = "smtp2go" | "gmail" | "graph" | "smtp_imap" | "dryrun";

export type Address = { name?: string; address: string };

export type OutboundMessage = {
  /** RFC 5322 Message-ID with angle brackets, generated once when the job is created. */
  messageId: string;
  from: Address;
  to: Address;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  /** Message-ID of the email this one answers (threaded follow-ups). */
  inReplyTo?: string;
  references?: string[];
  /** Provider thread id from an earlier send (Gmail threadId, Graph conversationId). */
  providerThreadId?: string;
  /** Extra headers, e.g. List-Unsubscribe. */
  headers?: Record<string, string>;
};

export type SendResult =
  | { ok: true; providerId: string; providerThreadId?: string }
  | {
      ok: false;
      /**
       * retryable: the provider refused before accepting (rate limit, 5xx, network down).
       * permanent: will never succeed as is (bad address, auth revoked, rejected content).
       * unknown:   the request left but no answer came back. Never re-send automatically.
       */
      kind: "retryable" | "permanent" | "unknown";
      error: string;
    };

export type InboundMessage = {
  providerId: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  providerThreadId?: string;
  from: Address;
  to: Address[];
  subject: string;
  receivedAt: number;
  /** Raw RFC 822 source when the provider gives it. */
  raw?: Uint8Array;
  /**
   * Where the provider filed it, normalised: "inbox" | "promotions" | "social" |
   * "updates" | "spam" | "other". Used by placement tests and warm-up.
   */
  folder?: InboundFolder;
};

export type InboundFolder = "inbox" | "promotions" | "social" | "updates" | "spam" | "other";

export type FetchResult = {
  messages: InboundMessage[];
  /** Opaque position to resume from next time (historyId, delta link, UIDVALIDITY:UID). */
  cursor: string | null;
};

export type HealthResult = { ok: true } | { ok: false; error: string; needsReconnect: boolean };

export interface Connector {
  readonly kind: ConnectorKind;
  send(message: OutboundMessage): Promise<SendResult>;
  /** Push-based connectors (Email Routing) return an empty list. */
  fetchInbound(cursor: string | null): Promise<FetchResult>;
  healthCheck(): Promise<HealthResult>;
  /** Optional mailbox actions (API and IMAP inboxes). Used by warm-up and placement tests. */
  moveToInbox?(providerId: string): Promise<void>;
  markRead?(providerId: string): Promise<void>;
  /**
   * Was a message with this Message-ID really sent? true / false, or null when
   * the provider cannot tell. Resolves a send whose result was "unknown".
   */
  findSent?(messageId: string): Promise<boolean | null>;
}
