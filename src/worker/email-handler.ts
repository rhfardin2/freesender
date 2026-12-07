import type { Env } from "./env";
import { ingestInbound } from "./inbound";
import { createDb, getMailboxByAddress } from "./store";

/**
 * Cloudflare Email Routing entry point. The app reads the email, then forwards
 * it on. Forwarding happens in `finally`, so the owner's own inbox still gets
 * every email even when the app fails to process one.
 *
 * The inbox's own forward address is looked up first, on its own: if reading the
 * email fails later, the reply must still reach the owner, not bounce back to the
 * person who wrote it.
 */
export async function handleEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  let forwardTo: string | null = env.INBOUND_FALLBACK_FORWARD ?? null;
  let failure: unknown = null;
  const db = createDb(env.DB);
  try {
    forwardTo = (await getMailboxByAddress(db, message.to))?.forwardTo ?? forwardTo;
  } catch (err) {
    console.error("inbox lookup failed; using the fallback forward address", err);
  }
  try {
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    const result = await ingestInbound(env, db, {
      raw,
      envelopeTo: message.to,
      envelopeFrom: message.from,
    });
    // Warm-up and placement-test emails are the app's own traffic and are not forwarded. Nor is anything a
    // person did not write (auto-replies, bounce reports, delivery notices): it is kept in the app only.
    forwardTo = result.kind === "internal" || (result.stored && result.forward === false) ? null : (result.forwardTo ?? forwardTo);
  } catch (err) {
    failure = err;
    console.error("inbound email could not be processed", err);
  } finally {
    if (forwardTo) await message.forward(forwardTo);
  }
  // Nowhere to forward and nothing stored: fail loudly so the email is not lost silently.
  if (failure && !forwardTo) throw failure;
}
