/**
 * Public endpoints recipients' mail apps and browsers call. No login: every
 * request carries a token signed by the app, and nothing here reveals data.
 */
import { Hono } from "hono";
import { looksAutomated } from "../../core/tracking/links";
import { readToken } from "../../core/tracking/tokens";
import type { Env } from "../env";
import { emitEvent } from "../events";
import { trackingSecret } from "../outbound";
import { addSuppression, applyTrigger, audit, createDb, getCampaign, getJobByTrackCode, getLead, getSendJob, hadHumanClick, recordEvent, stopSequencesFor } from "../store";

const GIF = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (ch) => ch.charCodeAt(0));
const NO_STORE = { "Cache-Control": "no-store, max-age=0", "X-Robots-Tag": "noindex, nofollow" };

function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:28rem;margin:15vh auto;padding:0 1.25rem;line-height:1.5;color:#111;background:#fff}@media(prefers-color-scheme:dark){body{color:#eee;background:#111}}h1{font-size:1.25rem}button{font:inherit;padding:.6rem 1.1rem;border-radius:.4rem;border:0;background:#111;color:#fff;cursor:pointer}@media(prefers-color-scheme:dark){button{background:#eee;color:#111}}</style></head><body>${body}</body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE } });
}

async function unsubscribe(env: Env, leadId: string, campaignId: string | undefined, via: string): Promise<boolean> {
  const db = createDb(env.DB);
  const lead = await getLead(db, leadId);
  if (!lead) return false;
  const added = await addSuppression(db, { kind: "email", value: lead.email, reason: "opt_out", note: "Unsubscribed with the link in an email.", source: via });
  await stopSequencesFor(db, { email: lead.email }, "unsubscribed", "Unsubscribed.");
  if (added) {
    await recordEvent(db, { type: "unsubscribe", jobId: null, campaignId: campaignId ?? null, leadId: lead.id, automated: false });
    await audit(db, { actor: "system", action: "suppression.add", entity: "suppression", detail: { reason: "opt_out", via } });
    await emitEvent(env, db, { type: "opt_out", address: lead.email, via });
  }
  return true;
}

export const trackingRoute = new Hono<{ Bindings: Env }>()
  /** Click: record it, then send the reader on to the real page. */
  .on(["GET", "HEAD"], "/c/:token", async (c) => {
    const data = await readToken(trackingSecret(c.env), c.req.param("token"));
    if (!data || data.t !== "c" || !/^https?:\/\//i.test(data.u)) return page("Link not found", "<h1>This link is not valid.</h1>", 404);
    const db = createDb(c.env.DB);
    const job = await getSendJob(db, data.j);
    if (job) {
      const automated = looksAutomated(c.req.header("user-agent"), c.req.method);
      // The webhook and the follow-up path fire on the first real click only, not on every one.
      const first = !automated && !(await hadHumanClick(db, job.id));
      const fresh = await recordEvent(db, { type: "click", jobId: job.id, campaignId: job.campaignId, leadId: job.leadId, url: data.u, automated, userAgent: c.req.header("user-agent") });
      if (fresh && first) {
        await applyTrigger(db, job.campaignId, job.leadId, "click");
        const campaign = await getCampaign(db, job.campaignId);
        c.executionCtx.waitUntil(emitEvent(c.env, db, { type: "click", address: job.toAddress, url: data.u, campaign: campaign?.name ?? null }));
      }
    }
    return new Response(null, { status: 302, headers: { Location: data.u, ...NO_STORE, "Referrer-Policy": "no-referrer" } });
  })

  /** Open pixel. */
  .get("/o/:token", async (c) => {
    const data = await readToken(trackingSecret(c.env), c.req.param("token"));
    if (data?.t === "o") {
      const db = createDb(c.env.DB);
      const job = await getSendJob(db, data.j);
      // Gmail and Apple fetch images through their own proxies, often before anyone reads the email.
      const ua = c.req.header("user-agent");
      if (job) await recordEvent(db, { type: "open", jobId: job.id, campaignId: job.campaignId, leadId: job.leadId, automated: /googleimageproxy|yahoo|apple/i.test(ua ?? "") === false && looksAutomated(ua, "GET"), userAgent: ua });
    }
    return new Response(GIF, { headers: { "Content-Type": "image/gif", ...NO_STORE } });
  })

  /** Unsubscribe page. Opening it does nothing: link scanners follow links, so the reader has to press the button. */
  .get("/u/:token", async (c) => {
    const data = await readToken(trackingSecret(c.env), c.req.param("token"));
    if (!data || data.t !== "u") return page("Link not found", "<h1>This link is not valid.</h1><p>Reply to the email with the word stop and you will be removed.</p>", 404);
    return page("Unsubscribe", `<h1>Stop these emails?</h1><p>Press the button and you will not be emailed again.</p><form method="post"><button type="submit">Unsubscribe</button></form>`);
  })

  /** The button on that page, and the one-click unsubscribe mail apps send (RFC 8058). */
  .post("/u/:token", async (c) => {
    const data = await readToken(trackingSecret(c.env), c.req.param("token"));
    if (!data || data.t !== "u") return page("Link not found", "<h1>This link is not valid.</h1>", 404);
    const ok = await unsubscribe(c.env, data.l, data.c, "unsubscribe-link");
    if (!ok) return page("Unsubscribe", "<h1>You are unsubscribed.</h1>");
    return page("Unsubscribed", "<h1>You are unsubscribed.</h1><p>You will not be emailed again.</p>");
  })

  /** Visit beacon from the owner's own sites: /t/v?r=<code>&p=<path>. */
  .get("/v", async (c) => {
    const code = (c.req.query("r") ?? "").toLowerCase();
    if (/^[a-z0-9]{6,16}$/.test(code)) {
      const db = createDb(c.env.DB);
      const job = await getJobByTrackCode(db, code);
      if (job) {
        const ua = c.req.header("user-agent");
        const automated = looksAutomated(ua, "GET");
        const first = !automated && !(await hadHumanClick(db, job.id));
        const fresh = await recordEvent(db, { type: "visit", jobId: job.id, campaignId: job.campaignId, leadId: job.leadId, url: (c.req.query("p") ?? "/").slice(0, 300), automated, userAgent: ua });
        if (fresh && first) {
          await applyTrigger(db, job.campaignId, job.leadId, "click");
          const campaign = await getCampaign(db, job.campaignId);
          c.executionCtx.waitUntil(emitEvent(c.env, db, { type: "click", address: job.toAddress, url: c.req.query("p") ?? "/", campaign: campaign?.name ?? null }));
        }
      }
    }
    return new Response(GIF, { headers: { "Content-Type": "image/gif", "Access-Control-Allow-Origin": "*", ...NO_STORE } });
  })

  /**
   * The script for the owner's sites. It remembers the code from the link for
   * the visit and reports each page view. No cookies; nothing is stored about
   * visitors who did not arrive from an email.
   */
  .get("/s.js", (c) => {
    const origin = new URL(c.req.url).origin;
    const js = `(function(){try{var m=/[?&]r=([a-z0-9]{6,16})(?:&|$)/i.exec(location.search),k="seq_r",r=m?m[1]:sessionStorage.getItem(k);if(!r)return;sessionStorage.setItem(k,r);new Image().src=${JSON.stringify(origin)}+"/t/v?r="+encodeURIComponent(r)+"&p="+encodeURIComponent(location.pathname)+"&t="+Date.now();}catch(e){}})();`;
    return new Response(js, { headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" } });
  });
