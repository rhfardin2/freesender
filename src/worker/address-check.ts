/**
 * Looks up what the address checker needs to know about each domain: DNS over
 * HTTPS for the mail servers (and whether they exist), RDAP for the domain's
 * registration. All free. A lookup that fails is reported as unknown (null),
 * never as "no records", so a passing hiccup cannot mark good addresses invalid.
 */
import { domainOf } from "../core/content/html";
import { organizationalDomain } from "../core/deliverability/dns";
import { contactLink, type SiteFacts, siteFactsFrom, type SitePage, siteVerdict } from "../core/leads/site";
import { type DomainFacts, isWebmail, mxHosts, verifyAddress, type VerifyResult } from "../core/leads/verify";
import { audit, type Database, holdBeforeFirstEmail, markLookupFailed, nextUnverified, saveVerifications } from "./store";

type Doh = { status: number; answers: { type: number; data: string }[] };
const TYPE = { A: 1, AAAA: 28, MX: 15 } as const;

async function doh(fetchImpl: typeof fetch, name: string, type: keyof typeof TYPE): Promise<Doh | null> {
  try {
    const res = await fetchImpl(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
    const status = body.Status ?? 0;
    // 0 = answered, 3 = no such name. Anything else says nothing about the records.
    if (status !== 0 && status !== 3) return null;
    return { status, answers: (body.Answer ?? []).filter((a) => a.type === TYPE[type]) };
  } catch {
    return null;
  }
}

/** True when the host has an address, false when DNS says it has none, null when the lookups failed. */
async function hostResolves(fetchImpl: typeof fetch, host: string): Promise<boolean | null> {
  const a = await doh(fetchImpl, host, "A");
  if (a && a.answers.length > 0) return true;
  if (a?.status === 3) return false;
  const aaaa = await doh(fetchImpl, host, "AAAA");
  if (aaaa && aaaa.answers.length > 0) return true;
  if (a && aaaa) return false;
  return null;
}

/** The registry's own RDAP server for the common endings (no redirect), rdap.org for the rest. */
function rdapUrl(domain: string): string {
  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  const name = encodeURIComponent(domain);
  if (tld === "com" || tld === "net") return `https://rdap.verisign.com/${tld}/v1/domain/${name}`;
  if (tld === "org") return `https://rdap.publicinterestregistry.org/rdap/domain/${name}`;
  return `https://rdap.org/domain/${name}`;
}

const HOLD = /(client|server) ?hold|inactive/i;
const LAPSED = /redemption ?period|pending ?delete/i;

/** The registry's view of the domain over RDAP (rdap.org forwards to the right registry). Null when it cannot say. */
export async function registrationOf(fetchImpl: typeof fetch, domain: string, now = Date.now()): Promise<DomainFacts["registration"]> {
  try {
    const registered = organizationalDomain(domain);
    const res = await fetchImpl(rdapUrl(registered), {
      headers: { accept: "application/rdap+json, application/json" },
      redirect: "follow",
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { status?: string[]; events?: { eventAction?: string; eventDate?: string }[] };
    const statuses = (body.status ?? []).map(String);
    const expiry = (body.events ?? []).find((e) => e.eventAction === "expiration")?.eventDate;
    const expiresAt = expiry ? Date.parse(expiry) : NaN;
    const lapsed = statuses.find((s) => LAPSED.test(s));
    const held = statuses.find((s) => HOLD.test(s));
    // An expiry date a little in the past is normal for a renewal that is still being processed; give it a week.
    const ranOut = Number.isFinite(expiresAt) && expiresAt < now - 7 * 86_400_000;
    if (!lapsed && !held && !ranOut) return { expired: false, onHold: false, detail: "" };
    return {
      expired: Boolean(lapsed || ranOut),
      onHold: Boolean(held),
      detail: lapsed ?? held ?? `expired ${new Date(expiresAt).toISOString().slice(0, 10)}`,
    };
  } catch {
    return null;
  }
}

/** Everything the checker uses about one domain. */
export async function domainFacts(fetchImpl: typeof fetch, domain: string, opts: { registry?: boolean } = {}): Promise<DomainFacts> {
  const mx = await doh(fetchImpl, domain, "MX");
  if (!mx) return { mx: null };
  if (mx.status === 3) return { mx: [], domainExists: false };
  const nullMx = mx.answers.length > 0 && mx.answers.every((a) => /^\d+\s+\.?$/.test(a.data.trim()));
  const hosts = mxHosts(mx.answers.map((a) => a.data));
  const facts: DomainFacts = { mx: hosts, nullMx, domainExists: true };
  if (nullMx) return facts;
  if (hosts.length === 0) {
    facts.hasAddress = await hostResolves(fetchImpl, domain);
  } else {
    // One mail server with an address is enough. Look at the first three at most.
    let unknown = false;
    facts.mxResolves = false;
    for (const host of hosts.slice(0, 3)) {
      const r = await hostResolves(fetchImpl, host);
      if (r === true) {
        facts.mxResolves = true;
        break;
      }
      if (r === null) unknown = true;
    }
    if (!facts.mxResolves && unknown) facts.mxResolves = null;
  }
  // The registry is only asked when DNS still looks fine: an expired domain often keeps answering for weeks.
  if (opts.registry !== false && (facts.mxResolves === true || facts.hasAddress === true)) {
    facts.registration = await registrationOf(fetchImpl, domain);
  }
  return facts;
}

const PAGE_BYTES = 1_500_000;

/** One page, or null when there was no answer at all (timeout, refused, no such host). */
async function getPage(fetchImpl: typeof fetch, url: string): Promise<SitePage | null> {
  try {
    const res = await fetchImpl(url, {
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (compatible; SiteCheck/1.0)", accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(6000),
    });
    const type = res.headers.get("content-type") ?? "";
    let html = "";
    if (res.ok && (type === "" || /html|text/i.test(type))) {
      const text = await res.text();
      html = text.length > PAGE_BYTES ? text.slice(0, PAGE_BYTES) : text;
    } else {
      await res.body?.cancel();
    }
    return { status: res.status, url: res.url || url, html };
  } catch {
    return null;
  }
}

/**
 * The website at `host` (its home page, and its contact page when the home page
 * shows no address). At most three requests: https://host, https://www.host when
 * that fails, and one contact page.
 */
export async function siteFacts(fetchImpl: typeof fetch, host: string): Promise<SiteFacts> {
  const bare = host.replace(/^www\./, "");
  const attempts: (SitePage | null)[] = [];
  let home: SitePage | null = null;
  for (const url of [`https://${bare}/`, `https://www.${bare}/`]) {
    const page = await getPage(fetchImpl, url);
    attempts.push(page);
    if (page && page.status >= 200 && page.status < 300) {
      home = page;
      break;
    }
  }
  if (!home) return siteFactsFrom(attempts, []);
  const pages = [home];
  const first = siteFactsFrom(attempts, pages);
  if (first.state === "up" && first.emails.length === 0) {
    const contact = contactLink(home.html, home.url) ?? new URL("/contact", home.url).toString();
    const page = await getPage(fetchImpl, contact);
    if (page && page.status >= 200 && page.status < 300) pages.push(page);
  }
  return siteFactsFrom(attempts, pages);
}

/** The website to read for a lead: the address's own domain, or for Gmail and the like, the lead's website if it has one. */
export function siteHostFor(lead: { email: string; website?: string | null }): string | null {
  const domain = domainOf(lead.email);
  if (!domain) return null;
  if (!isWebmail(domain)) return domain;
  const site = (lead.website ?? "").trim();
  if (!site) return null;
  try {
    const host = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`).hostname.toLowerCase();
    return host && host.includes(".") && !isWebmail(host.replace(/^www\./, "")) ? host.replace(/^www\./, "") : null;
  } catch {
    return null;
  }
}

async function eachLimited<T>(items: T[], concurrency: number, run: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
}

/**
 * Checks a batch of addresses, looking each domain up once. Webmail needs no
 * DNS lookup. With `site`, addresses that pass are then held up against the
 * business's own website (see `src/core/leads/site.ts`).
 */
export async function checkAddresses(
  fetchImpl: typeof fetch,
  leads: { id: string; email: string; website?: string | null }[],
  opts: { registry?: boolean; concurrency?: number; site?: boolean } = {},
): Promise<({ id: string } & VerifyResult)[]> {
  const domains = [...new Set(leads.map((l) => domainOf(l.email)).filter((d) => d && !isWebmail(d)))];
  const facts = new Map<string, DomainFacts>();
  await eachLimited(domains, opts.concurrency ?? 6, async (d) => {
    facts.set(d, await domainFacts(fetchImpl, d, opts));
  });
  const results = leads.map((lead) => {
    const domain = domainOf(lead.email);
    return { id: lead.id, ...verifyAddress(lead.email, isWebmail(domain) ? [] : (facts.get(domain) ?? { mx: null })) };
  });
  if (!opts.site) return results;

  // Only addresses that passed are worth a look at the website; each site is read once.
  const hosts = new Map<string, string | null>(leads.map((l) => [l.id, siteHostFor(l)]));
  const wanted = [...new Set(results.filter((r) => r.status === "valid").map((r) => hosts.get(r.id)).filter((h): h is string => Boolean(h)))];
  const sites = new Map<string, SiteFacts>();
  await eachLimited(wanted, opts.concurrency ?? 6, async (host) => {
    sites.set(host, await siteFacts(fetchImpl, host));
  });
  return results.map((r, i) => {
    const lead = leads[i]!;
    const host = hosts.get(r.id);
    const verdict = siteVerdict(lead.email, r, host ? sites.get(host) : undefined, isWebmail(domainOf(lead.email)));
    return { ...verdict, id: r.id };
  });
}

/**
 * Domains (or websites, for Gmail-type addresses) checked per cron run. Each
 * costs a few outside calls (DNS, registry, up to three pages), so a run stays
 * well inside a Worker's limit on outside calls.
 */
export const DOMAINS_PER_RUN = 4;

/**
 * The every-minute background check. New uploads (from the dashboard or an API
 * key) are checked without anyone keeping a page open, and addresses an older
 * checker passed are checked again with the stricter one, leads still waiting
 * for their first email first. An address that passed before and fails now is
 * held before its first email in every campaign.
 */
export async function verifyPending(db: Database, fetchImpl: typeof fetch = fetch): Promise<{ checked: number; failed: number; held: number }> {
  const batch = await nextUnverified(db, DOMAINS_PER_RUN, undefined, { stale: true });
  if (batch.length === 0) return { checked: 0, failed: 0, held: 0 };
  const results = await checkAddresses(fetchImpl, batch, { site: true });
  const settled = results.filter((r) => r.status !== "unchecked");
  await saveVerifications(db, settled);
  await markLookupFailed(db, results.filter((r) => r.status === "unchecked").map((r) => r.id));
  const before = new Map(batch.map((l) => [l.id, l.verification]));
  const flagged = settled.filter((r) => (r.status === "risky" || r.status === "invalid") && before.get(r.id) !== r.status);
  const held = await holdBeforeFirstEmail(
    db,
    flagged.map((r) => ({ leadId: r.id, reason: r.detail })),
  );
  if (held > 0) {
    await audit(db, { actor: "system", action: "leads.hold", entity: "lead", detail: { held, reasons: flagged.slice(0, 5).map((r) => r.detail) } });
  }
  return { checked: settled.length, failed: results.length - settled.length, held };
}
