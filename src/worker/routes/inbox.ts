import { Hono } from "hono";
import { z } from "zod";
import type { OutboundMessage } from "../../core/connectors/types";
import { domainOf } from "../../core/content/html";
import { newMessageId } from "../../core/ids";
import { connectorFor } from "../connectors";
import type { AppContext } from "../env";
import {
  addSuppression,
  applyTrigger,
  audit,
  conversationWith,
  getLeadByEmail,
  getMailbox,
  getMessage,
  getSettings,
  HARD_SUPPRESSION_REASONS,
  inboxCounts,
  insertMessage,
  isSuppressed,
  leadCampaigns,
  listConversations,
  listInbox,
  markConversationRead,
  saveSettings,
  snoozeConversation,
  SHADOW_KINDS,
  type MessageRow,
  stopSequencesFor,
  updateMessage,
} from "../store";

const CATEGORIES = ["interested", "not_interested", "out_of_office", "wrong_person", "do_not_contact", "meeting_booked"] as const;
const VIEWS = ["replies", "unread", "auto", "bounces", "other", "snoozed", "all"] as const;
/** Same rule as the store's list: never opened, or opened before a snooze that has run out. */
/** An email that came in and belongs in the inbox. Hello mail (the address check) is a shadow and is never shown. */
const SHADOW = new Set<string>(Object.values(SHADOW_KINDS));
function inInbox(m: MessageRow | null): m is MessageRow {
  return m !== null && m.direction === "in" && !SHADOW.has(m.kind);
}
const isUnread = (m: { readAt: Date | null; snoozedUntil: Date | null }, now: number) =>
  !m.readAt || (m.snoozedUntil !== null && m.snoozedUntil.getTime() <= now && m.readAt.getTime() < m.snoozedUntil.getTime());
/** Reasons that mean "never write to this address again", even by hand. */
const HARD_STOPS = new Set<string>(HARD_SUPPRESSION_REASONS);

export const inboxRoute = new Hono<AppContext>()
  .get("/", async (c) => {
    const q = c.req.query();
    const view = (VIEWS as readonly string[]).includes(q.view ?? "") ? (q.view as (typeof VIEWS)[number]) : "replies";
    return c.json(await listInbox(c.get("db"), { view, category: q.category || undefined, search: q.search || undefined, limit: Number(q.limit ?? 50) || 50, offset: Number(q.offset ?? 0) || 0 }));
  })
  .get("/counts", async (c) => {
    const db = c.get("db");
    const [counts, settings] = await Promise.all([inboxCounts(db), getSettings(db)]);
    return c.json({ ...counts, starred: { total: settings.starred.length, unread: 0 } });
  })
  /** The same mail as conversations: one row per person, like a messaging app. */
  .get("/conversations", async (c) => {
    const q = c.req.query();
    const view = (VIEWS as readonly string[]).includes(q.view ?? "") ? (q.view as (typeof VIEWS)[number]) : "replies";
    const category = (CATEGORIES as readonly string[]).includes(q.category ?? "") ? q.category : undefined;
    const db = c.get("db");
    const { starred } = await getSettings(db);
    return c.json(
      await listConversations(db, {
        view,
        starred,
        starredOnly: q.starred === "1",
        category,
        campaignId: q.campaignId || undefined,
        search: q.search || undefined,
        limit: Number(q.limit ?? 50) || 50,
        offset: Number(q.offset ?? 0) || 0,
      }),
    );
  })

  /**
   * Is a sent email in the sending inbox's own Sent folder? Proof, on Google's or Microsoft's side,
   * that a reply really went out. true / false / null (this kind of inbox cannot tell, or it could not be read).
   */
  .get("/sent-check/:id", async (c) => {
    const db = c.get("db");
    const message = await getMessage(db, c.req.param("id"));
    if (!message || message.direction !== "out" || SHADOW.has(message.kind)) return c.json({ error: "Message not found." }, 404);
    const mailbox = message.mailboxId ? await getMailbox(db, message.mailboxId) : null;
    if (!mailbox || !message.messageId) return c.json({ found: null, inbox: mailbox?.address ?? null });
    let found: boolean | null = null;
    try {
      found = (await (await connectorFor(c.env, db, mailbox)).findSent?.(message.messageId)) ?? null;
    } catch {
      found = null;
    }
    return c.json({ found, inbox: mailbox.address });
  })

  .get("/:id", async (c) => {
    const db = c.get("db");
    const message = await getMessage(db, c.req.param("id"));
    if (!inInbox(message)) return c.json({ error: "Message not found." }, 404);
    const [conversation, lead, suppression, mailbox] = await Promise.all([
      conversationWith(db, message.fromAddress),
      getLeadByEmail(db, message.fromAddress),
      isSuppressed(db, message.fromAddress),
      message.mailboxId ? getMailbox(db, message.mailboxId) : null,
    ]);
    const campaigns = lead ? await leadCampaigns(db, lead.id) : [];
    return c.json({
      message: {
        id: message.id,
        fromAddress: message.fromAddress,
        toAddress: message.toAddress,
        subject: message.subject,
        kind: message.kind,
        category: message.category,
        readAt: message.readAt,
        unread: isUnread(message, Date.now()),
        snoozedUntil: message.snoozedUntil && message.snoozedUntil.getTime() > Date.now() ? message.snoozedUntil : null,
        at: message.at,
        hasRaw: Boolean(message.rawKey),
      },
      conversation,
      lead: lead
        ? {
            id: lead.id,
            firstName: lead.firstName,
            lastName: lead.lastName,
            company: lead.company,
            website: lead.website,
            phone: lead.phone,
            city: lead.city,
            state: lead.state,
            country: lead.country,
            timezone: lead.timezone,
            notes: lead.notes,
            verification: lead.verification,
          }
        : null,
      campaigns,
      inbox: mailbox ? { id: mailbox.id, address: mailbox.address, fromName: mailbox.fromName, status: mailbox.status } : null,
      suppression: suppression ? { reason: suppression.reason, note: suppression.note } : null,
      canReply: !suppression || !HARD_STOPS.has(suppression.reason),
    });
  })

  /** Opening a conversation reads all of it; "unread" marks only its newest message, as a reminder. */
  .post("/:id/read-thread", async (c) => {
    const db = c.get("db");
    const message = await getMessage(db, c.req.param("id"));
    if (!inInbox(message)) return c.json({ error: "Message not found." }, 404);
    const parsed = z.object({ read: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Say read or unread." }, 400);
    if (parsed.data.read) return c.json({ ok: true, changed: await markConversationRead(db, message.fromAddress) });
    await updateMessage(db, message.id, { readAt: null });
    return c.json({ ok: true, changed: 1 });
  })

  /** Stars (pins to the top) or unstars everyone's conversation with this person. */
  .post("/:id/star", async (c) => {
    const db = c.get("db");
    const message = await getMessage(db, c.req.param("id"));
    if (!inInbox(message)) return c.json({ error: "Message not found." }, 404);
    const parsed = z.object({ starred: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Say starred or not." }, 400);
    const address = message.fromAddress.trim().toLowerCase();
    const settings = await getSettings(db);
    const rest = settings.starred.filter((a) => a !== address);
    if (parsed.data.starred && rest.length >= 2000) return c.json({ error: "You can star up to 2,000 people. Unstar a few first." }, 400);
    await saveSettings(db, { ...settings, starred: parsed.data.starred ? [address, ...rest] : rest });
    return c.json({ ok: true, starred: parsed.data.starred });
  })

  /** Snoozes the whole conversation with this person (null wakes it now). */
  .post("/:id/snooze-thread", async (c) => {
    const db = c.get("db");
    const message = await getMessage(db, c.req.param("id"));
    if (!inInbox(message)) return c.json({ error: "Message not found." }, 404);
    const now = Date.now();
    const parsed = z
      .object({ until: z.number().int().refine((t) => t > now && t <= now + 180 * 86_400_000, "Pick a time in the next 180 days.").nullable() })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "Pick a time." }, 400);
    return c.json({ ok: true, changed: await snoozeConversation(db, message.fromAddress, parsed.data.until, message.id, now) });
  })

  /** The original email, exactly as it arrived. */
  .get("/:id/raw", async (c) => {
    const message = await getMessage(c.get("db"), c.req.param("id"));
    if (!message?.rawKey) return c.json({ error: "No stored original for this message." }, 404);
    const object = await c.env.RAW.get(message.rawKey);
    if (!object) return c.json({ error: "The stored original is missing." }, 404);
    return new Response(object.body, { headers: { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `attachment; filename="${message.id}.eml"`, "X-Content-Type-Options": "nosniff" } });
  })

  .patch("/:id", async (c) => {
    const db = c.get("db");
    const message = await getMessage(db, c.req.param("id"));
    if (!inInbox(message)) return c.json({ error: "Message not found." }, 404);
    const now = Date.now();
    const parsed = z
      .object({
        category: z.enum(CATEGORIES).nullable().optional(),
        read: z.boolean().optional(),
        /** Hide it until then (ms since 1970, at most 180 days ahead); null wakes it now. */
        snoozeUntil: z
          .number()
          .int()
          .refine((t) => t > now && t <= now + 180 * 86_400_000, "Pick a time in the next 180 days.")
          .nullable()
          .optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "That change is not valid." }, 400);
    const { category, read, snoozeUntil } = parsed.data;
    await updateMessage(db, message.id, {
      ...(category !== undefined ? { category } : {}),
      ...(read !== undefined ? { readAt: read ? new Date() : null } : {}),
      // When the snooze runs out it counts as unread again (read before it woke = unread; see the store).
      ...(snoozeUntil !== undefined ? { snoozedUntil: snoozeUntil === null ? null : new Date(snoozeUntil) } : {}),
    });
    if (category === "do_not_contact" && message.category !== "do_not_contact") {
      // Also the address that was emailed, when the reply came from a different one.
      const original = message.matchedMessageId ? await getMessage(db, message.matchedMessageId) : null;
      const people = [...new Set([message.fromAddress, ...(original?.direction === "out" ? [original.toAddress] : [])])];
      for (const address of people) {
        await addSuppression(db, { kind: "email", value: address, reason: "opt_out", note: "Marked do-not-contact in the replies inbox.", source: "dashboard" });
        await stopSequencesFor(db, { email: address }, "unsubscribed", "Marked do-not-contact.");
      }
      await audit(db, { actor: `user:${c.get("user")!.id}`, action: "suppression.add", entity: "suppression", detail: { reason: "opt_out", via: "inbox" } });
    }
    else if (category && category !== message.category) await applyTrigger(db, message.campaignId, message.leadId, `reply:${category}`);
    return c.json({ ok: true });
  })

  /** Answer from the app, in the same thread, through the inbox that received the reply. */
  .post("/:id/reply", async (c) => {
    const db = c.get("db");
    const message = await getMessage(db, c.req.param("id"));
    if (!inInbox(message)) return c.json({ error: "Message not found." }, 404);
    const parsed = z.object({ text: z.string().trim().min(1, "Write a reply first.").max(20_000) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "Write a reply first." }, 400);

    const suppression = await isSuppressed(db, message.fromAddress);
    if (suppression && HARD_STOPS.has(suppression.reason)) {
      return c.json({ error: `This address is on the do-not-contact list (${suppression.reason.replace("_", " ")}), so the app will not write to it.` }, 409);
    }
    const mailbox = message.mailboxId ? await getMailbox(db, message.mailboxId) : null;
    if (!mailbox) return c.json({ error: "The inbox that received this message is no longer connected." }, 409);
    if (mailbox.status === "retired") return c.json({ error: "That inbox is retired and cannot send." }, 409);

    const outbound: OutboundMessage = {
      messageId: newMessageId(domainOf(mailbox.address)),
      from: { address: mailbox.address, name: mailbox.fromName || undefined },
      to: { address: message.fromAddress },
      replyTo: mailbox.replyTo ?? undefined,
      subject: /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`,
      text: parsed.data.text,
      inReplyTo: message.messageId ?? undefined,
      references: [message.inReplyTo, message.messageId].filter((v): v is string => Boolean(v)),
      providerThreadId: message.providerThreadId ?? undefined,
    };
    let result;
    try {
      result = await (await connectorFor(c.env, db, mailbox)).send(outbound);
    } catch (err) {
      result = { ok: false as const, kind: "permanent" as const, error: err instanceof Error ? err.message : String(err) };
    }
    await insertMessage(db, {
      direction: "out",
      mailboxId: mailbox.id,
      fromAddress: mailbox.address,
      toAddress: message.fromAddress,
      subject: outbound.subject,
      messageId: outbound.messageId,
      inReplyTo: outbound.inReplyTo ?? null,
      providerId: result.ok ? result.providerId : null,
      providerThreadId: result.ok ? (result.providerThreadId ?? null) : null,
      kind: "manual",
      status: result.ok ? "sent" : result.kind === "unknown" ? "unknown" : "failed",
      deliveryStatus: null,
      deliveryDetail: null,
      at: new Date(),
      bodyText: outbound.text,
      rawKey: null,
      matchedMessageId: message.id,
      legacyLeadId: null,
      source: mailbox.connector === "dryrun" ? "dry-run" : null,
      error: result.ok ? null : result.error,
      campaignId: message.campaignId,
      campaignLeadId: message.campaignLeadId,
      leadId: message.leadId,
    });
    if (!message.readAt) await updateMessage(db, message.id, { readAt: new Date() });
    await audit(db, { actor: `user:${c.get("user")!.id}`, action: "inbox.reply", entity: "message", entityId: message.id, detail: { ok: result.ok } });
    if (!result.ok) return c.json({ error: result.kind === "unknown" ? `No clear answer from the mail provider (${result.error}). Check the Sent folder before trying again.` : `Not sent: ${result.error}` }, 502);
    return c.json({ ok: true, dryRun: mailbox.connector === "dryrun" });
  });
