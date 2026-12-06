import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { DnsReport } from "../../core/deliverability/dns";

// ---------------------------------------------------------------------------
// better-auth tables. Property keys MUST match better-auth's field names
// exactly (its drizzle adapter resolves fields by key, not by column name).
// ---------------------------------------------------------------------------

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  twoFactorEnabled: integer("two_factor_enabled", { mode: "boolean" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("session_user_idx").on(t.userId)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("account_user_idx").on(t.userId)],
);

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
});

export const twoFactor = sqliteTable(
  "two_factor",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    verified: integer("verified", { mode: "boolean" }).default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: integer("locked_until", { mode: "timestamp_ms" }),
  },
  (t) => [index("two_factor_user_idx").on(t.userId), index("two_factor_secret_idx").on(t.secret)],
);

// ---------------------------------------------------------------------------
// App tables. Timestamps are integer milliseconds (never ISO text).
// ---------------------------------------------------------------------------

/** Key/value store for app-wide settings. One row, key "app", holds the Settings object. */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).$type<unknown>().notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Every decision worth explaining later: settings changes, approvals, and
 * (from phase 4) why a lead was sent, skipped or held.
 */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
    /** "user:<id>", "system", "api:<key id>" */
    actor: text("actor").notNull(),
    /** e.g. "settings.update", "campaign.approve", "send.skip" */
    action: text("action").notNull(),
    entity: text("entity"),
    entityId: text("entity_id"),
    detail: text("detail", { mode: "json" }).$type<Record<string, unknown>>(),
  },
  (t) => [index("audit_at_idx").on(t.at), index("audit_entity_idx").on(t.entity, t.entityId)],
);

// ---------------------------------------------------------------------------
// Phase 2: sending domains, inboxes, the message ledger, suppressions.
// ---------------------------------------------------------------------------

export const domains = sqliteTable("domains", {
  id: text("id").primaryKey(),
  /** The part after @ in a sending address, lower case. Subdomains are their own row. */
  name: text("name").notNull().unique(),
  /** DKIM selector to check, e.g. "s1112036" (SMTP2GO), "google", "selector1". */
  dkimSelector: text("dkim_selector"),
  /** A hostname on this same domain that points at the app (e.g. "go.example.com"), used for tracked links and unsubscribe links. */
  trackingHost: text("tracking_host"),
  dnsReport: text("dns_report", { mode: "json" }).$type<DnsReport>(),
  dnsCheckedAt: integer("dns_checked_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

export const mailboxes = sqliteTable(
  "mailboxes",
  {
    id: text("id").primaryKey(),
    address: text("address").notNull().unique(),
    fromName: text("from_name").notNull().default(""),
    domainId: text("domain_id")
      .notNull()
      .references(() => domains.id),
    /** "smtp2go" | "gmail" | "graph" | "smtp_imap" | "dryrun" */
    connector: text("connector").notNull(),
    /** Encrypted JSON (src/core/crypto.ts). Never sent to the browser. */
    credentials: text("credentials"),
    /**
     * active: may send. paused: switched off by the owner or an auto-pause rule.
     * retired: must never send again (e.g. lands in spam). error: needs reconnecting.
     */
    status: text("status").notNull().default("paused"),
    statusReason: text("status_reason"),
    replyTo: text("reply_to"),
    /** Where Email Routing forwards inbound mail for this address after the app has read it. */
    forwardTo: text("forward_to"),
    dailyCap: integer("daily_cap").notNull(),
    minGapSeconds: integer("min_gap_seconds").notNull(),
    maxGapSeconds: integer("max_gap_seconds").notNull(),
    signature: text("signature").notNull().default(""),
    lastError: text("last_error"),
    /** When this inbox was first switched on. The daily cap ramps up from here. */
    rampStartedAt: integer("ramp_started_at", { mode: "timestamp_ms" }),
    /** Opaque position for inbound polling (Gmail historyId, Graph delta links, IMAP UID). */
    inboundCursor: text("inbound_cursor"),
    /** Last inbound poll (ms). The poller takes the longest-waiting inboxes first. */
    lastPolledAt: integer("last_polled_at"),
    /** Polls in a row in which some new email could not be stored. The cursor waits until this reaches a limit. */
    inboundFailures: integer("inbound_failures").notNull().default(0),
    /** Send lock (ms): while in the future, one run owns this inbox's sending. Stops two sends going out back to back. */
    sendLeaseUntil: integer("send_lease_until"),
    /** A seed inbox only receives placement tests and warm-up; it never sends campaign email. */
    isSeed: integer("is_seed", { mode: "boolean" }).notNull().default(false),
    warmupEnabled: integer("warmup_enabled", { mode: "boolean" }).notNull().default(false),
    warmupDailyTarget: integer("warmup_daily_target").notNull().default(10),
    warmupStartedAt: integer("warmup_started_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("mailboxes_domain_idx").on(t.domainId)],
);

/**
 * One row per email sent or received, including everything imported from the
 * old scripts. This is the single ledger: threading, "has this address ever
 * been emailed", reply matching and delivery status all read from here.
 */
export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    /** "out" | "in" */
    direction: text("direction").notNull(),
    mailboxId: text("mailbox_id").references(() => mailboxes.id),
    fromAddress: text("from_address").notNull(),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull().default(""),
    /** RFC 5322 Message-ID with angle brackets. */
    messageId: text("message_id"),
    inReplyTo: text("in_reply_to"),
    /** Provider's own id (SMTP2GO email_id, Gmail id, Graph id). */
    providerId: text("provider_id"),
    providerThreadId: text("provider_thread_id"),
    /** out: "campaign" | "test" | "legacy". in: "reply" | "bounce" | "auto_reply" | "other". */
    kind: text("kind").notNull(),
    /** out: "sent" | "failed" | "unknown". in: "received". */
    status: text("status").notNull(),
    /** From provider events: "delivered" | "bounced_hard" | "bounced_soft" | "complained" | "rejected". */
    deliveryStatus: text("delivery_status"),
    deliveryDetail: text("delivery_detail"),
    /** When it was sent or received. */
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
    /** Plain-text body (inbound) or what was sent (outbound), capped. */
    bodyText: text("body_text"),
    /** R2 key of the raw inbound email. */
    rawKey: text("raw_key"),
    /** For inbound: the outbound message this answers, when it could be matched. */
    matchedMessageId: text("matched_message_id"),
    /** Inbound replies: what the reply means. Set by rules, by AI (optional) or by the owner. */
    category: text("category"),
    /** Inbound: when the owner opened it in the app. */
    readAt: integer("read_at", { mode: "timestamp_ms" }),
    /** Inbound: hidden from the inbox until then, and back as unread at the top when it passes. */
    snoozedUntil: integer("snoozed_until", { mode: "timestamp_ms" }),
    campaignId: text("campaign_id"),
    campaignLeadId: text("campaign_lead_id"),
    leadId: text("lead_id"),
    stepId: text("step_id"),
    variantId: text("variant_id"),
    /** Legacy import: the old lead id and the file the row came from. */
    legacyLeadId: text("legacy_lead_id"),
    source: text("source"),
    error: text("error"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("messages_message_id_idx").on(t.messageId),
    index("messages_provider_id_idx").on(t.providerId),
    index("messages_to_idx").on(t.toAddress),
    index("messages_from_idx").on(t.fromAddress),
    index("messages_at_idx").on(t.at),
    index("messages_mailbox_idx").on(t.mailboxId, t.direction, t.at),
    index("messages_campaign_idx").on(t.campaignId, t.direction),
    index("messages_inbox_idx").on(t.direction, t.kind, t.at),
  ],
);

export const suppressions = sqliteTable(
  "suppressions",
  {
    id: text("id").primaryKey(),
    /** "email" | "domain" */
    kind: text("kind").notNull(),
    /** Lower-case address or domain. */
    value: text("value").notNull(),
    /** "opt_out" | "bounce" | "complaint" | "replied" | "manual" */
    reason: text("reason").notNull(),
    note: text("note"),
    source: text("source"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("suppressions_kind_value_idx").on(t.kind, t.value)],
);

// ---------------------------------------------------------------------------
// Phase 3: leads.
// ---------------------------------------------------------------------------

export const leadLists = sqliteTable("lead_lists", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Which lists a lead is on. A lead can be on many (the same person uploaded in
 * two sheets). `leads.list_id` keeps the first list for display only.
 */
export const leadListMembers = sqliteTable(
  "lead_list_members",
  {
    listId: text("list_id")
      .notNull()
      .references(() => leadLists.id),
    leadId: text("lead_id")
      .notNull()
      .references(() => leads.id),
    addedAt: integer("added_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("lead_list_members_pk").on(t.listId, t.leadId), index("lead_list_members_lead_idx").on(t.leadId)],
);

export const leads = sqliteTable(
  "leads",
  {
    id: text("id").primaryKey(),
    /** Lower case. One row per address across all lists. */
    email: text("email").notNull().unique(),
    firstName: text("first_name").notNull().default(""),
    lastName: text("last_name").notNull().default(""),
    company: text("company").notNull().default(""),
    website: text("website").notNull().default(""),
    phone: text("phone").notNull().default(""),
    city: text("city").notNull().default(""),
    state: text("state").notNull().default(""),
    country: text("country").notNull().default(""),
    /** IANA zone, e.g. "America/Chicago". Null when it could not be worked out. */
    timezone: text("timezone"),
    /** Recipient's mail provider: "google" | "microsoft" | "yahoo" | "gateway" | "other" | "unknown". */
    provider: text("provider").notNull().default("unknown"),
    /** "unchecked" | "valid" | "risky" | "invalid" */
    verification: text("verification").notNull().default("unchecked"),
    verificationDetail: text("verification_detail"),
    /** Which version of the address checker last settled this address (VERIFY_VERSION); older ones are checked again. */
    verifyVersion: integer("verify_version").notNull().default(0),
    /** When the address check's hello went to this address (see probeEnabled in settings). */
    probedAt: integer("probed_at", { mode: "timestamp_ms" }),
    verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
    /** Every other spreadsheet column, usable as {{key}} in emails (e.g. email_1, demo). */
    custom: text("custom", { mode: "json" }).$type<Record<string, string>>().notNull(),
    listId: text("list_id").references(() => leadLists.id),
    notes: text("notes").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("leads_list_idx").on(t.listId), index("leads_verification_idx").on(t.verification), index("leads_verify_version_idx").on(t.verifyVersion)],
);

// ---------------------------------------------------------------------------
// Phase 4: campaigns, sequences, the per-lead state machine and send jobs.
// ---------------------------------------------------------------------------

export type CampaignSchedule = {
  /** "HH:MM" local to the recipient (or to `timezone` when timezoneMode is "fixed"). */
  start: string;
  end: string;
  /** 0 = Sunday … 6 = Saturday. */
  days: number[];
  timezoneMode: "recipient" | "fixed";
  /** Used for leads with no known zone, and for everyone in "fixed" mode. */
  timezone: string;
  skipUsHolidays: boolean;
};

export type GuardSnapshot = { blocks: { code: string; message: string }[]; warnings: { code: string; message: string }[] };

export const campaigns = sqliteTable("campaigns", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** "draft" | "active" | "paused" | "finished" | "archived" */
  status: text("status").notNull().default("draft"),
  statusReason: text("status_reason"),
  /** "every_wave": each day's emails wait for approval. "once": approving the start covers the whole sequence. */
  approvalMode: text("approval_mode").notNull().default("every_wave"),
  schedule: text("schedule", { mode: "json" }).$type<CampaignSchedule>().notNull(),
  startAt: integer("start_at", { mode: "timestamp_ms" }),
  dailyNewLeads: integer("daily_new_leads").notNull().default(50),
  /** "lead": a reply stops that lead. "domain": it stops everyone at the same company domain too. */
  stopOnReply: text("stop_on_reply").notNull().default("domain"),
  trackOpens: integer("track_opens", { mode: "boolean" }).notNull().default(false),
  trackClicks: integer("track_clicks", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const campaignSteps = sqliteTable(
  "campaign_steps",
  {
    id: text("id").primaryKey(),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id),
    /** 0 for the first email. */
    position: integer("position").notNull(),
    /** Days to wait after the previous step. Ignored for the first step. */
    delayDays: integer("delay_days").notNull().default(3),
    /** "reply": same thread as the previous email. "new": a fresh thread. */
    threadMode: text("thread_mode").notNull().default("reply"),
    noLink: integer("no_link", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [uniqueIndex("campaign_steps_position_idx").on(t.campaignId, t.position)],
);

export const stepVariants = sqliteTable(
  "step_variants",
  {
    id: text("id").primaryKey(),
    stepId: text("step_id")
      .notNull()
      .references(() => campaignSteps.id),
    campaignId: text("campaign_id").notNull(),
    label: text("label").notNull().default("A"),
    subject: text("subject").notNull().default(""),
    body: text("body").notNull().default(""),
    weight: integer("weight").notNull().default(1),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [index("step_variants_step_idx").on(t.stepId)],
);

export const campaignMailboxes = sqliteTable(
  "campaign_mailboxes",
  {
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id),
  },
  (t) => [uniqueIndex("campaign_mailboxes_idx").on(t.campaignId, t.mailboxId)],
);

export const campaignLeads = sqliteTable(
  "campaign_leads",
  {
    id: text("id").primaryKey(),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id),
    leadId: text("lead_id")
      .notNull()
      .references(() => leads.id),
    /** "active" | "paused" | "replied" | "bounced" | "unsubscribed" | "finished" | "stopped" */
    state: text("state").notNull().default("active"),
    stopReason: text("stop_reason"),
    stepsSent: integer("steps_sent").notNull().default(0),
    /** The inbox that sent step 1; follow-ups stay on it. */
    mailboxId: text("mailbox_id"),
    nextDueAt: integer("next_due_at", { mode: "timestamp_ms" }).notNull(),
    threadSubject: text("thread_subject"),
    lastMessageId: text("last_message_id"),
    references: text("references", { mode: "json" }).$type<string[]>(),
    providerThreadId: text("provider_thread_id"),
    addedAt: integer("added_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("campaign_leads_unique_idx").on(t.campaignId, t.leadId), index("campaign_leads_due_idx").on(t.campaignId, t.state, t.nextDueAt), index("campaign_leads_lead_idx").on(t.leadId)],
);

export const sendJobs = sqliteTable(
  "send_jobs",
  {
    id: text("id").primaryKey(),
    campaignId: text("campaign_id").notNull(),
    campaignLeadId: text("campaign_lead_id")
      .notNull()
      .references(() => campaignLeads.id),
    leadId: text("lead_id").notNull(),
    stepId: text("step_id").notNull(),
    stepIndex: integer("step_index").notNull(),
    variantId: text("variant_id"),
    mailboxId: text("mailbox_id").notNull(),
    /**
     * needs_approval → scheduled → claimed → sent
     * blocked (content guard), failed, cancelled, unknown (no answer from the provider; never re-sent blind).
     */
    state: text("state").notNull(),
    scheduledAt: integer("scheduled_at", { mode: "timestamp_ms" }).notNull(),
    /** Recipient-local date of the send; groups the approval queue. */
    waveDate: text("wave_date").notNull(),
    /** Generated once, here, and reused on every attempt. */
    messageIdHeader: text("message_id_header").notNull(),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    bodyText: text("body_text").notNull(),
    inReplyTo: text("in_reply_to"),
    references: text("references", { mode: "json" }).$type<string[]>(),
    guard: text("guard", { mode: "json" }).$type<GuardSnapshot>(),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    messageRowId: text("message_row_id"),
    /** Short code appended to own-site links (…/?r=code) so a visit can be tied to this email. */
    trackCode: text("track_code"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("send_jobs_track_code_idx").on(t.trackCode),
    // One job per lead per step, ever. This is what makes a double send impossible.
    uniqueIndex("send_jobs_unique_idx").on(t.campaignLeadId, t.stepId),
    index("send_jobs_mailbox_idx").on(t.mailboxId, t.state, t.scheduledAt),
    index("send_jobs_campaign_idx").on(t.campaignId, t.state),
    // The every-minute "which inboxes have something due" look (2026-12-02: it scanned the table and helped use up D1's free daily reads).
    index("send_jobs_due_idx").on(t.state, t.scheduledAt),
  ],
);

// Phase 5 adds two columns to `messages` (declared on the table above):
//   category — "interested" | "not_interested" | "out_of_office" | "wrong_person" | "do_not_contact" | "meeting_booked"
//   readAt   — when the owner opened the reply in the app

// ---------------------------------------------------------------------------
// Phase 6: tracking events.
// ---------------------------------------------------------------------------

export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    /** "click" | "open" | "visit" | "unsubscribe" */
    type: text("type").notNull(),
    jobId: text("job_id"),
    campaignId: text("campaign_id"),
    leadId: text("lead_id"),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
    /** Destination of a click, or the page path of a site visit. */
    url: text("url"),
    /** True for security scanners and link previewers. Kept for the record, left out of the counts. */
    automated: integer("automated", { mode: "boolean" }).notNull().default(false),
    userAgent: text("user_agent"),
  },
  (t) => [index("events_campaign_idx").on(t.campaignId, t.type), index("events_lead_idx").on(t.leadId, t.type), index("events_job_idx").on(t.jobId, t.type)],
);

// ---------------------------------------------------------------------------
// Phase 8: placement tests and warm-up.
// ---------------------------------------------------------------------------

export const placementTests = sqliteTable("placement_tests", {
  id: text("id").primaryKey(),
  subject: text("subject").notNull(),
  bodyText: text("body_text").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

export const placementResults = sqliteTable(
  "placement_results",
  {
    id: text("id").primaryKey(),
    testId: text("test_id")
      .notNull()
      .references(() => placementTests.id),
    senderMailboxId: text("sender_mailbox_id").notNull(),
    seedMailboxId: text("seed_mailbox_id").notNull(),
    /** The Message-ID the test email was sent with; the seed's copy is recognised by it. */
    messageId: text("message_id").notNull(),
    /** "sent" | "failed" | "arrived" */
    state: text("state").notNull(),
    /** Where the seed's provider filed it: "inbox" | "promotions" | "social" | "updates" | "spam" | "other". */
    folder: text("folder"),
    spf: text("spf"),
    dkim: text("dkim"),
    dmarc: text("dmarc"),
    error: text("error"),
    sentAt: integer("sent_at", { mode: "timestamp_ms" }),
    arrivedAt: integer("arrived_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("placement_results_test_idx").on(t.testId), index("placement_results_message_idx").on(t.messageId), index("placement_results_sender_idx").on(t.senderMailboxId)],
);

export const warmupMessages = sqliteTable(
  "warmup_messages",
  {
    id: text("id").primaryKey(),
    fromMailboxId: text("from_mailbox_id").notNull(),
    toMailboxId: text("to_mailbox_id").notNull(),
    messageId: text("message_id").notNull(),
    inReplyTo: text("in_reply_to"),
    subject: text("subject").notNull(),
    /** "sent" → "arrived" → ("reply_due" → "replied"), or "failed". */
    state: text("state").notNull(),
    /** Where it landed at the receiving inbox. "spam" means it was pulled back to the inbox. */
    folder: text("folder"),
    /** When the receiving inbox should answer, for the share of emails that get a reply. */
    replyDueAt: integer("reply_due_at", { mode: "timestamp_ms" }),
    sentAt: integer("sent_at", { mode: "timestamp_ms" }).notNull(),
    arrivedAt: integer("arrived_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("warmup_message_id_idx").on(t.messageId), index("warmup_from_idx").on(t.fromMailboxId, t.sentAt), index("warmup_due_idx").on(t.state, t.replyDueAt)],
);

// ---------------------------------------------------------------------------
// Phase 9: follow-up paths, API keys, outbound webhooks.
// ---------------------------------------------------------------------------

/** "When a lead in this campaign clicks / replies with category X, move them into that campaign." */
export const campaignTriggers = sqliteTable(
  "campaign_triggers",
  {
    id: text("id").primaryKey(),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id),
    /** "click" or "reply:<category>", e.g. "reply:interested". */
    event: text("event").notNull(),
    targetCampaignId: text("target_campaign_id")
      .notNull()
      .references(() => campaigns.id),
  },
  (t) => [uniqueIndex("campaign_triggers_idx").on(t.campaignId, t.event)],
);

export const apiKeys = sqliteTable("api_keys", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** First characters of the key, shown so the owner can tell keys apart. */
  prefix: text("prefix").notNull(),
  /** SHA-256 of the full key. The key itself is shown once and never stored. */
  hash: text("hash").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
});

export const webhooks = sqliteTable("webhooks", {
  id: text("id").primaryKey(),
  url: text("url").notNull(),
  /** Event types to send: "reply", "opt_out", "bounce", "complaint", "sent", "click", "paused". */
  events: text("events", { mode: "json" }).$type<string[]>().notNull(),
  /** Signs every delivery (X-Seq-Signature), so the receiver can check it came from this app. */
  secret: text("secret").notNull(),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    webhookId: text("webhook_id")
      .notNull()
      .references(() => webhooks.id),
    event: text("event").notNull(),
    payload: text("payload").notNull(),
    /** "pending" | "delivered" | "failed" */
    state: text("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }).notNull(),
    lastError: text("last_error"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("webhook_deliveries_due_idx").on(t.state, t.nextAttemptAt), index("webhook_deliveries_hook_idx").on(t.webhookId, t.createdAt)],
);
