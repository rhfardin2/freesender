/**
 * "Connect a Gmail / Microsoft inbox": the OAuth consent round trip.
 *
 *   GET /api/oauth/google/start        -> redirect to Google's consent screen
 *   GET /api/oauth/google/callback     <- Google returns here with ?code&state
 *   GET /api/oauth/microsoft/start
 *   GET /api/oauth/microsoft/callback
 *
 * Mount behind the login: `app.route("/api/oauth", oauthRoute)` after the
 * "signed-in only" middleware in src/worker/index.ts. The callback is a
 * top-level navigation, so the session cookie comes along.
 *
 * In each provider's app registration the redirect URI must be exactly
 * `${APP_URL}/api/oauth/<provider>/callback`.
 *
 * The callback never answers with JSON: it always ends in a redirect to the
 * Inboxes page, with `?connected=<address>` or `?oauth_error=<reason>`.
 */
import { Hono } from "hono";
import type { ConnectorKind } from "../../core/connectors/types";
import {
  GOOGLE_SCOPES,
  buildAuthorizationUrl,
  createOAuthState,
  exchangeAuthorizationCode,
  fetchAccountAddress,
  isOAuthProvider,
  missingScopes,
  verifyOAuthState,
  type OAuthClient,
  type OAuthCredentials,
  type OAuthProvider,
  type OAuthTokens,
} from "../../core/connectors/oauth";
import { isEmailAddress } from "../../core/content/html";
import { sealCredentials } from "../connectors";
import type { AppContext, Env } from "../env";
import { audit, createMailbox, getMailboxByAddress, getSettings, updateMailbox } from "../store";

/** The four secrets this route reads. Add them to `Env` in src/worker/env.ts. */
type OAuthEnv = Env & {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  MS_CLIENT_ID?: string;
  MS_CLIENT_SECRET?: string;
};

type ProviderSetup = {
  label: string;
  connector: Extract<ConnectorKind, "gmail" | "graph">;
  idName: keyof OAuthEnv & string;
  secretName: keyof OAuthEnv & string;
  /** Permissions the inbox cannot work without. */
  requiredScopes: readonly string[];
};

const SETUP: Record<OAuthProvider, ProviderSetup> = {
  google: {
    label: "Google",
    connector: "gmail",
    idName: "GOOGLE_CLIENT_ID",
    secretName: "GOOGLE_CLIENT_SECRET",
    // gmail.modify alone can read, label and send; gmail.send adds nothing the app needs on top.
    requiredScopes: GOOGLE_SCOPES.filter((scope) => scope.endsWith("/gmail.modify")),
  },
  microsoft: {
    label: "Microsoft",
    connector: "graph",
    idName: "MS_CLIENT_ID",
    secretName: "MS_CLIENT_SECRET",
    requiredScopes: ["Mail.Send", "Mail.ReadWrite"],
  },
};

/** Short, fixed reasons for `?oauth_error=`. Nothing from the provider is echoed into the URL. */
type OAuthFailure =
  | "denied"
  | "invalid_request"
  | "state_expired"
  | "bad_state"
  | "not_configured"
  | "exchange_failed"
  | "no_refresh_token"
  | "missing_permissions"
  | "no_address"
  | "address_in_use"
  | "save_failed";

function readClient(env: OAuthEnv, setup: ProviderSetup): { client: OAuthClient } | { missing: string[] } {
  const clientId = (env[setup.idName] as string | undefined)?.trim();
  const clientSecret = (env[setup.secretName] as string | undefined)?.trim();
  const missing = [...(clientId ? [] : [setup.idName]), ...(clientSecret ? [] : [setup.secretName])];
  return clientId && clientSecret ? { client: { clientId, clientSecret } } : { missing };
}

/**
 * @param fetchImpl how the provider is reached; tests pass a fake.
 */
export function createOAuthRoute(fetchImpl?: typeof fetch) {
  return new Hono<AppContext>()
    .get("/:provider/start", async (c) => {
      const provider = c.req.param("provider");
      if (!isOAuthProvider(provider)) return c.json({ error: "Not found." }, 404);
      const setup = SETUP[provider];
      const user = c.get("user");
      if (!user) return c.json({ error: "Please sign in." }, 401);

      const configured = readClient(c.env, setup);
      if ("missing" in configured) {
        return c.json(
          {
            error: `${setup.label} sign-in is not configured: ${configured.missing.join(" and ")} ${configured.missing.length > 1 ? "are" : "is"} not set. Add ${configured.missing.length > 1 ? "them" : "it"} with \`wrangler secret put\` (or in .dev.vars locally).`,
            missing: configured.missing,
          },
          503,
        );
      }

      const state = await createOAuthState(c.env.BETTER_AUTH_SECRET, provider, { subject: user.id });
      return c.redirect(
        buildAuthorizationUrl(provider, {
          clientId: configured.client.clientId,
          redirectUri: redirectUri(c.env, c.req.url, provider),
          state,
        }),
        302,
      );
    })

    .get("/:provider/callback", async (c) => {
      const provider = c.req.param("provider");
      if (!isOAuthProvider(provider)) return c.json({ error: "Not found." }, 404);
      const setup = SETUP[provider];
      const db = c.get("db");
      const user = c.get("user");
      if (!user) return c.json({ error: "Please sign in." }, 401);
      const fail = (reason: OAuthFailure) => c.redirect(`/inboxes?oauth_error=${reason}`, 302);

      // The owner pressed Cancel, or the provider refused the request.
      if (c.req.query("error")) return fail("denied");
      const code = c.req.query("code");
      if (!code) return fail("invalid_request");

      // Proves this browser session started the flow, for this provider, in the last 10 minutes.
      const state = await verifyOAuthState(c.env.BETTER_AUTH_SECRET, provider, c.req.query("state"), { subject: user.id });
      if (!state.ok) return fail(state.reason === "expired" ? "state_expired" : "bad_state");

      const configured = readClient(c.env, setup);
      if ("missing" in configured) return fail("not_configured");

      let tokens: OAuthTokens;
      try {
        tokens = await exchangeAuthorizationCode(
          provider,
          configured.client,
          { code, redirectUri: redirectUri(c.env, c.req.url, provider) },
          fetchImpl,
        );
      } catch (err) {
        console.error("oauth code exchange failed", provider, err instanceof Error ? err.message : String(err));
        return fail("exchange_failed");
      }
      // Without a refresh token the inbox would stop working within the hour.
      if (!tokens.refreshToken) return fail("no_refresh_token");
      if (missingScopes(tokens.scope, setup.requiredScopes).length) return fail("missing_permissions");

      let address: string;
      try {
        address = await fetchAccountAddress(provider, tokens.accessToken, fetchImpl);
      } catch (err) {
        console.error("oauth account lookup failed", provider, err instanceof Error ? err.message : String(err));
        return fail("no_address");
      }
      if (!isEmailAddress(address)) return fail("no_address");

      const credentials: OAuthCredentials = {
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt,
      };

      try {
        const sealed = await sealCredentials(c.env, credentials);
        const existing = await getMailboxByAddress(db, address);

        if (existing) {
          // Same address through another inbox type: switching types silently would lose its settings.
          if (existing.connector !== setup.connector) return fail("address_in_use");
          await updateMailbox(db, existing.id, {
            credentials: sealed,
            lastError: null,
            // An inbox that stopped because its connection was refused is usable
            // again, but it is never switched on from here: that stays the owner's click.
            ...(existing.status === "error" ? { status: "paused", statusReason: "Reconnected. Switch it on when you are ready." } : {}),
          });
          await audit(db, {
            actor: `user:${user.id}`,
            action: "mailbox.oauth_reconnect",
            entity: "mailbox",
            entityId: existing.id,
            detail: { address, connector: setup.connector },
          });
        } else {
          const defaults = await getSettings(db);
          const mailbox = await createMailbox(db, {
            address,
            fromName: defaults.senderName,
            connector: setup.connector,
            credentials: sealed,
            replyTo: null,
            forwardTo: null,
            dailyCap: defaults.defaultDailyCap,
            minGapSeconds: defaults.defaultMinGapSeconds,
            maxGapSeconds: Math.max(defaults.defaultMaxGapSeconds, defaults.defaultMinGapSeconds),
          });
          await audit(db, {
            actor: `user:${user.id}`,
            action: "mailbox.oauth_connect",
            entity: "mailbox",
            entityId: mailbox.id,
            detail: { address, connector: setup.connector },
          });
        }
      } catch (err) {
        console.error("oauth mailbox save failed", provider, err instanceof Error ? err.message : String(err));
        return fail("save_failed");
      }

      return c.redirect(`/inboxes?connected=${encodeURIComponent(address)}`, 302);
    });
}

/** `${APP_URL}/api/oauth/<provider>/callback`; the request's own origin when APP_URL is not set. */
function redirectUri(env: Env, requestUrl: string, provider: OAuthProvider): string {
  const base = (env.APP_URL?.trim() || new URL(requestUrl).origin).replace(/\/+$/, "");
  return `${base}/api/oauth/${provider}/callback`;
}

export const oauthRoute = createOAuthRoute();
