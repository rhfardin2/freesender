/**
 * Address checks that need no paid service, to catch bounces before they happen:
 * strict syntax, the big mail services' own name rules, typo domains, throwaway
 * services, whether the domain exists, takes mail (MX, null MX, implicit MX),
 * whether its mail servers exist, whether the domain registration lapsed, and
 * parked domains. What it cannot do for free is ask the mail server whether one
 * mailbox exists: Workers cannot open port 25.
 */
import { domainOf, isEmailAddress } from "../content/html";

export type MailProvider = "google" | "microsoft" | "yahoo" | "gateway" | "other" | "unknown";
export type Verification = "unchecked" | "valid" | "risky" | "invalid";
export type VerifyResult = { status: Verification; provider: MailProvider; detail: string };

/** Raised whenever the checks get stricter, so addresses checked by an older version are checked again. */
export const VERIFY_VERSION = 3;

/** What DNS and the domain registry say about one domain. `null` anywhere means that lookup did not finish. */
export type DomainFacts = {
  /** Mail server names, an empty list when there are none, null when the lookup failed. */
  mx: string[] | null;
  /** The domain answers "I take no email" (RFC 7505 null MX: "0 ."). */
  nullMx?: boolean;
  /** False when DNS says the name does not exist at all (NXDOMAIN). */
  domainExists?: boolean | null;
  /** The domain itself has an address record (used when it lists no mail server). */
  hasAddress?: boolean | null;
  /** False when none of the mail servers has an address: mail cannot be handed to them. */
  mxResolves?: boolean | null;
  /** From RDAP: the registration ran out, or the registry put the domain on hold. */
  registration?: { expired: boolean; onHold: boolean; detail: string } | null;
};

const WEBMAIL: Record<string, MailProvider> = {
  "gmail.com": "google", "googlemail.com": "google",
  "outlook.com": "microsoft", "hotmail.com": "microsoft", "live.com": "microsoft", "msn.com": "microsoft",
  "hotmail.co.uk": "microsoft", "live.co.uk": "microsoft", "outlook.co.uk": "microsoft",
  "yahoo.com": "yahoo", "yahoo.co.uk": "yahoo", "ymail.com": "yahoo", "aol.com": "yahoo", "rocketmail.com": "yahoo",
  "icloud.com": "other", "me.com": "other", "mac.com": "other", "proton.me": "other", "protonmail.com": "other",
  "comcast.net": "other", "att.net": "other", "verizon.net": "other", "sbcglobal.net": "other", "bellsouth.net": "other",
  "btinternet.com": "other", "sky.com": "other", "bigpond.com": "other",
};

const DISPOSABLE = new Set([
  "mailinator.com", "guerrillamail.com", "10minutemail.com", "tempmail.com", "temp-mail.org", "yopmail.com", "trashmail.com",
  "sharklasers.com", "getnada.com", "maildrop.cc", "throwawaymail.com", "dispostable.com", "fakeinbox.com", "mailnesia.com",
  "tempmailo.com", "emailondeck.com", "moakt.com", "mintemail.com", "spamgourmet.com", "mytemp.email",
  "guerrillamail.net", "guerrillamail.org", "guerrillamailblock.com", "grr.la", "pokemail.net", "spam4.me", "10minutemail.net",
  "20minutemail.com", "tempail.com", "tempr.email", "temp-mail.io", "tmpmail.org", "tmpmail.net", "tempmailaddress.com",
  "burnermail.io", "mailcatch.com", "mailnull.com", "mailpoof.com", "mohmal.com", "mvrht.com", "nada.email", "inboxkitten.com",
  "yopmail.net", "yopmail.fr", "cool.fr.nf", "jetable.org", "trashmail.de", "trashmail.net", "wegwerfmail.de", "einrot.com",
  "fakemail.net", "fakemailgenerator.com", "emailfake.com", "email-fake.com", "byom.de", "discard.email", "discardmail.com",
  "spambog.com", "spambox.us", "mailinator.net", "mailinator2.com", "notmailinator.com", "reallymymail.com", "binkmail.com",
  "bobmail.info", "chammy.info", "devnullmail.com", "letthemeatspam.com", "mailin8r.com", "safetymail.info", "sogetthis.com",
  "spamherelots.com", "thisisnotmyrealemail.com", "tradermail.info", "veryrealemail.com", "zippymail.info", "getairmail.com",
  "harakirimail.com", "mailforspam.com", "spamex.com", "33mail.com", "anonaddy.me", "trbvm.com", "luxusmail.org", "dropmail.me",
  "10mail.org", "emltmp.com", "minuteinbox.com", "fexbox.org", "linshiyouxiang.net", "throwam.com", "dayrep.com", "armyspy.com",
  "cuvox.de", "fleckens.hu", "gustr.com", "jourrapide.com", "rhyta.com", "superrito.com", "teleworm.us", "mailsac.com",
]);

/** Common slips in the big providers' names. The address cannot be right as written. */
const TYPO_DOMAINS: Record<string, string> = {
  "gmial.com": "gmail.com", "gmal.com": "gmail.com", "gamil.com": "gmail.com", "gnail.com": "gmail.com", "gmaill.com": "gmail.com",
  "gmail.co": "gmail.com", "gmail.con": "gmail.com", "gmail.cm": "gmail.com", "gmail.om": "gmail.com", "gmail.comm": "gmail.com",
  "gmai.com": "gmail.com", "gmil.com": "gmail.com", "gmali.com": "gmail.com", "gemail.com": "gmail.com", "gimail.com": "gmail.com",
  "gmail.cim": "gmail.com", "gmail.vom": "gmail.com", "gmail.xom": "gmail.com", "gmail.ocm": "gmail.com", "gmsil.com": "gmail.com",
  "hotmial.com": "hotmail.com", "hotmal.com": "hotmail.com", "hotmai.com": "hotmail.com", "hotmail.co": "hotmail.com",
  "hotmail.con": "hotmail.com", "hotamil.com": "hotmail.com", "hotnail.com": "hotmail.com", "homail.com": "hotmail.com",
  "yaho.com": "yahoo.com", "yahooo.com": "yahoo.com", "yahoo.co": "yahoo.com", "yahoo.con": "yahoo.com", "yhoo.com": "yahoo.com",
  "yaoo.com": "yahoo.com", "outlok.com": "outlook.com", "outloo.com": "outlook.com", "outlook.co": "outlook.com",
  "outlook.con": "outlook.com", "iclod.com": "icloud.com", "icloud.co": "icloud.com", "icoud.com": "icloud.com",
  "aol.co": "aol.com", "aol.con": "aol.com", "comcast.com": "comcast.net", "sbcglobal.com": "sbcglobal.net",
};
/** Top-level domains that are a typo of .com/.net/.org, not a real ending. */
const TYPO_TLDS = new Set(["con", "cmo", "ocm", "comm", "vom", "xom", "cpm", "ccom", "coom", "nett", "ent", "orgg", "ogr"]);

/** Mail servers of domain-parking services: the domain is for sale, nobody reads its mail. */
const PARKED_MX = /(^|\.)(parkingcrew\.net|sedoparking\.com|bodis\.com|above\.com|parklogic\.com|dan\.com|afternic\.com|undeveloped\.com|hugedomains\.com|domainmarket\.com)$/;

const ROLE = new Set([
  "info", "contact", "hello", "admin", "office", "sales", "support", "enquiries", "inquiries", "mail", "team", "help",
  "bookings", "booking", "reservations", "events", "service", "marketing", "accounts", "billing", "reception", "hi",
]);

const NEVER_SEND = new Set(["noreply", "no-reply", "donotreply", "do-not-reply", "postmaster", "mailer-daemon", "abuse", "bounce", "bounces", "spam"]);

/** Addresses on the big free mail services, where a "company domain" rule must not apply. */
export function isWebmail(domain: string): boolean {
  return domain.toLowerCase() in WEBMAIL;
}

export function providerFromMx(hosts: string[]): MailProvider {
  const all = hosts.join(" ").toLowerCase();
  if (/(^|[\s.])(google|googlemail)\.com\b/.test(all)) return "google";
  if (/outlook\.com\b|\.protection\.outlook\.|office365/.test(all)) return "microsoft";
  if (/yahoodns\.net\b/.test(all)) return "yahoo";
  if (/pphosted\.com|mimecast\.|barracudanetworks\.com|messagelabs\.com|iphmx\.com|trendmicro|sophos|fireeyecloud|proofpoint/.test(all)) return "gateway";
  return hosts.length ? "other" : "unknown";
}

/** Mail server names with priority and trailing dot removed. A lone "0 ." (null MX) means the domain takes no mail. */
export function mxHosts(records: string[]): string[] {
  return records.map((r) => r.replace(/^\d+\s*/, "").replace(/\.$/, "").trim().toLowerCase()).filter(Boolean);
}

/** Problems with how the address is written, beyond "has an @ and a dot". Null when it is fine. */
export function syntaxProblem(email: string): string | null {
  if (!isEmailAddress(email)) return "Not a valid email address.";
  const at = email.lastIndexOf("@");
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64) return "The part before the @ is longer than email allows.";
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return "The part before the @ has a misplaced dot.";
  if (!/^[a-z0-9.!#$%&*+/=?^_`{|}~-]+$/.test(local)) return "The part before the @ has characters email does not allow.";
  if (domain.length > 253) return "The domain is longer than email allows.";
  const labels = domain.split(".");
  if (labels.some((l) => l.length === 0 || l.length > 63 || !/^[a-z0-9-]+$/.test(l) || l.startsWith("-") || l.endsWith("-"))) {
    return "The domain is not written correctly.";
  }
  const tld = labels[labels.length - 1]!;
  if (!/^([a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) return "The domain ending is not real.";
  if (TYPO_TLDS.has(tld)) return `The domain ends in ".${tld}", which looks like a typo.`;
  return null;
}

/** The big free providers only hand out names in a fixed shape; anything else cannot exist there. */
function providerNameProblem(local: string, domain: string): { status: Verification; detail: string } | null {
  const name = local.split("+")[0]!;
  if (domain === "gmail.com" || domain === "googlemail.com") {
    if (!/^[a-z0-9.]+$/.test(name)) return { status: "invalid", detail: "Gmail addresses only use letters, numbers and dots." };
    const bare = name.replace(/\./g, "");
    if (bare.length > 30) return { status: "invalid", detail: "Gmail addresses are at most 30 characters." };
    if (bare.length < 6) return { status: "risky", detail: "Gmail addresses are normally at least 6 characters; this one is shorter." };
  }
  if (["yahoo.com", "ymail.com", "rocketmail.com"].includes(domain)) {
    if (!/^[a-z][a-z0-9._]*$/.test(name)) return { status: "invalid", detail: "Yahoo addresses start with a letter and use only letters, numbers, dots and underscores." };
    if (name.length < 4 || name.length > 32) return { status: "invalid", detail: "Yahoo addresses are 4 to 32 characters." };
  }
  if (["outlook.com", "hotmail.com", "live.com", "msn.com"].includes(domain)) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) return { status: "invalid", detail: "Outlook addresses start with a letter or number and use only letters, numbers, dots, dashes and underscores." };
  }
  return null;
}

function isLocalHost(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || /^(127\.|0\.|10\.|192\.168\.|169\.254\.)/.test(host) || host === "::1";
}

/**
 * `facts` is what DNS and the registry say about the domain. The old form (just
 * the MX list, or null when the lookup failed) still works. A lookup that did
 * not finish leaves the address unchecked, never invalid.
 */
export function verifyAddress(emailInput: string, facts: string[] | null | DomainFacts): VerifyResult {
  const f: DomainFacts = facts === null || Array.isArray(facts) ? { mx: facts } : facts;
  const email = emailInput.trim().toLowerCase();
  const syntax = syntaxProblem(email);
  if (syntax) return { status: "invalid", provider: "unknown", detail: syntax };
  const domain = domainOf(email);
  const local = email.slice(0, email.lastIndexOf("@"));
  const typo = TYPO_DOMAINS[domain];
  if (typo) return { status: "invalid", provider: "unknown", detail: `Looks like a typo for ${typo}.` };
  if (DISPOSABLE.has(domain)) return { status: "invalid", provider: "other", detail: "Throwaway address service." };
  if (NEVER_SEND.has(local)) return { status: "invalid", provider: "unknown", detail: "An automated address that nobody reads." };

  let provider: MailProvider;
  if (domain in WEBMAIL) {
    provider = WEBMAIL[domain]!;
    const named = providerNameProblem(local, domain);
    if (named) return { ...named, provider };
  } else {
    if (f.domainExists === false) return { status: "invalid", provider: "unknown", detail: "This domain does not exist." };
    if (f.registration?.expired) return { status: "invalid", provider: "unknown", detail: `The domain registration has run out (${f.registration.detail}).` };
    if (f.registration?.onHold) return { status: "invalid", provider: "unknown", detail: `The domain is on hold at its registry (${f.registration.detail}).` };
    if (f.nullMx) return { status: "invalid", provider: "unknown", detail: "This domain says it accepts no email." };
    if (f.mx === null) return { status: "unchecked", provider: "unknown", detail: "The mail-server lookup did not finish." };
    if (f.mx.length === 0) {
      if (f.hasAddress === true) return { status: "risky", provider: "unknown", detail: "No mail server is listed; mail would go to the website's server, which rarely takes it." };
      if (f.hasAddress === null) return { status: "unchecked", provider: "unknown", detail: "The mail-server lookup did not finish." };
      return { status: "invalid", provider: "unknown", detail: "This domain has no mail server, so nothing can be delivered." };
    }
    if (f.mx.every(isLocalHost)) return { status: "invalid", provider: "unknown", detail: "Its mail server points nowhere." };
    if (f.mxResolves === false) return { status: "invalid", provider: "unknown", detail: "Its mail server does not exist, so nothing can be delivered." };
    if (f.mx.every((h) => PARKED_MX.test(h))) return { status: "invalid", provider: "unknown", detail: "The domain is parked (for sale); nobody reads its mail." };
    provider = providerFromMx(f.mx);
  }

  if (ROLE.has(local)) return { status: "valid", provider, detail: "Shared inbox (e.g. info@). Fine for small businesses; replies are less likely." };
  if (provider === "gateway") return { status: "risky", provider, detail: "Behind a corporate mail filter. Cold email is filtered hard here." };
  return { status: "valid", provider, detail: "Mail server found." };
}

/**
 * A bounce whose reason is that the domain itself is gone (no such domain, no
 * mail host), not one mailbox. Other addresses there are then checked again.
 */
export function bounceMeansDomainGone(detail: string | null | undefined): boolean {
  return /\b5\.1\.2\b|\b5\.4\.4\b|\b5\.1\.10\b|domain (?:name )?(?:not found|does not exist|doesn't exist)|host (?:not found|unknown)|unknown host|no such domain|nxdomain|unrouteable (?:address|domain)|no mx|null mx/i.test(detail ?? "");
}
