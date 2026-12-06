/**
 * Satellite Worker. Deploy one copy in each Cloudflare account that holds a
 * sending domain the main app's account does not. It has two small jobs:
 *
 *  1. Inbound email (Email Routing → this Worker): send a signed copy to the
 *     main app, then forward the email to your own inbox. Forwarding happens
 *     even if the app is down, so your mail never depends on it.
 *  2. Tracking address (e.g. go.yourdomain.com as a custom domain of this
 *     Worker): pass /t/* requests through to the main app.
 *
 * Settings (wrangler.jsonc vars, plus one secret):
 *   APP_ORIGIN        https://your-app-hostname            (no trailing slash)
 *   FORWARD_TO        the verified address inbound mail is forwarded to
 *   SATELLITE_SECRET  secret; the same value as the main app's SATELLITE_SECRET
 */

const enc = new TextEncoder();

function base64Url(bytes) {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sign(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64Url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

export default {
  async email(message, env) {
    try {
      const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
      const ts = Date.now();
      const to = message.to.toLowerCase();
      const from = message.from.toLowerCase();
      const signature = await sign(env.SATELLITE_SECRET, `${ts}.${to}.${from}.${await sha256Hex(raw)}`);
      const res = await fetch(`${env.APP_ORIGIN}/api/hooks/inbound`, {
        method: "POST",
        headers: { "Content-Type": "message/rfc822", "X-Seq-To": to, "X-Seq-From": from, "X-Seq-Ts": String(ts), "X-Seq-Signature": signature },
        body: raw,
      });
      if (!res.ok) console.error("the app refused the inbound copy", res.status);
    } catch (err) {
      console.error("could not hand the email to the app", err);
    } finally {
      if (env.FORWARD_TO) await message.forward(env.FORWARD_TO);
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/t/")) return new Response("Not found", { status: 404 });
    const target = new URL(url.pathname + url.search, env.APP_ORIGIN);
    const headers = new Headers(request.headers);
    headers.delete("host");
    return fetch(target, { method: request.method, headers, body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body, redirect: "manual" });
  },
};
