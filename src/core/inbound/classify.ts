/** Reading what an inbound email means: a bounce, an opt-out, an out-of-office, or a real reply and its mood. */

export type ReplyCategory = "interested" | "not_interested" | "out_of_office" | "wrong_person" | "do_not_contact" | "meeting_booked";

export type BounceInfo = {
  /** The address that could not be reached, when the report names it (the one originally emailed, when the report says). */
  recipient: string | null;
  /** Every address the report names, best first: Original-Recipient, Final-Recipient, X-Failed-Recipients, wording. */
  recipients: string[];
  /** hard = the address does not work. soft = try again later (full mailbox, temporary failure). */
  type: "hard" | "soft";
  /** e.g. "5.1.1" */
  status: string | null;
  diagnostic: string | null;
  /**
   * Not a failure at all: a "delivery delayed" (or relayed / delivered) notice. The server is
   * still trying, so nothing is held, counted or suppressed.
   */
  notice: boolean;
};

const ADDRESS = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

function recipientField(text: string, name: "Original" | "Final"): string | undefined {
  return new RegExp(`^${name}-Recipient:\\s*(?:rfc822;)?\\s*<?([^\\s<>;]+@[^\\s<>;]+)>?`, "im").exec(text)?.[1];
}

/**
 * Reads a delivery failure report. `raw` is the whole email as text; the
 * machine-readable part (RFC 3464) is searched first, then common wording.
 */
export function parseBounce(raw: string, headers: Record<string, string>): BounceInfo {
  const text = raw.replace(/\r\n[ \t]+/g, " ");
  // Below the top headers: Received lines carry IP addresses like [5.9.120.4] that look like status codes.
  const headerEnd = text.search(/\r?\n\r?\n/);
  const body = headerEnd >= 0 ? text.slice(headerEnd) : text;
  const original = recipientField(text, "Original");
  const final = recipientField(text, "Final");
  const failedHeader = headers["x-failed-recipients"]?.split(",")[0]?.trim();
  const worded = /(?:could not be delivered to|wasn't delivered to|delivery to the following recipients? failed|address (?:not found|couldn't be found)[^\n]*?|unknown user[^\n]*?|no such user[^\n]*?)[\s:<"']*([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i.exec(body)?.[1];
  const diagnostic = /^Diagnostic-Code:\s*(?:smtp;)?\s*(.+)$/im.exec(body)?.[1]?.trim().slice(0, 300) ?? null;
  // A bare x.y.z only counts next to an SMTP reply code ("550 5.1.1 …"), never on its own.
  const status = /^Status:\s*(\d\.\d{1,3}\.\d{1,3})/im.exec(body)?.[1] ?? /\b[45]\d{2}[ -]#?([45]\.\d{1,3}\.\d{1,3})\b/.exec(body)?.[1] ?? null;
  const smtpCode = /\b([45])\d{2}[ -]/.exec(diagnostic ?? "")?.[1];

  let type: BounceInfo["type"];
  if (status) type = status.startsWith("5") ? "hard" : "soft";
  else if (smtpCode) type = smtpCode === "5" ? "hard" : "soft";
  else type = /mailbox (?:is )?full|over quota|quota exceeded|temporar|try again later|deferred|delayed/i.test(body) ? "soft" : "hard";
  // A full mailbox or a policy/spam block is not a dead address, whatever the code says.
  if (/^5\.2\.2$|^5\.7\.\d+$/.test(status ?? "") || /mailbox (?:is )?full|over quota|quota exceeded/i.test(diagnostic ?? "")) type = "soft";

  // RFC 3464 Action: failed is a bounce; delayed, relayed, delivered and expanded are only news.
  const actions = [...body.matchAll(/^Action:\s*([a-z]+)/gim)].map((m) => m[1]!.toLowerCase());
  const subject = headers.subject ?? "";
  const notice =
    actions.length > 0
      ? actions.every((a) => a !== "failed")
      : !status?.startsWith("5") && /delivery (?:status notification \(delay\)|(?:has been |is )?delayed)|delayed mail|delay(?:ed)? notification|will (?:continue|keep) trying|still trying to deliver/i.test(`${subject}\n${body.slice(0, 5000)}`);

  const recipients = [...new Set([original, final, failedHeader, worded].filter((a): a is string => Boolean(a && ADDRESS.test(a))).map((a) => a.toLowerCase()))];
  return { recipient: recipients[0] ?? null, recipients, type, status, diagnostic, notice };
}

/** The reply itself, without the quoted earlier email, signature separators or mobile footers. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^On .{5,200}wrote:$/i.test(t) || /^-{2,}\s*Original Message\s*-{2,}$/i.test(t) || /^_{10,}$/.test(t)) break;
    if (/^(From|Sent|To|Subject|Date):\s/i.test(t) && out.length > 0 && out.at(-1)!.trim() === "") break;
    if (/^Sent from my /i.test(t) || /^Get Outlook for /i.test(t) || t === "--") break;
    if (t.startsWith(">")) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}

const OPT_OUT = [
  /^\W*(stop|unsubscribe|remove|opt[ -]?out)\W*$/i,
  /\b(unsubscribe|opt (me )?out|take me off|remove (me|us|my (email|address|name))|stop (emailing|contacting|sending|messaging)|do not (contact|email|message)|don'?t (contact|email|message) (me|us)|no more emails|cease (and desist|contact)|leave (me|us) alone)\b/i,
  /^\W*(please )?stop\b/i,
];

/** True when the person is asking not to be emailed again. Checks only their own words, not the quoted email. */
export function isOptOut(replyText: string): boolean {
  const own = stripQuoted(replyText).slice(0, 600);
  if (!own) return false;
  const firstLine = own.split("\n").find((l) => l.trim()) ?? "";
  return OPT_OUT[0]!.test(firstLine) || OPT_OUT[2]!.test(firstLine) || OPT_OUT[1]!.test(own);
}

const MONTHS = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";

/**
 * When an out-of-office note says the person is back, as a timestamp. Looks
 * for "back on / until / returning … <date>". Null when no date is found.
 */
export function returnDate(text: string, now: number): number | null {
  const lead = "(?:back|return(?:ing)?|until|through|till|away (?:until|till)|out of (?:the )?office (?:until|till|through))[^.\\n]{0,40}?";
  const named = new RegExp(`${lead}(?:(${MONTHS})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTHS}))(?:,?\\s+(\\d{4}))?`, "i").exec(text);
  let candidate: number | null = null;
  const year = new Date(now).getUTCFullYear();
  if (named) {
    const month = (named[1] ?? named[4])!.slice(0, 3).toLowerCase();
    const day = Number(named[2] ?? named[3]);
    const monthIndex = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(month);
    candidate = Date.UTC(named[5] ? Number(named[5]) : year, monthIndex, day, 12);
    if (!named[5] && candidate < now - 86_400_000) candidate = Date.UTC(year + 1, monthIndex, day, 12);
  } else {
    const iso = new RegExp(`${lead}(\\d{4})-(\\d{2})-(\\d{2})`, "i").exec(text);
    if (iso) candidate = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), 12);
  }
  if (candidate === null || !Number.isFinite(candidate)) return null;
  // A date in the past or more than 90 days out is more likely a misread than a real return date.
  return candidate > now && candidate < now + 90 * 86_400_000 ? candidate : null;
}

const RULES: [ReplyCategory, RegExp][] = [
  ["wrong_person", /\b(wrong (person|email|address|contact)|not the (right|correct) (person|contact)|no longer (works?|working|with|employed)|i('| a)?m not the (owner|one)|left the company|doesn'?t work here)\b/i],
  ["meeting_booked", /\b(booked (a|the) (call|meeting|time)|i('| ha)?ve scheduled|see you (on|at|then)|calendar invite (sent|accepted))\b/i],
  ["not_interested", /\b(not interested|no,? thank(s| you)|no thanks|we('| a)?re (all set|good|happy with)|already have (a|our)|not (at this time|right now|for us)|pass on this|not looking)\b/i],
  ["interested", /^\W*(yes|yeah|yep|sure|ok(ay)?|sounds good|interested)\b|\b(i('| a)?m interested|we('| a)?re interested|tell me more|send (it|me|over|the)|how much|what('| i)?s the (cost|price)|pricing|love (it|this|the)|looks (great|good|amazing)|let'?s (talk|chat|do it)|call me|give me a call|can we (talk|chat|meet)|would like to)\b/i],
];

/** A first guess at the mood of a real reply, from its own words. Null when nothing matches. */
export function guessCategory(replyText: string): ReplyCategory | null {
  const own = stripQuoted(replyText).slice(0, 800);
  if (!own) return null;
  if (isOptOut(own)) return "do_not_contact";
  for (const [category, pattern] of RULES) if (pattern.test(own)) return category;
  return null;
}

/** Senders that are machines whatever they say: delivery reports and "do not reply" robots. */
const ROBOT_SENDER = /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|donotreply|bounces?|mail-?daemon)$/i;

/**
 * Whether an inbound email goes on to the owner's own mailbox (2026-12-07; owner: "I should only get the
 * replies that are positive or negative or just any kind of replies"). Only what a person wrote: a reply of
 * any mood, or other mail a person sent to the inbox. Out-of-office notes and "thanks for reaching out"
 * auto-acknowledgements, bounce reports and "delivery delayed" notices stay in the app and are not sent on.
 */
export function forwardToOwner(input: { kind: string; fromAddress: string; deliveryNotice?: boolean }): boolean {
  if (input.kind === "reply") return true;
  if (input.kind !== "other" || input.deliveryNotice) return false;
  return !ROBOT_SENDER.test(input.fromAddress.split("@")[0] ?? "");
}
