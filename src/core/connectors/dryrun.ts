import type { Connector, FetchResult, HealthResult, OutboundMessage, SendResult } from "./types";

/**
 * Sends nothing. Every message is handed to `record` so the caller can store
 * it and show exactly what would have gone out. Default in local dev, in
 * tests and for previews.
 */
export function createDryRunConnector(
  record: (message: OutboundMessage) => void | Promise<void>,
): Connector {
  let n = 0;
  return {
    kind: "dryrun",
    async send(message: OutboundMessage): Promise<SendResult> {
      await record(message);
      n += 1;
      return { ok: true, providerId: `dryrun-${n}`, providerThreadId: message.providerThreadId };
    },
    async fetchInbound(cursor: string | null): Promise<FetchResult> {
      return { messages: [], cursor };
    },
    async healthCheck(): Promise<HealthResult> {
      return { ok: true };
    },
  };
}
