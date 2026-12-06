export type FieldError = { path: string; message: string };

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly fields: FieldError[] = [],
    /** A list of things to fix, for actions that check several conditions at once. */
    readonly problems: string[] = [],
  ) {
    super(message);
  }
}

/** Longest wait for an answer. The slowest call (the Leads page address check, which reads websites) takes about 20 s. */
export const API_TIMEOUT_MS = 45_000;

/**
 * JSON fetch against the app's own API. Throws ApiError with the server's
 * message, or with status 0 when the server could not be reached or did not
 * answer in time, so no page waits for ever (2026-12-02).
 */
export async function api<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: init.method ?? "GET",
      credentials: "same-origin",
      headers: init.body === undefined ? undefined : { "Content-Type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? API_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof DOMException && err.name === "TimeoutError";
    throw new ApiError(timedOut ? "The app took too long to answer. Try again." : "Could not reach the app. Check your connection and try again.", 0);
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string; fields?: FieldError[]; problems?: string[] } | null;
    throw new ApiError(data?.error ?? `Request failed (${res.status})`, res.status, data?.fields ?? [], data?.problems ?? []);
  }
  return (await res.json()) as T;
}
