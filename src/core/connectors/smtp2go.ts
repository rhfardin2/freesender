import { formatAddress, textToHtml } from "../content/html";
import type { Connector, FetchResult, HealthResult, OutboundMessage, SendResult } from "./types";

export type Smtp2goCredentials = { apiKey: string };

export type Smtp2goOptions = {
  fetch?: typeof fetch;
  /** e.g. https://api.smtp2go.com/v3 (default), or the us-/eu-/au- regional base. */
  apiBase?: string;
  timeoutMs?: number;
};

type SendResponse = {
  data?: {
    succeeded?: number;
    failed?: number;
    failures?: unknown[];
    email_id?: string;
    error?: string;
    error_code?: string;
  };
  error?: string;
  error_code?: string;
};

function hasLineBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

/** The JSON body for POST /email/send. Exported so tests can check it exactly. */
export function buildSmtp2goPayload(message: OutboundMessage) {
  const headers: { header: string; value: string }[] = [
    { header: "Message-ID", value: message.messageId },
    { header: "Reply-To", value: message.replyTo ?? message.from.address },
  ];
  if (message.inReplyTo) {
    const references = message.references?.length ? message.references : [message.inReplyTo];
    headers.push({ header: "In-Reply-To", value: message.inReplyTo });
    headers.push({ header: "References", value: references.join(" ") });
  }
  for (const [header, value] of Object.entries(message.headers ?? {})) {
    headers.push({ header, value });
  }
  const fields = [message.from.address, message.to.address, message.subject, ...headers.flatMap((h) => [h.header, h.value])];
  if (fields.some(hasLineBreak)) {
    throw new Error("A header, address or subject contains a line break.");
  }
  return {
    sender: formatAddress(message.from.address, message.from.name),
    to: [message.to.address],
    subject: message.subject,
    text_body: message.text,
    html_body: message.html ?? textToHtml(message.text),
    custom_headers: headers,
  };
}

/**
 * Sending through the SMTP2GO HTTP API. Replies and bounces do not come back
 * through this connector: replies arrive by Cloudflare Email Routing and
 * bounce/spam events by SMTP2GO webhook.
 */
export function createSmtp2goConnector(credentials: Smtp2goCredentials, options: Smtp2goOptions = {}): Connector {
  const fetchImpl = options.fetch ?? fetch;
  const apiBase = (options.apiBase ?? "https://api.smtp2go.com/v3").replace(/\/$/, "");
  const timeoutMs = options.timeoutMs ?? 60_000;

  async function post(body: unknown): Promise<{ status: number; json: SendResponse | null }> {
    const res = await fetchImpl(`${apiBase}/email/send`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        accept: "application/json",
        "X-Smtp2go-Api-Key": credentials.apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await res.json().catch(() => null)) as SendResponse | null;
    return { status: res.status, json };
  }

  function describe(json: SendResponse | null, status: number): string {
    const data = json?.data;
    const code = data?.error_code ?? json?.error_code;
    const text = data?.error ?? json?.error;
    if (code || text) return [code, text].filter(Boolean).join(": ").slice(0, 300);
    if (data?.failures?.length) return JSON.stringify(data.failures).slice(0, 300);
    return `SMTP2GO answered ${status}`;
  }

  return {
    kind: "smtp2go",

    async send(message: OutboundMessage): Promise<SendResult> {
      let payload: ReturnType<typeof buildSmtp2goPayload>;
      try {
        payload = buildSmtp2goPayload(message);
      } catch (err) {
        return { ok: false, kind: "permanent", error: err instanceof Error ? err.message : String(err) };
      }

      let status: number;
      let json: SendResponse | null;
      try {
        ({ status, json } = await post(payload));
      } catch (err) {
        // The request may or may not have reached SMTP2GO. Never re-send blind.
        return { ok: false, kind: "unknown", error: `No answer from SMTP2GO: ${err instanceof Error ? err.message : String(err)}` };
      }

      if (status === 200) {
        const data = json?.data;
        if (data?.succeeded === 1 && !data.failures?.length && data.email_id) {
          return { ok: true, providerId: data.email_id };
        }
        // A clear refusal is final. A 200 whose body cannot be read may well have been accepted: never treat it as failed.
        if (data && (data.failures?.length || data.succeeded === 0)) return { ok: false, kind: "permanent", error: describe(json, status) };
        return { ok: false, kind: "unknown", error: `SMTP2GO answered 200 but its reply could not be read (${describe(json, status)}). Check its activity log before sending again.` };
      }
      if (status === 429) return { ok: false, kind: "retryable", error: describe(json, status) };
      if (status >= 500) return { ok: false, kind: "unknown", error: describe(json, status) };
      return { ok: false, kind: "permanent", error: describe(json, status) };
    },

    async fetchInbound(cursor: string | null): Promise<FetchResult> {
      return { messages: [], cursor };
    },

    /**
     * Posts an empty body: a working key is refused for the missing fields
     * (400), a bad or disabled key for authentication (401/403). Nothing is
     * sent either way.
     */
    async healthCheck(): Promise<HealthResult> {
      try {
        const { status, json } = await post({});
        if (status === 401 || status === 403) {
          return { ok: false, needsReconnect: true, error: `SMTP2GO rejected the API key (${describe(json, status)}).` };
        }
        if (status === 400 || status === 200) return { ok: true };
        return { ok: false, needsReconnect: false, error: describe(json, status) };
      } catch (err) {
        return { ok: false, needsReconnect: false, error: `Could not reach SMTP2GO: ${err instanceof Error ? err.message : String(err)}` };
      }
    },
  };
}
