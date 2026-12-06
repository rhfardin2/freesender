import PostalMime from "postal-mime";

export type InboundKind = "reply" | "bounce" | "auto_reply" | "other";

export type ParsedInbound = {
  from: { address: string; name: string };
  to: string[];
  subject: string;
  /** With angle brackets, or null when the email has none. */
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  date: number | null;
  text: string;
  /** Lower-cased header name → first value. */
  headers: Record<string, string>;
};

/** `abc@x`, `<abc@x>` → `<abc@x>`. */
export function normalizeMessageId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const inner = /<([^<>\s]+)>/.exec(trimmed)?.[1] ?? trimmed.replace(/^<|>$/g, "");
  return inner ? `<${inner}>` : null;
}

export function parseMessageIdList(value: string | null | undefined): string[] {
  if (!value) return [];
  const ids = value.match(/<[^<>\s]+>/g);
  return ids ? [...new Set(ids)] : [];
}

function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function parseInbound(raw: Uint8Array | ArrayBuffer | string): Promise<ParsedInbound> {
  const email = await PostalMime.parse(raw);
  const headers: Record<string, string> = {};
  for (const h of email.headers) {
    if (!(h.key in headers)) headers[h.key] = h.value;
  }
  const to: string[] = [];
  for (const entry of email.to ?? []) {
    if ("address" in entry && entry.address) to.push(entry.address.toLowerCase());
    else if ("group" in entry) for (const member of entry.group ?? []) to.push(member.address.toLowerCase());
  }
  const from = email.from && "address" in email.from ? email.from : undefined;
  const date = email.date ? Date.parse(email.date) : NaN;
  return {
    from: { address: (from?.address ?? "").toLowerCase(), name: from?.name ?? "" },
    to,
    subject: email.subject ?? "",
    messageId: normalizeMessageId(email.messageId),
    inReplyTo: normalizeMessageId(email.inReplyTo),
    references: parseMessageIdList(email.references),
    date: Number.isFinite(date) ? date : null,
    text: (email.text?.trim() || (email.html ? htmlToText(email.html) : "")).slice(0, 50_000),
    headers,
  };
}

/**
 * First sort of an inbound email. Phase 5 adds the detail (which address
 * bounced, opt-out wording, return dates in out-of-office notes).
 */
export function classifyInbound(email: ParsedInbound, matchedOutbound: boolean): InboundKind {
  const h = email.headers;
  const contentType = (h["content-type"] ?? "").toLowerCase();
  const local = email.from.address.split("@")[0] ?? "";
  // A postmaster@ address can be a real person at a small company: it is a bounce only when it reads like one.
  const looksLikeBounce = /undeliverable|undelivered|delivery (?:status notification|has failed|failed|failure|incomplete)|returned mail|could not be delivered|wasn't delivered|mail delivery (?:failed|subsystem)|^(?:Status|Diagnostic-Code|Final-Recipient):/im.test(
    `${email.subject}\n${email.text.slice(0, 5000)}`,
  );
  if (
    (contentType.includes("multipart/report") && contentType.includes("delivery-status")) ||
    (/^(mailer-daemon|postmaster)$/i.test(local) && looksLikeBounce) ||
    "x-failed-recipients" in h
  ) {
    return "bounce";
  }
  const autoSubmitted = (h["auto-submitted"] ?? "").toLowerCase();
  const precedence = (h["precedence"] ?? "").toLowerCase();
  if (
    (autoSubmitted && autoSubmitted !== "no") ||
    "x-autoreply" in h ||
    "x-autorespond" in h ||
    ["auto_reply", "bulk", "junk", "list"].includes(precedence) ||
    /^(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|autoreply)\b/i.test(email.subject)
  ) {
    return "auto_reply";
  }
  return matchedOutbound ? "reply" : "other";
}
