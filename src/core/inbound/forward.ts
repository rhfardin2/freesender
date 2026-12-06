/**
 * The copy of an inbound email that a polled inbox (Gmail, Microsoft, SMTP + IMAP) sends on to
 * the owner's forward address. SMTP2GO inboxes forward through Email Routing instead.
 * Sent from the receiving inbox itself; Reply-To is the person who wrote, so answering the copy
 * goes straight to them.
 */
import type { OutboundMessage } from "../connectors/types";
import type { ParsedInbound } from "./parse";

const MAX_TEXT = 200_000;
const oneLine = (value: string) => value.replace(/[\r\n\t]+/g, " ").trim();

export function forwardSubject(subject: string): string {
  const clean = oneLine(subject) || "(no subject)";
  return /^fwd?:/i.test(clean) ? clean : `Fwd: ${clean}`;
}

export function buildForward(
  email: ParsedInbound,
  opts: { from: { address: string; name: string }; to: string; messageId: string; receivedAt: number },
): OutboundMessage {
  const sender = email.from.name ? `${oneLine(email.from.name)} <${email.from.address}>` : email.from.address;
  const sentAt = new Date(email.date ?? opts.receivedAt).toUTCString();
  const text = email.text.length > MAX_TEXT ? `${email.text.slice(0, MAX_TEXT)}\n\n[Cut short. The full email is in ${opts.from.address}.]` : email.text;
  return {
    messageId: opts.messageId,
    from: { address: opts.from.address, name: oneLine(opts.from.name) },
    to: { address: opts.to, name: "" },
    ...(email.from.address ? { replyTo: email.from.address } : {}),
    subject: forwardSubject(email.subject),
    text: [
      "---------- Forwarded message ---------",
      `From: ${sender || "(unknown sender)"}`,
      `Date: ${sentAt}`,
      `Subject: ${oneLine(email.subject)}`,
      `To: ${email.to.join(", ") || opts.from.address}`,
      "",
      text,
    ].join("\n"),
  };
}
