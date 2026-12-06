/**
 * The website check (2026-12-02): free, and runs from Cloudflare. A mail
 * server cannot be asked whether one mailbox exists from a Worker (port 25 is
 * closed), so the business's own website is the next best witness:
 *
 * - the address is published there        → good sign
 * - the site is gone or a for-sale page    → the business or its mail may have moved
 * - the site publishes a different address → this one is probably not the one they read
 *
 * Platform-free: the pages are fetched by the Worker (`src/worker/address-check.ts`).
 */
import { organizationalDomain } from "../deliverability/dns";
import type { VerifyResult } from "./verify";

export type SitePage = { status: number; url: string; html: string };

export type SiteFacts =
  /** The site answered; `emails` are every address found on the pages read. */
  | { state: "up"; host: string; emails: string[] }
  /** Not found (404/410) at every address tried. */
  | { state: "gone"; detail: string }
  /** A parking or for-sale page. */
  | { state: "parked"; host: string }
  /** No clear answer (timeout, blocked, server error): says nothing about the address. */
  | { state: "unreachable" };

const PARKED_PAGE =
  /domain (?:name )?(?:is |may be )?for sale|buy this domain|this domain (?:name )?(?:may be|is) for sale|make an offer on this domain|parked free|domain parking|parkingcrew|sedoparking|hugedomains\.com|afternic|dan\.com\/buy-domain|bodis\.com|this domain has expired|renew (?:this|your) domain|website is (?:no longer|not) available|account (?:has been )?suspended/i;

/** Addresses that are page furniture, not contacts: theme credits, font licences, error trackers, placeholders. */
const JUNK_DOMAINS = new Set([
  "example.com",
  "example.org",
  "domain.com",
  "email.com",
  "yourdomain.com",
  "yoursite.com",
  "mysite.com",
  "sentry.io",
  "sentry-next.wixpress.com",
  "sentry.wixpress.com",
  "wixpress.com",
  "godaddy.com",
  "latinotype.com",
  "typekit.com",
  "squarespace.com",
  "wordpress.com",
  "w3.org",
  "schema.org",
]);
const JUNK_LOCAL = /^(?:filler|example|name|email|your(?:name|email)?|user|username|someone|test|john(?:\.?doe)?|jane(?:\.?doe)?)$/;
const FILE_ENDING = /\.(?:png|jpe?g|gif|svg|webp|avif|ico|css|js|woff2?|ttf|mp4|pdf)$/i;

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&(?:amp|commat);/gi, (m) => (m.toLowerCase() === "&amp;" ? "&" : "@"))
    .replace(/&period;/gi, ".");
}

/** Cloudflare's "email protection" hides addresses as hex, XOR'd with the first byte. */
function decodeCfEmail(hex: string): string | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length < 4 || hex.length % 2) return null;
  const key = parseInt(hex.slice(0, 2), 16);
  let out = "";
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  return out;
}

/** Every email address a page shows, including mailto links, entity-encoded ones, "name [at] site [dot] com" and Cloudflare-protected ones. */
export function extractEmails(html: string): string[] {
  const found = new Set<string>();
  const add = (raw: string) => {
    const email = raw
      .trim()
      .toLowerCase()
      .replace(/^mailto:/, "")
      .replace(/[?#].*$/, "")
      .replace(/[.,;:]+$/, "");
    const at = email.lastIndexOf("@");
    if (at < 1) return;
    const local = email.slice(0, at);
    const domain = email.slice(at + 1);
    if (!/^[a-z0-9._%+-]+$/.test(local) || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return;
    if (FILE_ENDING.test(email) || JUNK_DOMAINS.has(domain) || JUNK_LOCAL.test(local) || /^[0-9a-f]{16,}$/.test(local)) return;
    found.add(`${local}@${domain}`);
  };
  for (const m of html.matchAll(/data-cfemail="([0-9a-f]+)"/gi)) {
    const decoded = decodeCfEmail(m[1]!);
    if (decoded) add(decoded);
  }
  for (const m of html.matchAll(/\/cdn-cgi\/l\/email-protection#([0-9a-f]+)/gi)) {
    const decoded = decodeCfEmail(m[1]!);
    if (decoded) add(decoded);
  }
  const text = decodeEntities(html).replace(/%40/gi, "@");
  for (const m of text.matchAll(/[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi)) add(m[0]);
  for (const m of text.matchAll(/([a-z0-9._%+-]+)\s*[[(]\s*at\s*[\])]\s*([a-z0-9-]+(?:\s*(?:[[(]\s*dot\s*[\])]|\.)\s*[a-z0-9-]+)+)/gi)) {
    add(`${m[1]}@${m[2]!.replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, ".").replace(/\s+/g, "")}`);
  }
  return [...found].sort();
}

/** A link on the home page to its contact page, on the same site. */
export function contactLink(html: string, base: string): string | null {
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi)) {
    const href = m[1]!.trim();
    const label = m[2]!.replace(/<[^>]+>/g, " ");
    if (!/contact|get[- ]?in[- ]?touch|inquir|enquir/i.test(`${href} ${label}`)) continue;
    if (/^(?:mailto|tel|javascript):/i.test(href)) continue;
    try {
      const url = new URL(href, base);
      if (url.hostname.replace(/^www\./, "") !== new URL(base).hostname.replace(/^www\./, "")) continue;
      if (!/^https?:$/.test(url.protocol)) continue;
      return url.toString();
    } catch {
      /* not a link */
    }
  }
  return null;
}

/** What the pages fetched for one site say. `pages` are in the order read; the first is the home page. */
export function siteFactsFrom(attempts: (SitePage | null)[], pages: SitePage[]): SiteFacts {
  const home = pages[0];
  if (home) {
    if (PARKED_PAGE.test(home.html.slice(0, 200_000)) && extractEmails(home.html).length === 0) return { state: "parked", host: new URL(home.url).hostname };
    return { state: "up", host: new URL(home.url).hostname, emails: [...new Set(pages.flatMap((p) => extractEmails(p.html)))].sort() };
  }
  const answered = attempts.filter((a): a is SitePage => a !== null);
  if (answered.length > 0 && answered.length === attempts.length && answered.every((a) => a.status === 404 || a.status === 410)) {
    return { state: "gone", detail: `error ${answered[0]!.status}` };
  }
  return { state: "unreachable" };
}

const list = (emails: string[]) => (emails.length > 2 ? `${emails.slice(0, 2).join(", ")} and others` : emails.join(" and "));

/**
 * Adjusts a passing DNS result with what the business's website says. Only a
 * "valid" result is changed: an invalid address stays invalid, and a risky one
 * stays risky. `webmail` is true for Gmail, Yahoo and the like, where the site
 * checked is the lead's own website rather than the address's domain.
 */
export function siteVerdict(email: string, base: VerifyResult, site: SiteFacts | undefined, webmail: boolean): VerifyResult {
  if (base.status !== "valid" || !site || site.state === "unreachable") return base;
  const address = email.trim().toLowerCase();
  if (site.state === "gone") {
    return { ...base, status: "risky", detail: `Their website is gone (${site.detail}), so the business or this address may have moved.` };
  }
  if (site.state === "parked") return { ...base, status: "risky", detail: "Their website is a parked or for-sale page; the business may have closed." };
  if (site.emails.includes(address)) return { ...base, detail: "Listed on their own website." };
  if (site.emails.length === 0) return base;
  if (webmail) {
    return { ...base, status: "risky", detail: `Their website lists ${list(site.emails)}, not this address.` };
  }
  const domain = organizationalDomain(address.slice(address.lastIndexOf("@") + 1));
  const sameDomain = site.emails.filter((e) => organizationalDomain(e.slice(e.lastIndexOf("@") + 1)) === domain);
  if (sameDomain.length === 0) {
    // The site publishes only addresses elsewhere (often a Gmail): mail at its own domain is probably not read.
    return { ...base, status: "risky", detail: `Their website lists ${list(site.emails)}, not an address at ${domain}.` };
  }
  return { ...base, detail: `Mail server found. Their website lists ${list(sameDomain)} rather than this address.` };
}
