import { Hono } from "hono";
import { z } from "zod";
import { isEmailAddress } from "../../core/content/html";
import { isTimezone } from "../../core/leads/timezone";
import { localParts } from "../../core/sequencing/windows";
import { AVAILABLE_CONNECTORS, connectorFor, sealCredentials } from "../connectors";
import type { AppContext } from "../env";
import { runDnsCheck } from "../deliverability";
import { capToday } from "../sequencer";
import { sendTestEmail } from "../test-send";
import {
  audit,
  createMailbox,
  getDomain,
  getMailbox,
  getMailboxByAddress,
  getSettings,
  jobBuckets,
  smtp2goSentSince,
  isSuppressed,
  listMailboxViews,
  setDkimSelector,
  setTrackingHost,
  updateMailbox,
} from "../store";

const DNS_FRESH_MS = 7 * 24 * 60 * 60 * 1000;

const email = z.string().trim().toLowerCase().refine(isEmailAddress, "Enter a full email address");
const optionalEmail = z.union([email, z.literal("").transform(() => null), z.null()]).optional();
const selector = z
  .union([z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/, "Letters, digits, dots and dashes only"), z.literal("").transform(() => null), z.null()])
  .optional();
const host = z
  .union([z.string().trim().toLowerCase().regex(/^([a-z0-9-]+\.)+[a-z]{2,}$/, "Enter a hostname like go.example.com"), z.literal("").transform(() => null), z.null()])
  .optional();
const cap = z.number().int().min(1).max(500);
const gap = z.number().int().min(20).max(7200);

const hostname = z.string().trim().toLowerCase().regex(/^([a-z0-9-]+\.)+[a-z]{2,}$/, "Enter a server name like smtp.example.com");
const smtpImapSchema = z.object({
  smtpHost: hostname,
  smtpPort: z.number().int().refine((p) => p === 465 || p === 587 || p === 2525, "Use 465 or 587"),
  smtpSecure: z.enum(["tls", "starttls"]),
  imapHost: hostname,
  imapPort: z.number().int().refine((p) => p === 993 || p === 143, "Use 993"),
  username: z.string().trim().min(1).max(200),
  password: z.string().min(1).max(500),
});

const createSchema = z.object({
  address: email,
  fromName: z.string().trim().max(80).default(""),
  connector: z.enum(AVAILABLE_CONNECTORS as [string, ...string[]]),
  apiKey: z.string().trim().min(8).max(300).optional(),
  smtpImap: smtpImapSchema.optional(),
  forwardTo: optionalEmail,
  replyTo: optionalEmail,
  dkimSelector: selector,
  dailyCap: cap.optional(),
  minGapSeconds: gap.optional(),
  maxGapSeconds: gap.optional(),
  isSeed: z.boolean().optional(),
});

const patchSchema = z.object({
  fromName: z.string().trim().max(80).optional(),
  apiKey: z.string().trim().min(8).max(300).optional(),
  smtpImap: smtpImapSchema.optional(),
  isSeed: z.boolean().optional(),
  warmupEnabled: z.boolean().optional(),
  warmupDailyTarget: z.number().int().min(1).max(40).optional(),
  forwardTo: optionalEmail,
  replyTo: optionalEmail,
  dkimSelector: selector,
  trackingHost: host,
  signature: z.string().max(1000).optional(),
  dailyCap: cap.optional(),
  minGapSeconds: gap.optional(),
  maxGapSeconds: gap.optional(),
  status: z.enum(["active", "paused", "retired"]).optional(),
  statusReason: z.string().trim().max(300).optional(),
});

function fieldErrors(error: z.ZodError) {
  return error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

export const mailboxesRoute = new Hono<AppContext>()
  .get("/", async (c) => {
    const now = Date.now();
    // capToday: the limit the sender actually uses today, after ramp-up and the daily jitter.
    const db = c.get("db");
    const mailboxes = (await listMailboxViews(db, now)).map((m) => ({ ...m, capToday: capToday(m, now) }));
    // SMTP2GO plans are counted per month: show how much of it this app has used, when any inbox sends through it.
    let smtp2go: { sent: number; quota: number; since: number } | null = null;
    if (mailboxes.some((m) => m.connector === "smtp2go" && m.status !== "retired")) {
      const settings = await getSettings(db);
      const d = new Date(now);
      const since = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      if (settings.smtp2goMonthlyQuota > 0) smtp2go = { sent: await smtp2goSentSince(db, since), quota: settings.smtp2goMonthlyQuota, since };
    }
    return c.json({ mailboxes, connectors: AVAILABLE_CONNECTORS, smtp2go });
  })

  /**
   * What each inbox has booked for today and the next days, by day in the owner's
   * time zone: sent so far, approved and waiting for its time, and waiting for approval.
   */
  .get("/schedule", async (c) => {
    const db = c.get("db");
    const now = Date.now();
    const days = Math.min(Math.max(Number(c.req.query("days") ?? 7) || 7, 1), 14);
    const { timezone } = await getSettings(db);
    const tz = isTimezone(timezone) ? timezone : "UTC";
    const dates: string[] = [];
    for (let i = 0; i < days; i++) {
      const key = localParts(now + i * 86_400_000, tz).dateKey;
      if (!dates.includes(key)) dates.push(key);
    }
    const buckets = await jobBuckets(db, now - 86_400_000, now + days * 86_400_000);
    const byMailbox: Record<string, Record<string, { sent: number; scheduled: number; waiting: number }>> = {};
    for (const b of buckets) {
      const date = localParts(b.at, tz).dateKey;
      if (!dates.includes(date)) continue;
      const cell = ((byMailbox[b.mailboxId] ??= {})[date] ??= { sent: 0, scheduled: 0, waiting: 0 });
      if (b.state === "sent") cell.sent += b.n;
      else if (b.state === "needs_approval") cell.waiting += b.n;
      else cell.scheduled += b.n;
    }
    return c.json({ timezone: tz, dates, mailboxes: byMailbox });
  })

  .post("/", async (c) => {
    const parsed = createSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Check the highlighted fields.", fields: fieldErrors(parsed.error) }, 400);
    const input = parsed.data;
    const db = c.get("db");

    if (input.connector === "smtp2go") {
      const missing = [];
      if (!input.apiKey) missing.push({ path: "apiKey", message: "Paste the SMTP2GO API key" });
      if (!input.forwardTo) missing.push({ path: "forwardTo", message: "Say where replies should be forwarded" });
      if (missing.length) return c.json({ error: "Check the highlighted fields.", fields: missing }, 400);
    }
    if (input.connector === "smtp_imap" && !input.smtpImap) {
      return c.json({ error: "Enter the mail server details.", fields: [{ path: "smtpImap.smtpHost", message: "Enter the SMTP and IMAP server details" }] }, 400);
    }
    if (await getMailboxByAddress(db, input.address)) {
      return c.json({ error: "That address is already added.", fields: [{ path: "address", message: "Already added" }] }, 409);
    }

    const defaults = await getSettings(db);
    const minGap = input.minGapSeconds ?? defaults.defaultMinGapSeconds;
    const maxGap = Math.max(input.maxGapSeconds ?? defaults.defaultMaxGapSeconds, minGap);
    const mailbox = await createMailbox(db, {
      address: input.address,
      fromName: input.fromName || defaults.senderName,
      connector: input.connector,
      credentials:
        input.connector === "smtp_imap" && input.smtpImap
          ? await sealCredentials(c.env, input.smtpImap)
          : input.apiKey
            ? await sealCredentials(c.env, { apiKey: input.apiKey })
            : null,
      replyTo: input.replyTo ?? null,
      forwardTo: input.forwardTo ?? null,
      dailyCap: input.dailyCap ?? defaults.defaultDailyCap,
      minGapSeconds: minGap,
      maxGapSeconds: maxGap,
    });
    if (input.dkimSelector) await setDkimSelector(db, mailbox.domainId, input.dkimSelector);
    if (input.isSeed) await updateMailbox(db, mailbox.id, { isSeed: true, statusReason: "Seed inbox: it only receives placement tests and warm-up." });
    await audit(db, { actor: `user:${c.get("user")!.id}`, action: "mailbox.create", entity: "mailbox", entityId: mailbox.id, detail: { address: mailbox.address, connector: mailbox.connector } });
    return c.json({ id: mailbox.id }, 201);
  })

  .patch("/:id", async (c) => {
    const db = c.get("db");
    const mailbox = await getMailbox(db, c.req.param("id"));
    if (!mailbox) return c.json({ error: "Inbox not found." }, 404);
    const parsed = patchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Check the highlighted fields.", fields: fieldErrors(parsed.error) }, 400);
    const input = parsed.data;

    const patch: Parameters<typeof updateMailbox>[2] = {};
    if (input.fromName !== undefined) patch.fromName = input.fromName;
    if (input.forwardTo !== undefined) patch.forwardTo = input.forwardTo;
    if (input.replyTo !== undefined) patch.replyTo = input.replyTo;
    if (input.signature !== undefined) patch.signature = input.signature;
    if (input.dailyCap !== undefined) patch.dailyCap = input.dailyCap;
    if (input.minGapSeconds !== undefined) patch.minGapSeconds = input.minGapSeconds;
    if (input.maxGapSeconds !== undefined) patch.maxGapSeconds = input.maxGapSeconds;
    const minGap = patch.minGapSeconds ?? mailbox.minGapSeconds;
    const maxGap = patch.maxGapSeconds ?? mailbox.maxGapSeconds;
    if (maxGap < minGap) {
      return c.json({ error: "Check the highlighted fields.", fields: [{ path: "maxGapSeconds", message: "Longest gap must be at least the shortest gap" }] }, 400);
    }
    if (input.apiKey) {
      patch.credentials = await sealCredentials(c.env, { apiKey: input.apiKey });
      patch.lastError = null;
    }
    if (input.smtpImap && mailbox.connector === "smtp_imap") {
      patch.credentials = await sealCredentials(c.env, input.smtpImap);
      patch.lastError = null;
    }
    if (input.isSeed !== undefined) patch.isSeed = input.isSeed;
    if (input.warmupDailyTarget !== undefined) patch.warmupDailyTarget = input.warmupDailyTarget;
    if (input.warmupEnabled !== undefined) {
      patch.warmupEnabled = input.warmupEnabled;
      if (input.warmupEnabled && !mailbox.warmupStartedAt) patch.warmupStartedAt = new Date();
    }
    if (input.dkimSelector !== undefined) await setDkimSelector(db, mailbox.domainId, input.dkimSelector);
    if (input.trackingHost !== undefined) await setTrackingHost(db, mailbox.domainId, input.trackingHost);

    if (input.status && input.status !== mailbox.status) {
      if (input.status === "active") {
        // The sender setup gate: an inbox only goes live on clean, recent DNS.
        const domain = await getDomain(db, mailbox.domainId);
        const report = domain?.dnsReport;
        const blocker =
          mailbox.status === "retired"
            ? "This inbox is retired. Set it to paused first if you really want it back."
            : mailbox.connector !== "dryrun" && !mailbox.credentials && !patch.credentials
              ? "Add the credentials first."
              : !report
                ? "Run the DNS check first."
                : report.overall === "fail"
                  ? "The DNS check has failures. Fix them and check again."
                  : mailbox.connector !== "dryrun" && report.checks.dkim?.status !== "pass"
                    ? "DKIM is not confirmed yet. Enter the DKIM selector, then run the DNS check again."
                    : Date.now() - report.checkedAt > DNS_FRESH_MS
                    ? "The DNS check is more than 7 days old. Run it again."
                    : null;
        if (blocker) return c.json({ error: blocker }, 409);
        patch.statusReason = null;
        // The daily cap ramps up from the first time an inbox is switched on.
        if (!mailbox.rampStartedAt) patch.rampStartedAt = new Date();
      } else {
        patch.statusReason = input.statusReason || (input.status === "retired" ? "Retired by you." : "Paused by you.");
      }
      patch.status = input.status;
    }

    await updateMailbox(db, mailbox.id, patch);
    await audit(db, {
      actor: `user:${c.get("user")!.id}`,
      action: patch.status ? `mailbox.${patch.status}` : "mailbox.update",
      entity: "mailbox",
      entityId: mailbox.id,
      detail: { fields: Object.keys(input).filter((k) => k !== "apiKey" && k !== "smtpImap"), keyChanged: Boolean(input.apiKey || input.smtpImap) },
    });
    return c.json({ ok: true });
  })

  .post("/:id/check-dns", async (c) => {
    const db = c.get("db");
    const mailbox = await getMailbox(db, c.req.param("id"));
    if (!mailbox) return c.json({ error: "Inbox not found." }, 404);
    const report = await runDnsCheck(db, mailbox);
    return c.json(report);
  })

  .post("/:id/health", async (c) => {
    const db = c.get("db");
    const mailbox = await getMailbox(db, c.req.param("id"));
    if (!mailbox) return c.json({ error: "Inbox not found." }, 404);
    let result;
    try {
      result = await (await connectorFor(c.env, db, mailbox)).healthCheck();
    } catch (err) {
      result = { ok: false as const, needsReconnect: true, error: err instanceof Error ? err.message : String(err) };
    }
    if (result.ok) {
      await updateMailbox(db, mailbox.id, { lastError: null });
    } else {
      await updateMailbox(db, mailbox.id, {
        lastError: result.error,
        ...(result.needsReconnect && mailbox.status === "active"
          ? { status: "error", statusReason: "The connection was refused. Re-enter the credentials." }
          : {}),
      });
    }
    return c.json(result);
  })

  /** One real email through this inbox, to an address the owner types. */
  .post("/:id/test-send", async (c) => {
    const db = c.get("db");
    const mailbox = await getMailbox(db, c.req.param("id"));
    if (!mailbox) return c.json({ error: "Inbox not found." }, 404);
    if (mailbox.status === "retired") return c.json({ error: "This inbox is retired and cannot send." }, 409);
    const parsed = z.object({ to: email }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Enter the address to send the test to.", fields: fieldErrors(parsed.error) }, 400);
    const to = parsed.data.to;
    if (await isSuppressed(db, to)) return c.json({ error: "That address is on the do-not-contact list." }, 409);

    const result = await sendTestEmail(c.env, db, mailbox, {
      to,
      subject: "Test from FreeSender",
      text: `This is a test email sent from ${mailbox.address}.\n\nIf you can read it, this inbox can send. In Gmail, open "Show original" to confirm SPF, DKIM and DMARC all say PASS.`,
    });
    await audit(db, { actor: `user:${c.get("user")!.id}`, action: "mailbox.test_send", entity: "mailbox", entityId: mailbox.id, detail: { ok: result.ok } });
    return c.json(result);
  });
