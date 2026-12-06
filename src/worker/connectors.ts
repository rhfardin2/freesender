import { createDryRunConnector } from "../core/connectors/dryrun";
import { createGmailConnector, type GmailCredentials } from "../core/connectors/gmail";
import { createGraphConnector, type GraphCredentials } from "../core/connectors/graph";
import type { OAuthCredentials } from "../core/connectors/oauth";
import { createSmtp2goConnector, type Smtp2goCredentials } from "../core/connectors/smtp2go";
import { createSmtpImapConnector, type SmtpImapCredentials } from "../core/connectors/smtp-imap";
import type { Connector, ConnectorKind } from "../core/connectors/types";
import { decryptSecret, encryptSecret } from "../core/crypto";
import type { Env } from "./env";
import { updateMailbox, type Database, type MailboxRow } from "./store";

/** Inbox types that can be added with a form. Gmail and Microsoft inboxes are added by signing in (see routes/oauth.ts). */
export const AVAILABLE_CONNECTORS: ConnectorKind[] = ["smtp2go", "smtp_imap", "dryrun"];

/** Inbox types whose mail has to be fetched; SMTP2GO inboxes get theirs pushed by Email Routing. */
export const POLLED_CONNECTORS = new Set(["gmail", "graph", "smtp_imap"]);

export async function sealCredentials(env: Env, credentials: unknown): Promise<string> {
  return encryptSecret(env.CREDENTIALS_KEY, JSON.stringify(credentials));
}

export async function connectorFor(env: Env, db: Database, mailbox: MailboxRow, fetchImpl?: typeof fetch): Promise<Connector> {
  if (mailbox.connector === "dryrun") return createDryRunConnector(() => {});
  if (!mailbox.credentials) throw new Error("This inbox has no saved credentials.");
  const credentials = JSON.parse(await decryptSecret(env.CREDENTIALS_KEY, mailbox.credentials)) as unknown;

  if (mailbox.connector === "smtp2go") {
    return createSmtp2goConnector(credentials as Smtp2goCredentials, { fetch: fetchImpl });
  }
  // Refreshed tokens (and Microsoft's rotated refresh token) go straight back into the row.
  const persist = async (next: OAuthCredentials) => {
    await updateMailbox(db, mailbox.id, { credentials: await sealCredentials(env, next) });
  };
  if (mailbox.connector === "gmail") {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new Error("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set.");
    return createGmailConnector(credentials as GmailCredentials, { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, fetch: fetchImpl, onCredentials: persist });
  }
  if (mailbox.connector === "graph") {
    if (!env.MS_CLIENT_ID || !env.MS_CLIENT_SECRET) throw new Error("MS_CLIENT_ID and MS_CLIENT_SECRET are not set.");
    return createGraphConnector(credentials as GraphCredentials, { clientId: env.MS_CLIENT_ID, clientSecret: env.MS_CLIENT_SECRET, fetch: fetchImpl, onCredentials: persist });
  }
  if (mailbox.connector === "smtp_imap") {
    // Loaded only when needed: the IMAP library is large and most requests never touch it.
    const { workerSmtpImapTransports } = await import("./smtp-imap-transport");
    return createSmtpImapConnector(credentials as SmtpImapCredentials, { ...workerSmtpImapTransports });
  }
  throw new Error(`Inbox type "${mailbox.connector}" is not supported.`);
}
