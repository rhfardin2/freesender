import type { createAuth } from "./auth";
import type { MailboxDO } from "./mailbox-do";
import type { Database } from "./store";

export type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Signs login sessions. Set with `wrangler secret put BETTER_AUTH_SECRET`. */
  BETTER_AUTH_SECRET: string;
  /** 32 random bytes, base64. Encrypts stored mailbox credentials. */
  CREDENTIALS_KEY: string;
  /** Public origin of the dashboard, e.g. https://seq.example.com */
  APP_URL?: string;
  /** Other addresses the dashboard is also served at (comma-separated), e.g. the workers.dev link after moving to a custom domain. Sign-in works there too. */
  ALSO_ORIGINS?: string;
  /** Raw inbound emails, uploads, exports. */
  RAW: R2Bucket;
  /** One timer object per inbox; wakes at the second the next email is due. */
  MAILBOX: DurableObjectNamespace<MailboxDO>;
  /** Shared secret SMTP2GO sends as "Authorization: Bearer …" on its webhooks. */
  SMTP2GO_WEBHOOK_SECRET?: string;
  /** Where inbound mail goes when it is for an address the app does not know. */
  INBOUND_FALLBACK_FORWARD?: string;
  /** Google OAuth client (type "Web application") for Gmail inboxes. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Microsoft Entra app registration for Outlook / Microsoft 365 inboxes. */
  MS_CLIENT_ID?: string;
  MS_CLIENT_SECRET?: string;
  /** Optional. Turns on AI reply sorting and reply drafts. */
  ANTHROPIC_API_KEY?: string;
  /** Optional. Model for the AI helpers; defaults to claude-opus-5-5. */
  AI_MODEL?: string;
  /** Shared secret for the satellite Workers in other Cloudflare accounts. */
  SATELLITE_SECRET?: string;
  /** Optional. Telegram bot token for alerts; the chat id is set in Settings. */
  TELEGRAM_BOT_TOKEN?: string;
  /** Optional. When set, creating the owner account needs this code (any public deploy). */
  SETUP_CODE?: string;
};

export type Auth = ReturnType<typeof createAuth>;
export type AuthUser = Auth["$Infer"]["Session"]["user"];
export type AuthSession = Auth["$Infer"]["Session"]["session"];

export type Variables = {
  db: Database;
  auth: Auth;
  user: AuthUser | null;
  session: AuthSession | null;
};

export type AppContext = { Bindings: Env; Variables: Variables };
