/**
 * OAuth 2.0 authorization-code flow for the two API inbox types:
 * Google (Gmail API) and Microsoft (identity platform v2, tenant `common`,
 * Microsoft Graph). Platform-free: fetch, WebCrypto and URL only.
 *
 * Three parts:
 *   1. the signed `state` and the authorization URL (start of the flow),
 *   2. code exchange, token refresh and "which address is this" (callback),
 *   3. a token source the Gmail and Graph connectors share: it keeps the access
 *      token fresh, retries once after a 401 and reports new credentials so the
 *      caller can store them.
 */
import { hmacSign, hmacVerify } from "../crypto";

export type OAuthProvider = "google" | "microsoft";

export type OAuthClient = { clientId: string; clientSecret: string };

/** What is stored (encrypted) for a Gmail or Microsoft inbox. */
export type OAuthCredentials = {
  refreshToken: string;
  accessToken?: string;
  /** Epoch milliseconds at which `accessToken` stops working. */
  expiresAt?: number;
};

export type OAuthTokens = {
  accessToken: string;
  /** Google only returns one on consent; Microsoft returns a new one on every refresh. */
  refreshToken?: string;
  expiresAt: number;
  /** Space-separated scopes the provider actually granted, when it says. */
  scope?: string;
};

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.modify",
  "openid",
  "email",
] as const;

export const MICROSOFT_SCOPES = ["offline_access", "Mail.Send", "Mail.ReadWrite", "User.Read"] as const;

type ProviderConfig = {
  label: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: readonly string[];
  /** Provider-specific authorization parameters. */
  authorizeParams: Record<string, string>;
};

const PROVIDERS: Record<OAuthProvider, ProviderConfig> = {
  google: {
    label: "Google",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: GOOGLE_SCOPES,
    // offline + consent: the only combination that reliably returns a refresh token.
    authorizeParams: { access_type: "offline", prompt: "consent" },
  },
  microsoft: {
    label: "Microsoft",
    authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    scopes: MICROSOFT_SCOPES,
    // select_account: without it Microsoft silently reuses the signed-in account,
    // which makes connecting a second mailbox impossible.
    authorizeParams: { response_mode: "query", prompt: "select_account" },
  },
};

export function isOAuthProvider(value: string): value is OAuthProvider {
  return value === "google" || value === "microsoft";
}

// --- errors --------------------------------------------------------------------

/** Error codes after which only a new consent by the owner helps. */
const RECONNECT_CODES = new Set(["invalid_grant", "interaction_required", "consent_required", "login_required"]);
/** Error codes that mean the app registration itself is wrong. */
const CONFIG_CODES = new Set(["invalid_client", "unauthorized_client", "invalid_scope", "unsupported_grant_type"]);

export class OAuthError extends Error {
  /** The provider's `error` value, or `network` / `invalid_response`. */
  readonly code: string;
  /** HTTP status of the token endpoint, 0 when no answer came back. */
  readonly status: number;

  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = "OAuthError";
    this.code = code;
    this.status = status;
  }

  /** The refresh token was revoked or expired: the owner must connect the inbox again. */
  get needsReconnect(): boolean {
    return RECONNECT_CODES.has(this.code);
  }

  /** Nothing to wait for: reconnecting or fixing the client id/secret is required. */
  get permanent(): boolean {
    return this.needsReconnect || CONFIG_CODES.has(this.code);
  }
}

// --- signed state --------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(input: string): Uint8Array {
  const standard = input.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

type StatePayload = {
  /** provider */
  p: OAuthProvider;
  /** nonce */
  n: string;
  /** expiry, epoch ms */
  e: number;
  /** who started the flow (user id), when bound */
  s?: string;
};

export type OAuthStateOptions = {
  /** Lifetime of the state. Default 10 minutes. */
  ttlMs?: number;
  /** Binds the state to whoever started the flow (the signed-in user's id). */
  subject?: string;
  now?: number;
};

export type OAuthStateCheck =
  | { ok: true; nonce: string; expiresAt: number }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "wrong_provider" | "wrong_subject" };

const STATE_TTL_MS = 10 * 60 * 1000;

/**
 * `<payload>.<signature>`: a base64url JSON payload (provider, random nonce,
 * expiry, optional subject) and its HMAC-SHA256. Nothing is stored
 * server-side; the callback proves the flow started here by checking the
 * signature, the expiry, the provider and the subject.
 */
export async function createOAuthState(secret: string, provider: OAuthProvider, options: OAuthStateOptions = {}): Promise<string> {
  const nonce = new Uint8Array(16);
  crypto.getRandomValues(nonce);
  const payload: StatePayload = {
    p: provider,
    n: toBase64Url(nonce),
    e: (options.now ?? Date.now()) + (options.ttlMs ?? STATE_TTL_MS),
    ...(options.subject ? { s: options.subject } : {}),
  };
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  return `${body}.${await hmacSign(secret, `oauth-state.${body}`)}`;
}

export async function verifyOAuthState(
  secret: string,
  provider: OAuthProvider,
  state: string | null | undefined,
  options: { subject?: string; now?: number } = {},
): Promise<OAuthStateCheck> {
  const [body, signature, extra] = (state ?? "").split(".");
  if (!body || !signature || extra !== undefined) return { ok: false, reason: "malformed" };
  // Signature first: nothing inside the payload is trusted before it passes.
  if (!(await hmacVerify(secret, `oauth-state.${body}`, signature))) return { ok: false, reason: "bad_signature" };

  let payload: StatePayload;
  try {
    payload = JSON.parse(decoder.decode(fromBase64Url(body))) as StatePayload;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (typeof payload?.e !== "number" || typeof payload.n !== "string") return { ok: false, reason: "malformed" };
  if (payload.p !== provider) return { ok: false, reason: "wrong_provider" };
  if ((options.now ?? Date.now()) >= payload.e) return { ok: false, reason: "expired" };
  if ((payload.s ?? null) !== (options.subject ?? null)) return { ok: false, reason: "wrong_subject" };
  return { ok: true, nonce: payload.n, expiresAt: payload.e };
}

// --- authorization URL -----------------------------------------------------------

export type AuthorizationRequest = {
  clientId: string;
  redirectUri: string;
  state: string;
  /** Pre-fills the account chooser, e.g. when reconnecting a known inbox. */
  loginHint?: string;
};

export function buildAuthorizationUrl(provider: OAuthProvider, request: AuthorizationRequest): string {
  const config = PROVIDERS[provider];
  const url = new URL(config.authorizeUrl);
  url.searchParams.set("client_id", request.clientId);
  url.searchParams.set("redirect_uri", request.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", config.scopes.join(" "));
  for (const [key, value] of Object.entries(config.authorizeParams)) url.searchParams.set(key, value);
  url.searchParams.set("state", request.state);
  if (request.loginHint) url.searchParams.set("login_hint", request.loginHint);
  return url.toString();
}

// --- token endpoint --------------------------------------------------------------

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number | string;
  scope?: string;
  error?: string;
  error_description?: string;
};

const TOKEN_TIMEOUT_MS = 30_000;

async function tokenRequest(
  provider: OAuthProvider,
  params: Record<string, string>,
  fetchImpl: typeof fetch,
  now: number,
): Promise<OAuthTokens> {
  const config = PROVIDERS[provider];
  let res: Response;
  try {
    res = await fetchImpl(config.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    throw new OAuthError(`Could not reach ${config.label} to get a token: ${err instanceof Error ? err.message : String(err)}`, "network", 0);
  }
  const json = (await res.json().catch(() => null)) as TokenResponse | null;
  if (!res.ok || json?.error) {
    const code = json?.error ?? (res.status >= 500 ? "server_error" : "invalid_response");
    // The description never contains the token or the secret; keep it short anyway.
    const detail = (json?.error_description ?? `HTTP ${res.status}`).split(/\r?\n/)[0]!.slice(0, 200);
    throw new OAuthError(`${config.label} refused the token request (${code}): ${detail}`, code, res.status);
  }
  if (!json?.access_token) {
    throw new OAuthError(`${config.label} answered without an access token.`, "invalid_response", res.status);
  }
  const seconds = Number(json.expires_in);
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token || undefined,
    expiresAt: now + (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000,
    scope: json.scope || undefined,
  };
}

/** Callback step: trade the one-time `code` for tokens. Throws `OAuthError`. */
export async function exchangeAuthorizationCode(
  provider: OAuthProvider,
  client: OAuthClient,
  input: { code: string; redirectUri: string },
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<OAuthTokens> {
  return tokenRequest(
    provider,
    {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    },
    fetchImpl,
    now,
  );
}

/** A new access token from the stored refresh token. Throws `OAuthError`. */
export async function refreshAccessToken(
  provider: OAuthProvider,
  client: OAuthClient,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<OAuthTokens> {
  return tokenRequest(
    provider,
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    },
    fetchImpl,
    now,
  );
}

/**
 * Scopes from `required` the provider did not grant (Google lets the user
 * untick individual permissions on the consent screen). Microsoft may return
 * scopes as full URIs (`https://graph.microsoft.com/Mail.Send`), so the last
 * path segment is compared too, case-insensitively. Empty when the provider
 * did not report scopes at all.
 */
export function missingScopes(granted: string | undefined, required: readonly string[]): string[] {
  if (!granted) return [];
  const have = new Set<string>();
  for (const scope of granted.split(/\s+/).filter(Boolean)) {
    have.add(scope.toLowerCase());
    have.add(scope.slice(scope.lastIndexOf("/") + 1).toLowerCase());
  }
  return required.filter((scope) => !have.has(scope.toLowerCase()));
}

/**
 * The email address of the account that just consented: Google's OpenID
 * userinfo, or Graph `/me` (`mail`, else `userPrincipalName`). Lower-cased.
 */
export async function fetchAccountAddress(provider: OAuthProvider, accessToken: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const url =
    provider === "google"
      ? "https://openidconnect.googleapis.com/v1/userinfo"
      : "https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName";
  const label = PROVIDERS[provider].label;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${accessToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Could not reach ${label} to read the account address: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) throw new Error(`${label} would not say which account this is (HTTP ${res.status}).`);
  const json = (await res.json().catch(() => null)) as { email?: string; mail?: string | null; userPrincipalName?: string } | null;
  const address = (provider === "google" ? json?.email : json?.mail || json?.userPrincipalName)?.trim().toLowerCase();
  if (!address || !address.includes("@")) throw new Error(`${label} did not return an email address for this account.`);
  return address;
}

// --- token source for the connectors ---------------------------------------------

export type TokenSourceOptions = OAuthClient & {
  fetch?: typeof fetch;
  /**
   * Called after every refresh with the credentials to store (the new access
   * token and, for Microsoft, the rotated refresh token). Errors thrown here
   * are ignored: the token in hand works whether or not it was saved.
   */
  onCredentials?: (next: OAuthCredentials) => void | Promise<void>;
  now?: () => number;
  /** Per-request timeout for API calls made through `request`. */
  timeoutMs?: number;
};

/**
 * How one API call ended:
 *   token    - no usable access token, so nothing was sent to the API;
 *   network  - the request left but no answer came back;
 *   response - the API answered (any status).
 */
export type ApiAttempt =
  | { stage: "token"; error: OAuthError }
  | { stage: "network"; error: Error }
  | { stage: "response"; response: Response };

export type AuthorizedClient = {
  /**
   * One API call with a Bearer token. Refreshes first when the token is
   * missing or about to expire, and once more after a 401 (a 401 means the
   * API did not act on the request, so repeating it is safe).
   */
  request(url: string, init?: RequestInit): Promise<ApiAttempt>;
  /** Like `request`, but throws unless the API answered. For reads. */
  call(url: string, init?: RequestInit): Promise<Response>;
  /** The credentials as they are now (after any refresh). */
  credentials(): OAuthCredentials;
};

/** Refresh this long before the stated expiry, to cover clock skew and slow requests. */
const EXPIRY_MARGIN_MS = 60_000;

export function createAuthorizedClient(provider: OAuthProvider, credentials: OAuthCredentials, options: TokenSourceOptions): AuthorizedClient {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 60_000;
  let current: OAuthCredentials = { ...credentials };
  // Concurrent callers share one refresh instead of racing to rotate the token.
  let refreshing: Promise<string> | null = null;

  function refresh(): Promise<string> {
    refreshing ??= (async () => {
      const tokens = await refreshAccessToken(provider, options, current.refreshToken, fetchImpl, now());
      current = {
        refreshToken: tokens.refreshToken ?? current.refreshToken,
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt,
      };
      try {
        await options.onCredentials?.({ ...current });
      } catch {
        // Saving failed; the token itself is still good for this run.
      }
      return tokens.accessToken;
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  async function accessToken(): Promise<string> {
    if (current.accessToken && current.expiresAt && current.expiresAt - now() > EXPIRY_MARGIN_MS) return current.accessToken;
    return refresh();
  }

  function asOAuthError(err: unknown): OAuthError {
    return err instanceof OAuthError ? err : new OAuthError(err instanceof Error ? err.message : String(err), "network", 0);
  }

  async function send(url: string, init: RequestInit, token: string): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return fetchImpl(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
  }

  async function request(url: string, init: RequestInit = {}): Promise<ApiAttempt> {
    let token: string;
    try {
      token = await accessToken();
    } catch (err) {
      return { stage: "token", error: asOAuthError(err) };
    }

    let response: Response;
    try {
      response = await send(url, init, token);
    } catch (err) {
      return { stage: "network", error: err instanceof Error ? err : new Error(String(err)) };
    }
    if (response.status !== 401) return { stage: "response", response };

    // The token was refused (revoked early, or the clock is off). One fresh token, one more try.
    await response.body?.cancel().catch(() => {});
    try {
      token = await refresh();
    } catch (err) {
      return { stage: "token", error: asOAuthError(err) };
    }
    try {
      return { stage: "response", response: await send(url, init, token) };
    } catch (err) {
      return { stage: "network", error: err instanceof Error ? err : new Error(String(err)) };
    }
  }

  return {
    request,
    async call(url, init) {
      const attempt = await request(url, init);
      if (attempt.stage === "response") return attempt.response;
      throw attempt.error;
    },
    credentials: () => ({ ...current }),
  };
}
