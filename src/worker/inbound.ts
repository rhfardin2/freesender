import { isEmailAddress, domainOf } from "../core/content/html";
import { forwardToOwner, guessCategory, parseBounce, returnDate, stripQuoted } from "../core/inbound/classify";
import { classifyInbound, parseInbound } from "../core/inbound/parse";
import { newId } from "../core/ids";
import { bounceMeansDomainGone, isWebmail } from "../core/leads/verify";
import { classifyReply } from "./ai";
import type { Env } from "./env";
import { emitEvent } from "./events";
import {
  addSuppression,
  applyDeliveryStatus,
  applyTrigger,
  audit,
  findInboundDuplicate,
  findLatestOutboundTo,
  findOutboundByMessageIds,
  getCampaign,
  getMailboxByAddress,
  insertMessage,
  postponeLead,
  softBounceCount,
  SHADOW_KINDS,
  stopSequencesFor,
  markBounced,
  type Database,
  type MessageRow,
} from "./store";

const DAY = 24 * 60 * 60 * 1000;

export type IngestInput = {
  raw: Uint8Array;
  envelopeTo: string;
  envelopeFrom: string;
  receivedAt?: number;
  /** "email-routing", "gmail", "graph", "imap", "satellite" */
  source?: string;
  providerId?: string;
  providerThreadId?: string;
  /** Where the provider filed it ("inbox", "spam", "promotions", …), when known. */
  folder?: string;
};

export type IngestResult = {
  /** Where a copy should be forwarded, when the receiving inbox has one set. */
  forwardTo: string | null;
  stored: boolean;
  kind: string | null;
  matchedMessageId: string | null;
  /**
   * Whether a person wrote it, so a copy goes to the owner's own mailbox (`forwardToOwner`). False for
   * auto-replies, bounce reports, delivery notices and hello mail. Unknown (undefined) when not stored.
   */
  forward?: boolean;
};

/** Hook for warm-up and placement-test emails (phase 8). Returns true when it consumed the email. */
export type SpecialHandler = (ctx: { env: Env; db: Database; mailboxId: string | null; subject: string; text: string; headers: Record<string, string>; input: IngestInput }) => Promise<boolean>;
const specialHandlers: SpecialHandler[] = [];
export function registerSpecialInbound(handler: SpecialHandler): void {
  if (!specialHandlers.includes(handler)) specialHandlers.push(handler);
}

/**
 * One inbound email, from any source: keep the raw copy, parse it, link it to
 * the email it answers, record it once, then act on what it means (stop the
 * sequence on a reply, suppress on a bounce or an opt-out, hold on an
 * out-of-office note).
 */
/** `classify` is the AI reply sorter; tests pass a stand-in, since the SDK does not load in the test runtime. */
export async function ingestInbound(env: Env, db: Database, input: IngestInput, deps: { classify?: typeof classifyReply } = {}): Promise<IngestResult> {
  const envelopeTo = input.envelopeTo.trim().toLowerCase();
  const mailbox = await getMailboxByAddress(db, envelopeTo);
  const forwardTo = mailbox?.forwardTo ?? null;
  const receivedAt = input.receivedAt ?? Date.now();

  const parsed = await parseInbound(input.raw);
  const messageId = parsed.messageId;
  if (messageId && (await findInboundDuplicate(db, mailbox?.id ?? null, messageId))) {
    return { forwardTo, stored: false, kind: null, matchedMessageId: null };
  }

  for (const handler of specialHandlers) {
    if (await handler({ env, db, mailboxId: mailbox?.id ?? null, subject: parsed.subject, text: parsed.text, headers: parsed.headers, input })) {
      // Warm-up and test traffic is the app talking to itself: not stored as a reply, not forwarded.
      return { forwardTo: null, stored: false, kind: "internal", matchedMessageId: null };
    }
  }

  const fromAddress = parsed.from.address || input.envelopeFrom.trim().toLowerCase();
  const threadIds = [...(parsed.inReplyTo ? [parsed.inReplyTo] : []), ...parsed.references];
  let matched: MessageRow | null = await findOutboundByMessageIds(db, threadIds);
  const kind = classifyInbound(parsed, true);

  // A bounce names the address that failed; that, not the mail server's own address, identifies the email.
  const rawText = kind === "bounce" ? new TextDecoder().decode(input.raw.slice(0, 300_000)) : "";
  const bounce = kind === "bounce" ? parseBounce(rawText, parsed.headers) : null;
  if (!matched) {
    // A bounce may name the address the mail was finally routed to as well as the one emailed: try each.
    const candidates = kind === "bounce" ? (bounce?.recipients ?? []) : [fromAddress];
    for (const address of candidates) {
      matched = await findLatestOutboundTo(db, address);
      if (matched) break;
    }
  }
  let finalKind = kind === "reply" && !matched ? "other" : kind;
  // An answer to the address check's hello (2026-12-02): it proves the address works. It is not forwarded and
  // does not stop the lead, so the real emails still go. A "stop" still suppresses. Owner: "Don't forward these
  // burner emails to my mail."
  // Hello mail is a shadow (owner, 2026-12-02: "its only work is to verify the mails"): stored under its own
  // kinds so it never shows in Replies, Bounces or any count, and it raises no alert. This holds even when the
  // campaign's first email went out before the answer came in (2026-12-03: a "Yes" to the hello stopped a lead
  // whose Email 1 had already been sent). An answer to the campaign email matches that email, not the hello.
  const helloReply = matched?.kind === "probe";
  // "Delivery delayed" is news, not a failure: the server keeps trying. Kept as other mail, with no effect.
  if (finalKind === "bounce" && bounce?.notice) finalKind = "other";
  // The mailto: unsubscribe link in the headers arrives as an email whose subject is just "unsubscribe".
  const unsubscribeMail = /^\s*unsubscribe\s*$/i.test(parsed.subject);
  let category = finalKind === "reply" ? (unsubscribeMail ? "do_not_contact" : guessCategory(parsed.text)) : finalKind === "auto_reply" ? "out_of_office" : null;
  // The rules handle the clear cases. Anything they cannot place goes to the model, when a key is configured.
  if (finalKind === "reply" && category === null) category = await (deps.classify ?? classifyReply)(env, { subject: parsed.subject, text: stripQuoted(parsed.text) });
  // An away message with no auto-reply headers still reads as one. Hold the sequence; do not stop it.
  if (finalKind === "reply" && category === "out_of_office") finalKind = "auto_reply";

  const id = newId("msg");
  const day = new Date(receivedAt).toISOString().slice(0, 10).replace(/-/g, "/");
  const rawKey = `inbound/${day}/${id}.eml`;
  await env.RAW.put(rawKey, input.raw, { httpMetadata: { contentType: "message/rfc822" } });

  await insertMessage(db, {
    id,
    direction: "in",
    mailboxId: mailbox?.id ?? null,
    fromAddress,
    toAddress: envelopeTo,
    subject: parsed.subject.slice(0, 500),
    messageId,
    inReplyTo: parsed.inReplyTo,
    providerId: input.providerId ?? null,
    providerThreadId: input.providerThreadId ?? null,
    kind: helloReply ? (finalKind === "bounce" ? SHADOW_KINDS.bounce : SHADOW_KINDS.reply) : finalKind,
    status: "received",
    deliveryStatus: null,
    deliveryDetail: input.folder ?? null,
    at: new Date(parsed.date ?? receivedAt),
    bodyText: parsed.text.slice(0, 20_000),
    rawKey,
    matchedMessageId: matched?.id ?? null,
    legacyLeadId: matched?.legacyLeadId ?? null,
    source: input.source ?? "email-routing",
    error: null,
    category,
    campaignId: matched?.campaignId ?? null,
    campaignLeadId: matched?.campaignLeadId ?? null,
    leadId: matched?.leadId ?? null,
  });

  const campaign = matched?.campaignId ? await getCampaign(db, matched.campaignId) : null;

  if (finalKind === "bounce" && bounce) {
    // The address that was emailed is the one that must stop; the report may name only where it was routed.
    const address = matched?.toAddress ?? bounce.recipient ?? null;
    const hard = bounce.type === "hard";
    const detail = [bounce.status, bounce.diagnostic].filter(Boolean).join(" ") || null;
    if (matched) await applyDeliveryStatus(db, matched, hard ? "bounced_hard" : "bounced_soft", detail);
    if (address && isEmailAddress(address)) {
      if (hard) {
        const dead = [...new Set([address, ...(bounce.recipient && isEmailAddress(bounce.recipient) ? [bounce.recipient] : [])])];
        for (const a of dead) {
          await addSuppression(db, { kind: "email", value: a, reason: "bounce", note: detail, source: "bounce-report" });
          await stopSequencesFor(db, { email: a }, "bounced", "The address bounced.");
          await markBounced(db, a, detail ?? "hard bounce", bounceMeansDomainGone(detail));
        }
      } else {
        await handleSoftBounce(db, matched, address, receivedAt);
      }
      if (!helloReply) await emitEvent(env, db, { type: "bounce", address, hard, detail });
    }
  } else if (finalKind === "auto_reply" && matched?.campaignLeadId) {
    // Away: hold the next email until they are back (or a few days when no date is given).
    const back = returnDate(parsed.text, receivedAt);
    await postponeLead(db, matched.campaignLeadId, back ? back + DAY : receivedAt + 4 * DAY);
  } else if (finalKind === "reply") {
    // The answer can come from another address than the one emailed (an alias, an assistant, a forward).
    // The thread says who was emailed; that person is stopped too.
    const emailed = matched?.toAddress && matched.toAddress !== fromAddress && isEmailAddress(matched.toAddress) ? matched.toAddress : null;
    const people = emailed ? [fromAddress, emailed] : [fromAddress];
    if (category === "do_not_contact") {
      for (const address of people) {
        await addSuppression(db, { kind: "email", value: address, reason: "opt_out", note: address === fromAddress ? "Asked by reply to stop." : `Asked to stop, by reply from ${fromAddress}.`, source: "reply" });
        await stopSequencesFor(db, { email: address }, "unsubscribed", "Asked to stop.");
      }
      await audit(db, { actor: "system", action: "suppression.add", entity: "suppression", detail: { reason: "opt_out", via: "reply" } });
      await emitEvent(env, db, { type: "opt_out", address: fromAddress, via: "reply" });
    } else if (!helloReply) {
      for (const address of people) await stopSequencesFor(db, { email: address }, "replied", address === fromAddress ? "Replied." : `Replied from ${fromAddress}.`);
      const domain = domainOf(fromAddress);
      if (campaign?.stopOnReply === "domain" && !isWebmail(domain)) {
        await stopSequencesFor(db, { domain, exceptWebmail: true }, "stopped", `Someone else at ${domain} replied.`, [campaign.id]);
      }
    }
    if (!helloReply) {
      if (category && category !== "do_not_contact") await applyTrigger(db, matched?.campaignId ?? null, matched?.leadId ?? null, `reply:${category}`);
      await emitEvent(env, db, { type: "reply", from: fromAddress, subject: parsed.subject, snippet: parsed.text.slice(0, 280), category, campaign: campaign?.name ?? null });
    }
  }

  const forward = !helloReply && forwardToOwner({ kind: finalKind, fromAddress, deliveryNotice: Boolean(bounce?.notice) });
  return { forwardTo: forward ? forwardTo : null, stored: true, kind: finalKind, matchedMessageId: matched?.id ?? null, forward };
}

export const SOFT_BOUNCE_LIMIT = 3;

/**
 * A temporary failure (full mailbox, server busy). The email is not sent again
 * (one job per lead per step), but the lead's next email waits two days, and
 * an address that keeps failing is treated as a hard bounce.
 */
export async function handleSoftBounce(db: Database, message: Pick<MessageRow, "campaignLeadId"> | null, address: string, now: number): Promise<"held" | "suppressed"> {
  if ((await softBounceCount(db, address)) >= SOFT_BOUNCE_LIMIT) {
    await addSuppression(db, { kind: "email", value: address, reason: "bounce", note: `Temporary failures ${SOFT_BOUNCE_LIMIT} times.`, source: "soft-bounces" });
    await stopSequencesFor(db, { email: address }, "bounced", `The address failed ${SOFT_BOUNCE_LIMIT} times.`);
    return "suppressed";
  }
  if (message?.campaignLeadId) await postponeLead(db, message.campaignLeadId, now + 2 * DAY);
  return "held";
}
