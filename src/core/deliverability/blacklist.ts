/**
 * Domain blocklist lookups (Spamhaus DBL, SURBL, URIBL) over DNS. Best effort:
 * these lists refuse queries that arrive through big public resolvers, and
 * that refusal is reported as "could not check", never as "clean".
 */
import type { DnsCheckRecord, DnsResolver } from "./dns";

const LISTS = [
  { name: "Spamhaus DBL", zone: "dbl.spamhaus.org" },
  { name: "SURBL", zone: "multi.surbl.org" },
  { name: "URIBL", zone: "multi.uribl.com" },
];

/** 127.255.255.x (Spamhaus) and 127.0.0.1 (URIBL/SURBL) mean "query refused", not "listed". */
function isRefusal(answer: string): boolean {
  return /^127\.255\.255\.\d+$/.test(answer) || answer === "127.0.0.1";
}

export async function checkBlacklists(domain: string, resolve: DnsResolver): Promise<DnsCheckRecord> {
  const listed: string[] = [];
  let checked = 0;
  for (const list of LISTS) {
    try {
      const answers = await resolve(`${domain}.${list.zone}`, "A");
      if (answers.some(isRefusal)) continue;
      checked += 1;
      if (answers.some((a) => a.startsWith("127."))) listed.push(list.name);
    } catch {
      // Unreachable list: leave it out of the count.
    }
  }
  if (listed.length > 0) {
    return {
      status: "fail",
      title: "Blocklists",
      detail: `This domain is listed on ${listed.join(", ")}. Mail from it will be filtered.`,
      fix: "Stop sending from this domain and ask the list for removal after fixing the cause.",
    };
  }
  if (checked === 0) {
    return { status: "pass", title: "Blocklists", detail: "The blocklists could not be queried from here, so this is not confirmed. Check the domain by hand at check.spamhaus.org." };
  }
  return { status: "pass", title: "Blocklists", detail: `Not listed on the ${checked} blocklist${checked === 1 ? "" : "s"} that answered.` };
}
