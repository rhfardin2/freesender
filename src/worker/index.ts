import { Hono } from "hono";
import { isDatabaseLimit } from "./db-limit";
import { appUrl, createAuth, trustedOrigins } from "./auth";
import { runCron } from "./cron";
import { handleEmail } from "./email-handler";
import type { AppContext } from "./env";
import { campaignsRoute, jobsRoute } from "./routes/campaigns";
import { deliverabilityRoute } from "./routes/deliverability";
import { hooksRoute } from "./routes/hooks";
import { inboxRoute } from "./routes/inbox";
import { leadsRoute } from "./routes/leads";
import { importRoute, messagesRoute, suppressionsRoute } from "./routes/ledger";
import { mailboxesRoute } from "./routes/mailboxes";
import { oauthRoute } from "./routes/oauth";
import { aiRoute, backupRoute, keysRoute, webhooksRoute } from "./routes/platform";
import { reportsRoute } from "./routes/reports";
import { auditRoute, settingsRoute } from "./routes/settings";
import { trackingRoute } from "./routes/tracking";
import { countUsers, createDb, findApiKey, rememberAppOrigin } from "./store";

const app = new Hono<AppContext>();

app.onError((err, c) => {
  console.error("unhandled", err);
  if (isDatabaseLimit(err)) {
    return c.json({ error: "The database has used up its daily allowance on Cloudflare's free plan. It resets at midnight UTC, or at once on the Workers Paid plan." }, 503);
  }
  return c.json({ error: "Something went wrong on the server." }, 500);
});

// Tracked links, the open pixel, unsubscribe and the visit beacon. Public: each request carries a signed token.
app.route("/t", trackingRoute);

// Per-request context. Secrets are checked here so a missing one fails loudly
// instead of producing unsigned sessions or unencrypted credentials.
app.use("/api/*", async (c, next) => {
  if (!c.env.BETTER_AUTH_SECRET || !c.env.CREDENTIALS_KEY) {
    return c.json(
      { error: "Server is missing BETTER_AUTH_SECRET or CREDENTIALS_KEY. See .dev.vars.example." },
      500,
    );
  }
  const db = createDb(c.env.DB);
  const auth = createAuth(c.env, db, c.req.url);
  c.set("db", db);
  c.set("auth", auth);
  const result = await auth.api.getSession({ headers: c.req.raw.headers });
  c.set("user", result?.user ?? null);
  c.set("session", result?.session ?? null);
  // Without APP_URL, remember the address the owner uses, for unsubscribe links in emails sent by the cron.
  if (result?.user && !appUrl(c.env)) await rememberAppOrigin(db, new URL(c.req.url).origin);

  // An API key (for scripts and agents) signs in as a limited stand-in for the owner.
  if (!result?.user) {
    const bearer = /^Bearer\s+(seq_[a-z0-9]{20,})$/i.exec(c.req.header("authorization") ?? "")?.[1];
    const key = bearer ? await findApiKey(db, bearer) : null;
    if (key) {
      if (!apiKeyMay(c.req.method, c.req.path)) {
        return c.json({ error: "An API key cannot do this. Approving and starting sends, inboxes, settings and keys need the owner signed in." }, 403);
      }
      c.set("user", { id: `api:${key.id}`, name: key.name, email: "" } as never);
    }
  }
  await next();
});

/**
 * What a script holding an API key may do: prepare everything (leads,
 * campaigns, sequences, the queue) and read results. It may never approve or
 * start sending, touch inboxes or settings, or reply to anyone.
 */
function apiKeyMay(method: string, path: string): boolean {
  const read = /^\/api\/(leads|campaigns|reports|suppressions|inbox|messages|deliverability)(\/|$)/;
  if (method === "GET") return read.test(path) && !path.endsWith("/raw");
  const write: [string, RegExp][] = [
    ["POST", /^\/api\/leads\/(import|verify)$/],
    ["PATCH", /^\/api\/leads\/[\w-]+$/],
    ["POST", /^\/api\/suppressions$/],
    ["POST", /^\/api\/campaigns$/],
    ["PATCH", /^\/api\/campaigns\/[\w-]+$/],
    ["PUT", /^\/api\/campaigns\/[\w-]+\/(sequence|mailboxes|triggers)$/],
    ["POST", /^\/api\/campaigns\/[\w-]+\/(leads|plan)$/],
    // Stopping a lead only ever sends less. Resuming one is the owner's call.
    ["POST", /^\/api\/campaigns\/[\w-]+\/leads\/[\w-]+\/stop$/],
    ["PATCH", /^\/api\/jobs\/[\w-]+$/],
    ["POST", /^\/api\/jobs\/[\w-]+\/(rerender|cancel)$/],
  ];
  return write.some(([m, pattern]) => m === method && pattern.test(path));
}

// Cookie-authenticated writes must come from the dashboard itself.
app.use("/api/*", async (c, next) => {
  const method = c.req.method;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
  if (c.req.path.startsWith("/api/auth/")) return next(); // better-auth checks its own origins
  const origin = c.req.header("origin");
  if (origin && !trustedOrigins(c.env, c.req.url).includes(origin)) {
    return c.json({ error: "Request came from an origin this app does not trust." }, 403);
  }
  await next();
});

// --- public ----------------------------------------------------------------

app.get("/api/health", (c) => c.json({ ok: true }));

app.get("/api/setup/status", async (c) => {
  const users = await countUsers(c.get("db"));
  return c.json({ needsSetup: users === 0, codeRequired: users === 0 && Boolean(c.env.SETUP_CODE) });
});

app.on(["GET", "POST"], "/api/auth/*", (c) => c.get("auth").handler(c.req.raw));

// Provider webhooks authenticate with their own shared secret, not a login.
app.route("/api/hooks", hooksRoute);

// --- signed-in only --------------------------------------------------------

app.use("/api/*", async (c, next) => {
  if (!c.get("user")) return c.json({ error: "Please sign in." }, 401);
  await next();
});

app.get("/api/me", (c) => {
  const user = c.get("user")!;
  return c.json({
    id: user.id,
    name: user.name,
    email: user.email,
    twoFactorEnabled: Boolean(user.twoFactorEnabled),
  });
});

app.route("/api/settings", settingsRoute);
app.route("/api/audit", auditRoute);
app.route("/api/mailboxes", mailboxesRoute);
app.route("/api/suppressions", suppressionsRoute);
app.route("/api/import", importRoute);
app.route("/api/messages", messagesRoute);
app.route("/api/leads", leadsRoute);
app.route("/api/campaigns", campaignsRoute);
app.route("/api/jobs", jobsRoute);
app.route("/api/inbox", inboxRoute);
app.route("/api/reports", reportsRoute);
app.route("/api/oauth", oauthRoute);
app.route("/api/deliverability", deliverabilityRoute);
app.route("/api/keys", keysRoute);
app.route("/api/webhooks", webhooksRoute);
app.route("/api/ai", aiRoute);
app.route("/api/backup", backupRoute);

app.all("/api/*", (c) => c.json({ error: "Not found." }, 404));

export default {
  fetch: app.fetch,
  email: (message, env) => handleEmail(message, env),
  scheduled: (_controller, env, ctx) => ctx.waitUntil(runCron(env)),
} satisfies ExportedHandler<AppContext["Bindings"]>;

export { MailboxDO } from "./mailbox-do";

