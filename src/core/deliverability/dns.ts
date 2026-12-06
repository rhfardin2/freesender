/**
 * Sender DNS checks: MX, SPF, DKIM, DMARC and (for SMTP2GO) the return-path
 * record. An inbox cannot be switched on while any check fails.
 */
import type { ConnectorKind } from "../connectors/types";

export type DnsRecordType = "TXT" | "MX" | "CNAME" | "A";
/** Returns the record values for a name, or an empty list when there are none. */
export type DnsResolver = (name: string, type: DnsRecordType) => Promise<string[]>;

export type DnsCheckRecord = {
  status: "pass" | "warn" | "fail";
  title: string;
  detail: string;
  fix?: string;
};

export type DnsReport = {
  domain: string;
  checkedAt: number;
  overall: "pass" | "warn" | "fail";
  checks: Record<string, DnsCheckRecord>;
};

const TYPE_CODE: Record<DnsRecordType, number> = { TXT: 16, MX: 15, CNAME: 5, A: 1 };

/** DNS over HTTPS (JSON form). Works anywhere fetch works. */
export function dohResolver(
  fetchImpl: typeof fetch = fetch,
  endpoint = "https://cloudflare-dns.com/dns-query",
): DnsResolver {
  return async (name, type) => {
    const url = `${endpoint}?name=${encodeURIComponent(name)}&type=${type}`;
    const res = await fetchImpl(url, { headers: { accept: "application/dns-json" } });
    if (!res.ok) throw new Error(`DNS lookup failed for ${name} (${res.status})`);
    const body = (await res.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
    // 0 = found, 3 = no such name. Anything else (2 = server failure, 5 = refused) says nothing about the
    // records: treat it as a failed lookup, never as "no records", or a passing hiccup marks good leads invalid
    // and pauses healthy inboxes.
    if (body.Status !== undefined && body.Status !== 0 && body.Status !== 3) throw new Error(`DNS lookup failed for ${name} (status ${body.Status})`);
    return (body.Answer ?? [])
      .filter((a) => a.type === TYPE_CODE[type])
      .map((a) => (type === "TXT" ? joinTxt(a.data) : a.data.replace(/\.$/, "")));
  };
}

/** A TXT answer arrives as one or more quoted chunks: `"v=spf1 …" "…"`. */
function joinTxt(data: string): string {
  const chunks = data.match(/"((?:[^"\\]|\\.)*)"/g);
  if (!chunks) return data;
  return chunks.map((c) => c.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
}

const TWO_PART_SUFFIXES = new Set([
  "co.uk", "org.uk", "me.uk", "ltd.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au",
  "co.nz", "org.nz", "co.za", "com.br", "com.mx", "co.in", "com.sg", "com.bd", "co.jp",
]);

/** Best-effort registrable domain: `mail.example.co.uk` → `example.co.uk`. */
export function organizationalDomain(domain: string): string {
  const labels = domain.toLowerCase().split(".");
  if (labels.length <= 2) return labels.join(".");
  const lastTwo = labels.slice(-2).join(".");
  return labels.slice(TWO_PART_SUFFIXES.has(lastTwo) ? -3 : -2).join(".");
}

const SPF_INCLUDE: Partial<Record<ConnectorKind, { include: string; label: string }>> = {
  gmail: { include: "_spf.google.com", label: "Google" },
  graph: { include: "spf.protection.outlook.com", label: "Microsoft 365" },
};

const DEFAULT_SELECTORS: Partial<Record<ConnectorKind, string[]>> = {
  gmail: ["google"],
  graph: ["selector1", "selector2"],
};

export type CheckDomainOptions = {
  resolve: DnsResolver;
  connector: ConnectorKind;
  /** e.g. "s1112036" for SMTP2GO, "google", "selector1". */
  dkimSelector?: string | null;
  /** e.g. "go.example.com". Checked only when set; a problem here is a warning, not a block. */
  trackingHost?: string | null;
  now?: number;
};

export async function checkDomain(domainInput: string, opts: CheckDomainOptions): Promise<DnsReport> {
  const domain = domainInput.trim().toLowerCase();
  const { resolve, connector } = opts;
  const checks: Record<string, DnsCheckRecord> = {};
  const safe = async (name: string, type: DnsRecordType): Promise<string[] | null> => {
    try {
      return await resolve(name, type);
    } catch {
      return null;
    }
  };
  const lookupFailed = (title: string): DnsCheckRecord => ({
    status: "warn",
    title,
    detail: "The DNS lookup did not finish. Run the check again.",
  });

  // MX: without it replies and bounces have nowhere to go.
  // A "null MX" (0 .) is a domain announcing that it accepts no mail at all.
  const mxAll = await safe(domain, "MX");
  const mx = mxAll ? mxAll.filter((r) => r.replace(/^\d+\s*/, "").replace(/\.$/, "").trim() !== "") : null;
  checks.mx = !mx
    ? lookupFailed("Receives email (MX)")
    : mx.length > 0
      ? { status: "pass", title: "Receives email (MX)", detail: `${mx.length} mail server record(s) found.` }
      : {
          status: "fail",
          title: "Receives email (MX)",
          detail: "This domain has no MX record, so replies and bounces cannot arrive.",
          fix: "Turn on email receiving for the domain (for example Cloudflare Email Routing).",
        };

  // SPF
  const txt = await safe(domain, "TXT");
  if (!txt) {
    checks.spf = lookupFailed("SPF");
  } else {
    const spf = txt.filter((t) => /^v=spf1(\s|$)/i.test(t));
    const wanted = SPF_INCLUDE[connector];
    if (spf.length > 1) {
      checks.spf = {
        status: "fail",
        title: "SPF",
        detail: "There are two or more SPF records. Receivers treat that as a failure.",
        fix: "Merge them into one TXT record that starts with v=spf1.",
      };
    } else if (spf.length === 0) {
      checks.spf =
        connector === "smtp2go"
          ? {
              status: "warn",
              title: "SPF",
              detail: "No SPF record on this domain. SMTP2GO passes SPF through its return-path record, so sending still works.",
              fix: 'Add a TXT record such as "v=spf1 include:spf.smtp2go.com ~all" so other mail from this domain is covered too.',
            }
          : {
              status: "fail",
              title: "SPF",
              detail: "No SPF record found.",
              fix: wanted
                ? `Add a TXT record: v=spf1 include:${wanted.include} ~all`
                : "Add a TXT record that starts with v=spf1 and lists your mail provider.",
            };
    } else {
      const record = spf[0]!;
      const allowsSomeone = record.split(/\s+/).slice(1).some((term) => !/^[+?~-]?all$/i.test(term));
      if (!allowsSomeone) {
        checks.spf = {
          status: connector === "smtp2go" || connector === "dryrun" ? "warn" : "fail",
          title: "SPF",
          detail: "The SPF record lists no mail servers at all, so it says nobody may send for this domain.",
          fix: "Add your mail provider to the record, for example include:spf.smtp2go.com.",
        };
      } else if (/\+all\b/i.test(record)) {
        checks.spf = {
          status: "fail",
          title: "SPF",
          detail: "The SPF record ends in +all, which lets anyone send as this domain.",
          fix: "Change +all to ~all.",
        };
      } else if (wanted && !record.toLowerCase().includes(`include:${wanted.include}`)) {
        checks.spf = {
          status: "fail",
          title: "SPF",
          detail: `The SPF record does not include ${wanted.label}.`,
          fix: `Add include:${wanted.include} to the record.`,
        };
      } else if (/\?all\b/i.test(record) || !/[~-]all\b/i.test(record)) {
        checks.spf = {
          status: "warn",
          title: "SPF",
          detail: "The SPF record does not end in ~all or -all, so it gives receivers no clear rule.",
          fix: "End the record with ~all.",
        };
      } else {
        checks.spf = { status: "pass", title: "SPF", detail: "One valid SPF record found." };
      }
    }
  }

  // DKIM
  const given = opts.dkimSelector?.trim().toLowerCase() || null;
  const selectors = given ? [given] : (DEFAULT_SELECTORS[connector] ?? []);
  if (selectors.length === 0) {
    checks.dkim = {
      status: "warn",
      title: "DKIM",
      detail: "Not checked yet, because the DKIM selector is not known.",
      fix:
        connector === "smtp2go"
          ? 'Enter the selector from SMTP2GO\'s "Verified Senders" page. It looks like s1234567.'
          : "Enter the DKIM selector your mail provider gave you.",
    };
  } else {
    let found: string | null = null;
    let failedLookup = false;
    for (const selector of selectors) {
      const records = await safe(`${selector}._domainkey.${domain}`, "TXT");
      if (!records) failedLookup = true;
      else if (records.some((r) => /(^|;)\s*p=[A-Za-z0-9+/]{20,}/.test(r.replace(/\s+/g, "")))) {
        found = selector;
        break;
      }
    }
    checks.dkim = found
      ? { status: "pass", title: "DKIM", detail: `Signing key found at ${found}._domainkey.${domain}.` }
      : failedLookup
        ? lookupFailed("DKIM")
        : {
            status: "fail",
            title: "DKIM",
            detail: `No DKIM key found at ${selectors.map((s) => `${s}._domainkey`).join(" or ")}.`,
            fix: "Add the DKIM record your mail provider shows for this domain, then check again.",
          };
  }

  // DMARC: the domain's own record, else the organizational domain's.
  const org = organizationalDomain(domain);
  let dmarc = await safe(`_dmarc.${domain}`, "TXT");
  let dmarcAt = domain;
  if (dmarc && dmarc.filter(isDmarc).length === 0 && org !== domain) {
    dmarc = await safe(`_dmarc.${org}`, "TXT");
    dmarcAt = org;
  }
  if (!dmarc) {
    checks.dmarc = lookupFailed("DMARC");
  } else {
    const records = dmarc.filter(isDmarc);
    if (records.length === 0) {
      checks.dmarc = {
        status: "fail",
        title: "DMARC",
        detail: "No DMARC record found. Gmail and Outlook expect one.",
        fix: `Add a TXT record at _dmarc.${org}: v=DMARC1; p=none; rua=mailto:dmarc@${org}`,
      };
    } else if (records.length > 1) {
      checks.dmarc = {
        status: "fail",
        title: "DMARC",
        detail: "There are two or more DMARC records. Receivers ignore all of them.",
        fix: "Keep exactly one.",
      };
    } else {
      const record = records[0]!;
      const policy = /(?:^|;)\s*p\s*=\s*(none|quarantine|reject)/i.exec(record)?.[1]?.toLowerCase();
      const hasReports = /(?:^|;)\s*rua\s*=/i.test(record);
      if (!policy) {
        checks.dmarc = {
          status: "fail",
          title: "DMARC",
          detail: "The DMARC record has no valid policy (p=).",
          fix: "Set p=none, p=quarantine or p=reject.",
        };
      } else if (policy === "none" && !hasReports) {
        checks.dmarc = {
          status: "warn",
          title: "DMARC",
          detail: `Policy is "none" with no report address, so you will not hear about failures (record at _dmarc.${dmarcAt}).`,
          fix: `Add rua=mailto:dmarc@${org} to the record.`,
        };
      } else {
        checks.dmarc = {
          status: "pass",
          title: "DMARC",
          detail: `Policy "${policy}" found at _dmarc.${dmarcAt}.`,
        };
      }
    }
  }

  // SMTP2GO return path: s1234567 → em1234567.<domain> must point at SMTP2GO.
  const accountId = connector === "smtp2go" && given ? /^s(\d+)$/.exec(given)?.[1] : undefined;
  if (accountId) {
    const host = `em${accountId}.${domain}`;
    const cname = await safe(host, "CNAME");
    checks.returnPath = !cname
      ? lookupFailed("Return path")
      : cname.some((c) => c.toLowerCase().includes("smtp2go"))
        ? { status: "pass", title: "Return path", detail: `${host} points at SMTP2GO, so SPF lines up with your domain.` }
        : {
            status: "fail",
            title: "Return path",
            detail: `${host} does not point at SMTP2GO, so SPF will not line up with your domain.`,
            fix: "Add the return-path CNAME shown on SMTP2GO's Verified Senders page.",
          };
  }

  // Tracking address: must sit on the sender's own domain and resolve somewhere.
  const trackingHost = opts.trackingHost?.trim().toLowerCase() || null;
  if (trackingHost) {
    const org = organizationalDomain(domain);
    if (trackingHost !== org && !trackingHost.endsWith(`.${org}`)) {
      checks.tracking = {
        status: "warn",
        title: "Tracking address",
        detail: `${trackingHost} is not on ${org}. Links on a different domain from the sender look suspicious to spam filters.`,
        fix: `Use a name on your own domain, such as go.${org}.`,
      };
    } else {
      const [cname, a] = await Promise.all([safe(trackingHost, "CNAME"), safe(trackingHost, "A")]);
      checks.tracking =
        cname === null && a === null
          ? lookupFailed("Tracking address")
          : (cname?.length ?? 0) + (a?.length ?? 0) > 0
            ? { status: "pass", title: "Tracking address", detail: `${trackingHost} resolves.` }
            : {
                status: "warn",
                title: "Tracking address",
                detail: `${trackingHost} does not exist in DNS yet, so tracked and unsubscribe links would not open.`,
                fix: "Point it at the app (a Workers custom domain, or the satellite Worker for domains in another Cloudflare account).",
              };
    }
  }

  const statuses = Object.values(checks).map((c) => c.status);
  const overall = statuses.includes("fail") ? "fail" : statuses.includes("warn") ? "warn" : "pass";
  return { domain, checkedAt: opts.now ?? Date.now(), overall, checks };
}

function isDmarc(record: string): boolean {
  return /^v=DMARC1(\s*;|$)/i.test(record.trim());
}
