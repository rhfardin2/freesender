import { z } from "zod";

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM");

/** Saved answers for the replies inbox, at most 30. */
export const replyTemplatesSchema = z
  .array(z.object({ name: z.string().trim().min(1, "Give it a name").max(60), body: z.string().trim().min(1, "Write the reply").max(5000) }))
  .max(30, "Keep it to 30 saved replies");

/**
 * App-wide defaults. Inboxes and campaigns can override the sending numbers;
 * these are what a new one starts with.
 */
export const settingsSchema = z
  .object({
    senderName: z.string().trim().max(80).default(""),
    /** Shown at the bottom of every email. Required before any real send (CAN-SPAM). */
    postalAddress: z.string().trim().max(300).default(""),
    optOutLine: z.string().trim().max(200).default('Reply "stop" and I won\'t email again'),
    timezone: z.string().trim().min(1).max(64).default("Asia/Dhaka"),

    defaultDailyCap: z.number().int().min(1).max(500).default(30),
    defaultMinGapSeconds: z.number().int().min(20).max(3600).default(60),
    defaultMaxGapSeconds: z.number().int().min(20).max(7200).default(180),
    sendWindowStart: hhmm.default("09:00"),
    sendWindowEnd: hhmm.default("11:00"),
    weekdaysOnly: z.boolean().default(true),

    /** Campaign emails per sending domain in 24 hours, across all its inboxes. 0 means no limit beyond each inbox's own. */
    domainDailyCap: z.number().int().min(0).max(5000).default(0),
    /** Campaign emails to one company (recipient domain, webmail excluded) in 24 hours. 0 means no limit. */
    companyDailyCap: z.number().int().min(0).max(50).default(2),
    /** The SMTP2GO plan's emails per month, for the usage meter on the Inboxes page. 0 hides it. */
    smtp2goMonthlyQuota: z.number().int().min(0).max(10_000_000).default(10_000),

    /** Pause a campaign when its bounce rate passes this (after 50 sends). */
    bouncePauseCampaignPct: z.number().min(0.5).max(20).default(3),
    /** Pause an inbox when its 24-hour bounce rate passes this. */
    bouncePauseInboxPct: z.number().min(0.5).max(20).default(5),

    openTrackingDefault: z.boolean().default(false),

    /** Where to post a short alert when someone replies (Slack-style incoming webhook: JSON {"text": "…"}). */
    alertWebhookUrl: z.union([z.literal(""), z.string().trim().url().startsWith("https://", "Use an https:// address").max(500)]).default(""),
    /** Telegram chat to alert (the bot token itself is the TELEGRAM_BOT_TOKEN Worker secret). */
    telegramChatId: z.union([z.literal(""), z.string().trim().regex(/^-?\d{3,20}$|^@\w{4,40}$/, "A number like 123456789, or @channelname")]).default(""),

    /**
     * Your own sites, one domain per line (e.g. yoursite.com). Links to them stay direct and get a short
     * code instead of a redirect, and the small script on those sites reports the visit.
     */
    ownSiteDomains: z.string().max(2000).default(""),

    /** Share of warm-up emails that get an answer from the receiving inbox, in percent. */
    warmupReplyPct: z.number().int().min(0).max(100).default(30),

    /**
     * Saved answers for the replies inbox. Merge tags such as {{first_name|there}} are filled from the lead.
     * Written only through PUT /api/settings/reply-templates, so saving the settings form never undoes a change made there.
     */
    replyTemplates: replyTemplatesSchema.default([]),

    /**
     * People the owner starred in the replies inbox (lower-cased addresses), pinned at the top.
     * Written only through POST /api/inbox/:id/star, so saving the settings form never undoes a star.
     */
    starred: z.array(z.string().trim().toLowerCase().min(3).max(320)).max(2000).default([]),

    /**
     * Address check (2026-12-02): before a lead's first campaign email, a short hello goes out from a
     * throwaway inbox (the owner's SMTP2GO burner). A hard bounce blocks the address, so it never reaches
     * the campaign inboxes. Off until switched on with an inbox chosen.
     */
    probeEnabled: z.boolean().default(false),
    probeMailboxId: z.string().trim().max(64).default(""),
    /** Hellos per day from that inbox. */
    probeDailyCap: z.number().int().min(1).max(1000).default(50),
    /** How long after its hello a lead may get its first campaign email (bounce reports come within minutes to hours). */
    /** Half hours allowed: the owner waits 1.5 hours (2026-12-02); almost every bounce comes back within the first hour. */
    probeWaitHours: z.number().min(0.5).max(72).multipleOf(0.5).default(12),
    /** Send every waiting hello as fast as the inbox allows (every minute, up to 25 a run) instead of spreading them over the day. */
    probeFast: z.boolean().default(false),
    probeSubject: z.string().trim().min(1, "Write a subject").max(120).default("quick q"),
    probeBody: z.string().trim().min(1, "Write the hello").max(2000).default("hey {{first_name|there}},\n\nis this the best email to reach {{company|you}}?\n\nthanks"),

    /** Content guard. */
    guardMaxLinks: z.number().int().min(0).max(5).default(1),
    guardBlockPrices: z.boolean().default(true),
    /** One phrase per line. An email containing any of them is blocked. */
    guardBannedPhrases: z.string().max(2000).default("I came across"),
  })
  .refine((s) => s.defaultMaxGapSeconds >= s.defaultMinGapSeconds, {
    path: ["defaultMaxGapSeconds"],
    message: "Maximum gap must be at least the minimum gap",
  })
  .refine((s) => !s.probeEnabled || s.probeMailboxId !== "", {
    path: ["probeMailboxId"],
    message: "Choose the inbox that sends the hellos",
  })
  .refine((s) => s.sendWindowEnd > s.sendWindowStart, {
    path: ["sendWindowEnd"],
    message: "The window must end after it starts",
  });

export type Settings = z.infer<typeof settingsSchema>;

export function defaultSettings(): Settings {
  return settingsSchema.parse({});
}
