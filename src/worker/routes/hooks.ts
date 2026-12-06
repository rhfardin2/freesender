import { Hono } from "hono";
import { normalizeMessageId } from "../../core/inbound/parse";
import { isEmailAddress } from "../../core/content/html";
import { hmacSign, sameSecret, sha256HexBytes } from "../../core/crypto";
import type { AppContext } from "../env";
import { emitEvent } from "../events";
import { handleSoftBounce, ingestInbound } from "../inbound";
import { bounceMeansDomainGone } from "../../core/leads/verify";
import { addSuppression, applyDeliveryStatus, audit, findOutboundByProvider, markBounced, stopSequencesFor } from "../store";

function field(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return "";
}

/**
 * SMTP2GO event webhook (set the output type to JSON or form-encoded; both
 * work). SMTP2GO does not sign requests, so the webhook must carry
 * "Authorization: Bearer <SMTP2GO_WEBHOOK_SECRET>".
 */
export const hooksRoute = new Hono<AppContext>().post("/smtp2go", async (c) => {
  const secret = c.env.SMTP2GO_WEBHOOK_SECRET;
  if (!secret) return c.json({ error: "Webhook secret is not configured." }, 503);
  const given = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!given || !(await sameSecret(given, secret))) return c.json({ error: "Not authorized." }, 401);

  let body: Record<string, unknown>;
  try {
    const type = c.req.header("content-type") ?? "";
    body = type.includes("application/json")
      ? ((await c.req.json()) as Record<string, unknown>)
      : ((await c.req.parseBody()) as Record<string, unknown>);
  } catch {
    return c.json({ error: "Could not read the event." }, 400);
  }

  const event = field(body, "event").toLowerCase();
  const rcpt = field(body, "rcpt").trim().toLowerCase();
  const emailId = field(body, "email_id") || null;
  const messageId = normalizeMessageId(field(body, "message-id"));
  const detail = [field(body, "message"), field(body, "context"), field(body, "host")].filter(Boolean).join(" | ") || null;
  const db = c.get("db");

  const status =
    event === "delivered"
      ? "delivered"
      : event === "bounce"
        ? field(body, "bounce").toLowerCase() === "hard"
          ? "bounced_hard"
          : "bounced_soft"
        : event === "spam"
          ? "complained"
          : event === "reject"
            ? "rejected"
            : null;

  let matched = false;
  if (status) {
    const message = await findOutboundByProvider(db, emailId, messageId);
    if (message) {
      matched = true;
      const changed = await applyDeliveryStatus(db, message, status, detail);
      if (changed && status === "bounced_soft" && isEmailAddress(rcpt)) await handleSoftBounce(db, message, rcpt, Date.now());
    }
  }

  // A hard bounce, a spam complaint or an unsubscribe ends all contact with that address.
  const reason = status === "bounced_hard" ? "bounce" : status === "complained" ? "complaint" : event === "unsubscribe" ? "opt_out" : null;
  let suppressed = false;
  if (reason && isEmailAddress(rcpt)) {
    suppressed = await addSuppression(db, { kind: "email", value: rcpt, reason, note: detail, source: "smtp2go-webhook" });
    if (suppressed) {
      await audit(db, { actor: "system", action: "suppression.add", entity: "suppression", detail: { reason, via: "smtp2go-webhook" } });
    }
    await stopSequencesFor(db, { email: rcpt }, reason === "bounce" ? "bounced" : "unsubscribed", reason === "bounce" ? "The address bounced." : reason === "complaint" ? "Marked the email as spam." : "Unsubscribed.");
    if (reason === "bounce") await markBounced(db, rcpt, detail || "hard bounce", bounceMeansDomainGone(detail));
    if (reason === "complaint") await emitEvent(c.env, db, { type: "complaint", address: rcpt });
    else if (reason === "bounce") await emitEvent(c.env, db, { type: "bounce", address: rcpt, hard: true, detail });
    else await emitEvent(c.env, db, { type: "opt_out", address: rcpt, via: "smtp2go" });
  }

  return c.json({ ok: true, event, matched, suppressed });
})

  /**
   * Inbound email relayed by a satellite Worker (for domains whose DNS lives in
   * another Cloudflare account). The body is the raw email; the headers carry
   * the envelope and a signature over it, valid for five minutes.
   */
  .post("/inbound", async (c) => {
    const secret = c.env.SATELLITE_SECRET;
    if (!secret) return c.json({ error: "Satellite secret is not configured." }, 503);
    const to = c.req.header("x-seq-to") ?? "";
    const from = c.req.header("x-seq-from") ?? "";
    const ts = Number(c.req.header("x-seq-ts") ?? "0");
    const signature = c.req.header("x-seq-signature") ?? "";
    if (!isEmailAddress(to) || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60_000) return c.json({ error: "Not authorized." }, 401);
    const raw = new Uint8Array(await c.req.arrayBuffer());
    if (raw.length === 0 || raw.length > 26 * 1024 * 1024) return c.json({ error: "Empty or oversized email." }, 400);
    const expected = await hmacSign(secret, `${ts}.${to.toLowerCase()}.${from.toLowerCase()}.${await sha256HexBytes(raw)}`);
    if (!signature || !(await sameSecret(signature, expected))) return c.json({ error: "Not authorized." }, 401);
    const result = await ingestInbound(c.env, c.get("db"), { raw, envelopeTo: to, envelopeFrom: from, source: "satellite" });
    return c.json({ ok: true, stored: result.stored, kind: result.kind });
  });
