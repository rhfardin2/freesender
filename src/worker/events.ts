/**
 * Things that happened which the owner (or another system) may want to hear
 * about: replies, bounces, opt-outs, sends. Phase 9 adds outbound webhooks
 * to the same entry point.
 */
import type { Env } from "./env";
import { getSettings, type Database } from "./store";

export type AppEvent =
  | { type: "reply"; from: string; subject: string; snippet: string; category: string | null; campaign: string | null }
  | { type: "opt_out"; address: string; via: string }
  | { type: "bounce"; address: string; hard: boolean; detail: string | null }
  | { type: "complaint"; address: string }
  | { type: "sent"; to: string; campaign: string | null; step: number }
  | { type: "click"; address: string; url: string; campaign: string | null }
  | { type: "paused"; what: "campaign" | "inbox" | "domain"; name: string; reason: string }
  /** An inbox cannot send or receive (sign-in expired, key revoked) and was switched off. */
  | { type: "inbox_problem"; inbox: string; detail: string }
  /** Something worth a look before it becomes a pause: complaints nearing the limit, DNS that broke. */
  | { type: "warning"; subject: string; detail: string };

function alertText(event: AppEvent): string | null {
  switch (event.type) {
    case "reply":
      return `Reply from ${event.from}${event.category ? ` (${event.category.replace(/_/g, " ")})` : ""}${event.campaign ? ` · ${event.campaign}` : ""}\n${event.subject}\n${event.snippet}`;
    case "complaint":
      return `Spam complaint from ${event.address}. They are now on the do-not-contact list.`;
    case "paused":
      return `Paused ${event.what} "${event.name}": ${event.reason}`;
    case "inbox_problem":
      return `Inbox ${event.inbox} was switched off: ${event.detail}\nReconnect it on the Inboxes page.`;
    case "warning":
      return `Warning: ${event.subject}\n${event.detail}`;
    default:
      return null;
  }
}

async function postAlert(env: Env, db: Database, text: string): Promise<void> {
  const settings = await getSettings(db);
  const body = text.slice(0, 1500);
  const sends: Promise<unknown>[] = [];
  if (settings.alertWebhookUrl) {
    sends.push(fetch(settings.alertWebhookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: body }), signal: AbortSignal.timeout(8000) }));
  }
  // Telegram: the bot token is a Worker secret (never in settings or the browser); the chat id is a setting.
  if (env.TELEGRAM_BOT_TOKEN && settings.telegramChatId) {
    sends.push(
      fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: settings.telegramChatId, text: body, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(8000),
      }),
    );
  }
  const results = await Promise.allSettled(sends);
  for (const r of results) if (r.status === "rejected") console.error("alert failed", r.reason);
}

/** Never throws: a failed alert must not undo the work that caused it. */
export async function emitEvent(env: Env, db: Database, event: AppEvent): Promise<void> {
  try {
    const text = alertText(event);
    if (text) await postAlert(env, db, text);
  } catch (err) {
    console.error("alert failed", event.type, err);
  }
  try {
    const { queueWebhooks } = await import("./webhooks");
    await queueWebhooks(env, db, event);
  } catch (err) {
    console.error("webhook queue failed", event.type, err);
  }
}
