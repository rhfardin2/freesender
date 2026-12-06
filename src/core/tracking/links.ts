/** Link handling for outgoing email: own-site tagging, redirect tracking, the open pixel and the unsubscribe headers. */
import { escapeHtml } from "../content/html";

const URL_IN_TEXT = /https?:\/\/[^\s<>"')]+/gi;

function trimUrl(raw: string): { url: string; tail: string } {
  const tail = /[.,;:!?]+$/.exec(raw)?.[0] ?? "";
  return { url: raw.slice(0, raw.length - tail.length), tail };
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** True when the link points at one of the owner's own sites (the domain itself or any subdomain). */
export function isOwnSite(url: string, ownDomains: string[]): boolean {
  const host = hostOf(url);
  if (!host) return false;
  return ownDomains.some((d) => {
    const domain = d.trim().toLowerCase().replace(/^\*?\./, "");
    return domain !== "" && (host === domain || host.endsWith(`.${domain}`));
  });
}

/** Adds ?r=<code> (or &r=…) to a link, before any #fragment. */
export function tagUrl(url: string, code: string): string {
  const hashAt = url.indexOf("#");
  const base = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : url.slice(hashAt);
  if (/[?&]r=/.test(base)) return url;
  return `${base}${base.includes("?") ? "&" : "?"}r=${code}${hash}`;
}

export type LinkPlan = {
  /** Links to the owner's own sites get a short code and stay direct. */
  ownDomains: string[];
  trackCode: string | null;
  /** Makes the redirect address for any other link, or null to leave those links alone. */
  redirect: ((url: string) => string) | null;
  /** Address of the 1×1 image, or null for no open tracking. */
  pixelUrl: string | null;
};

/**
 * The plain-text and HTML bodies that actually go out. Own-site links are
 * tagged in both, so what the reader sees is what they open. Redirect links
 * keep the real address as the visible text and in the plain-text part.
 */
export function buildBodies(text: string, plan: LinkPlan): { text: string; html: string; links: string[] } {
  const links: string[] = [];
  const outText = text.replace(URL_IN_TEXT, (raw) => {
    const { url, tail } = trimUrl(raw);
    links.push(url);
    return (plan.trackCode && isOwnSite(url, plan.ownDomains) ? tagUrl(url, plan.trackCode) : url) + tail;
  });

  const escaped = escapeHtml(outText);
  const linked = escaped.replace(/https?:\/\/[^\s<]+/gi, (rawEscaped) => {
    // The text is already HTML-escaped; un-escape only what a URL can contain to rebuild the real address.
    const unescaped = rawEscaped.replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<");
    // Stop where the text pass stopped (a closing bracket, angle bracket or quote), so "(see https://site/a)" and
    // "<https://site/a>" link to https://site/a, the same address the text part carries and the redirect map knows.
    const stop = unescaped.search(/["')<>]/);
    const raw = stop === -1 ? unescaped : unescaped.slice(0, stop);
    const after = stop === -1 ? "" : unescaped.slice(stop);
    const trimmed = trimUrl(raw);
    const url = trimmed.url;
    const tail = trimmed.tail + after;
    const own = isOwnSite(url, plan.ownDomains);
    const href = !own && plan.redirect ? plan.redirect(url) : url;
    return `<a href="${escapeHtml(href)}">${escapeHtml(url)}</a>${escapeHtml(tail)}`;
  });
  const pixel = plan.pixelUrl ? `<img src="${escapeHtml(plan.pixelUrl)}" width="1" height="1" alt="" style="display:none">` : "";
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${linked.replace(/\n/g, "<br>\n")}</div>${pixel}`;
  return { text: outText, html, links: [...new Set(links)] };
}

/** RFC 2369 + RFC 8058 headers. With an https link, mail apps show a one-click unsubscribe. */
export function unsubscribeHeaders(opts: { httpsUrl: string | null; mailto: string }): Record<string, string> {
  const mailto = `<mailto:${opts.mailto}?subject=unsubscribe>`;
  if (!opts.httpsUrl) return { "List-Unsubscribe": mailto };
  return { "List-Unsubscribe": `<${opts.httpsUrl}>, ${mailto}`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
}

const BOT_UA = /bot|crawler|spider|scanner|preview|proofpoint|mimecast|barracuda|symantec|trendmicro|fortinet|sophos|safelinks|urldefense|headless|python-requests|curl\/|wget\/|go-http-client|okhttp|googleimageproxy|yahoo! slurp/i;

/** Security scanners and link previewers open links before a person does. Their hits are kept but not counted. */
export function looksAutomated(userAgent: string | null | undefined, method: string): boolean {
  if (method === "HEAD") return true;
  if (!userAgent || userAgent.length < 20) return true;
  return BOT_UA.test(userAgent);
}
