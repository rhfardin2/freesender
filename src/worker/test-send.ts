import type { OutboundMessage, SendResult } from "../core/connectors/types";
import { domainOf } from "../core/content/html";
import { newMessageId } from "../core/ids";
import { connectorFor } from "./connectors";
import type { Env } from "./env";
import { insertMessage, updateMailbox, type Database, type MailboxRow } from "./store";

/**
 * Sends one plain test email from an inbox and records it in the ledger as kind
 * "test", so it never counts as a campaign send. The caller checks suppression.
 */
export async function sendTestEmail(
  env: Env,
  db: Database,
  mailbox: MailboxRow,
  email: { to: string; subject: string; text: string },
  /** "probe" for the address check's hello; it never counts as a campaign send either. */
  opts: { kind?: "test" | "probe"; leadId?: string } = {},
): Promise<SendResult & { dryRun: boolean }> {
  const message: OutboundMessage = {
    messageId: newMessageId(domainOf(mailbox.address)),
    from: { address: mailbox.address, name: mailbox.fromName || undefined },
    to: { address: email.to },
    replyTo: mailbox.replyTo ?? undefined,
    subject: email.subject,
    text: email.text,
  };

  let result: SendResult;
  try {
    result = await (await connectorFor(env, db, mailbox)).send(message);
  } catch (err) {
    result = { ok: false, kind: "permanent", error: err instanceof Error ? err.message : String(err) };
  }

  await insertMessage(db, {
    direction: "out",
    mailboxId: mailbox.id,
    fromAddress: mailbox.address,
    toAddress: email.to,
    subject: message.subject,
    messageId: message.messageId,
    inReplyTo: null,
    providerId: result.ok ? result.providerId : null,
    providerThreadId: null,
    kind: opts.kind ?? "test",
    status: result.ok ? "sent" : result.kind === "unknown" ? "unknown" : "failed",
    deliveryStatus: null,
    deliveryDetail: null,
    at: new Date(),
    bodyText: message.text,
    rawKey: null,
    matchedMessageId: null,
    legacyLeadId: null,
    leadId: opts.leadId ?? null,
    source: mailbox.connector === "dryrun" ? "dry-run" : null,
    error: result.ok ? null : result.error,
  });
  if (!result.ok) await updateMailbox(db, mailbox.id, { lastError: result.error.slice(0, 300) });
  return { ...result, dryRun: mailbox.connector === "dryrun" };
}
