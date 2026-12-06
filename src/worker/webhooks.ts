/** Outbound webhooks: each event is queued per subscriber, signed, delivered and retried with backoff. */
import { hmacSign } from "../core/crypto";
import type { Env } from "./env";
import type { AppEvent } from "./events";
import { activeWebhooksFor, claimDelivery, dueDeliveries, getWebhook, insertDelivery, updateDelivery, type Database } from "./store";

export const WEBHOOK_EVENTS = ["reply", "opt_out", "bounce", "complaint", "sent", "click", "paused", "inbox_problem", "warning"] as const;
const BACKOFF_MINUTES = [1, 5, 30, 120, 720];

/** https only, and never an address inside a private network. */
export function isSafeWebhookUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".")) return false;
  if (/^\[/.test(host) || /^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return false; // no raw IP addresses
  return true;
}

export async function queueWebhooks(_env: Env, db: Database, event: AppEvent): Promise<void> {
  const hooks = await activeWebhooksFor(db, event.type);
  if (hooks.length === 0) return;
  const payload = JSON.stringify({ event: event.type, at: new Date().toISOString(), data: event });
  for (const hook of hooks) await insertDelivery(db, hook.id, event.type, payload);
}

export async function deliverWebhooks(_env: Env, db: Database, now: number, fetchImpl: typeof fetch = fetch): Promise<{ delivered: number; failed: number }> {
  let delivered = 0;
  let failed = 0;
  for (const delivery of await dueDeliveries(db, now)) {
    if (!(await claimDelivery(db, delivery, now))) continue; // another run is posting it
    const hook = await getWebhook(db, delivery.webhookId);
    if (!hook || !hook.active || !isSafeWebhookUrl(hook.url)) {
      await updateDelivery(db, delivery.id, { state: "failed", lastError: "The webhook was removed or switched off." });
      continue;
    }
    let error: string | null = null;
    try {
      const res = await fetchImpl(hook.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Seq-Event": delivery.event,
          "X-Seq-Delivery": delivery.id,
          "X-Seq-Signature": `sha256=${await hmacSign(hook.secret, delivery.payload)}`,
        },
        body: delivery.payload,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status < 200 || res.status >= 300) error = `The endpoint answered ${res.status}.`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (!error) {
      await updateDelivery(db, delivery.id, { state: "delivered", attempts: delivery.attempts + 1, lastError: null });
      delivered += 1;
      continue;
    }
    const attempts = delivery.attempts + 1;
    const wait = BACKOFF_MINUTES[attempts - 1];
    await updateDelivery(db, delivery.id, wait === undefined ? { state: "failed", attempts, lastError: error.slice(0, 300) } : { attempts, lastError: error.slice(0, 300), nextAttemptAt: new Date(now + wait * 60_000) });
    failed += 1;
  }
  return { delivered, failed };
}
