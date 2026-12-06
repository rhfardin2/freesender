/**
 * The content guard. Runs on every rendered email before it can be queued.
 * A "block" stops the email; a "warning" is shown in the review queue.
 * The block rules started life as the checks in the old smtp2go_send.py.
 */

export type GuardIssue = { code: string; message: string };
export type GuardResult = { blocks: GuardIssue[]; warnings: GuardIssue[] };

export type GuardOptions = {
  /** First email of a thread: a "Re:" or "Fwd:" subject would be a lie. */
  isFirstStep: boolean;
  /** This step must not contain any link at all. */
  noLink: boolean;
  maxLinks: number;
  blockPrices: boolean;
  /** Phrases that must never appear, e.g. "I came across". Case-insensitive. */
  bannedPhrases: string[];
  optOutLine: string;
};

export const DEFAULT_GUARD: Omit<GuardOptions, "isFirstStep" | "noLink" | "optOutLine"> = {
  maxLinks: 1,
  blockPrices: true,
  bannedPhrases: ["I came across"],
};

const SHORTENERS = /\b(bit\.ly|tinyurl\.com|t\.co|goo\.gl|rebrand\.ly|cutt\.ly|ow\.ly|is\.gd|buff\.ly|shorturl\.at|rb\.gy|lnkd\.in)\//i;
const URL = /https?:\/\/[^\s<>"')]+/gi;
/** A domain-and-path written without https://, e.g. "demo.example.com/acme/". */
const BARE_LINK = /(?<![/\w.@-])((?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"')]*)/gi;
const ANY_LINK = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|co|dev|app|uk|ca|au)\b(?!@)/i;

export const SPAM_WORDS = [
  "100% free", "act now", "apply now", "as seen on", "best price", "big bucks", "buy now", "cash bonus", "click here", "click below",
  "congratulations", "double your", "earn money", "extra income", "free gift", "free trial", "guarantee", "guaranteed", "incredible deal",
  "limited time", "lowest price", "make money", "money back", "no cost", "no obligation", "once in a lifetime", "order now", "risk-free",
  "risk free", "special promotion", "this isn't spam", "urgent", "winner", "you have been selected", "no strings attached", "act immediately",
];

export function extractLinks(text: string): string[] {
  return [...new Set((text.match(URL) ?? []).map((u) => u.replace(/[.,;:!?]+$/, "")))];
}

function wordCount(text: string): number {
  return (text.trim().match(/\S+/g) ?? []).length;
}

export function checkEmail(subject: string, body: string, opts: GuardOptions): GuardResult {
  const blocks: GuardIssue[] = [];
  const warnings: GuardIssue[] = [];
  const block = (code: string, message: string) => blocks.push({ code, message });
  const warn = (code: string, message: string) => warnings.push({ code, message });
  const both = `${subject}\n${body}`;

  if (!subject.trim()) block("empty_subject", "The subject is empty.");
  if (!body.trim()) block("empty_body", "The email body is empty.");
  if (/[\r\n]/.test(subject)) block("subject_line_break", "The subject has a line break in it.");
  if (/\{\{|\}\}/.test(both)) {
    const tags = [...new Set([...both.matchAll(/\{\{\s*([^{}|]+)/g)].map((m) => m[1]!.trim()))];
    block("unfilled_tag", `A merge tag has no value for this lead${tags.length ? `: ${tags.join(", ")}` : ""}.`);
  } else if (/\{[^{}]*\|[^{}]*\}/.test(both)) {
    block("unresolved_spintax", "A {this|that} choice was left unresolved.");
  } else if (/[{}]/.test(both)) {
    block("stray_brace", "A { or } is left in the email. Check the merge tags and {this|that} choices for a missing or extra brace.");
  }

  const links = extractLinks(body);
  const bare = [...body.replace(URL, " ").matchAll(BARE_LINK)].map((m) => m[1]!);
  if (opts.noLink) {
    if (links.length > 0 || bare.length > 0 || ANY_LINK.test(body.replace(/\S+@\S+/g, " "))) block("link_in_no_link_step", "This step is set to carry no link, but the email has one.");
  } else {
    if (links.length > opts.maxLinks) block("too_many_links", `The email has ${links.length} links. The limit is ${opts.maxLinks}.`);
    if (bare.length > 0) block("bare_link", `A link is written without https:// (${bare[0]}). Many mail apps will not make it clickable.`);
    if (links.some((l) => l.toLowerCase().startsWith("http://"))) block("insecure_link", "A link uses http://. Use https://.");
  }
  if (links.some((l) => /\.pages\.dev\b/i.test(l)) || /\.pages\.dev\b/i.test(body)) block("pages_dev", "The email links to a pages.dev address. Use your own domain.");
  if (links.some((l) => SHORTENERS.test(l.replace(/^https?:\/\//, "")))) block("shortener", "The email uses a link shortener. Spam filters distrust those.");
  if (links.length > 0 && /<a\s/i.test(body)) block("html_in_body", "The body contains HTML. Write plain text; links become clickable on their own.");

  if (opts.blockPrices && /[$£€]\s?\d/.test(both)) block("price", "The email mentions a price.");
  if (opts.isFirstStep && /^\s*(re|fwd?|fw)\s*:/i.test(subject)) block("fake_reply", 'A first email must not start with "Re:" or "Fwd:".');
  if (subject.length > 150) block("subject_too_long", "The subject is over 150 characters.");
  for (const phrase of opts.bannedPhrases) {
    if (phrase.trim() && both.toLowerCase().includes(phrase.trim().toLowerCase())) block("banned_phrase", `The email contains a banned phrase: "${phrase.trim()}".`);
  }
  const optOut = opts.optOutLine.trim().toLowerCase();
  if (optOut && !body.toLowerCase().includes(optOut) && !/\b(unsubscribe|opt[ -]?out|reply\s+"?stop"?)\b/i.test(body)) {
    block("no_opt_out", "The email has no opt-out line.");
  }

  const lower = both.toLowerCase();
  const hits = SPAM_WORDS.filter((w) => lower.includes(w));
  if (hits.length > 0) warn("spam_words", `Wording that spam filters watch for: ${hits.slice(0, 5).join(", ")}.`);
  const caps = (both.match(/\b[A-Z]{4,}\b/g) ?? []).filter((w) => !/^(HTTPS?|ASAP|HVAC|SEO|FAQ|USA|LLC)$/.test(w));
  if (caps.length >= 2) warn("all_caps", `Words in capitals: ${[...new Set(caps)].slice(0, 4).join(", ")}.`);
  if ((subject.match(/!/g) ?? []).length > 0 || (body.match(/!/g) ?? []).length > 2) warn("exclamation", "Exclamation marks read as marketing.");
  if (subject.length > 60) warn("long_subject", "The subject is over 60 characters and will be cut off on phones.");
  const words = wordCount(body);
  if (words > 200) warn("long_body", `The email is ${words} words. Under 150 gets more replies.`);
  if (words > 0 && words < 15) warn("short_body", "The email is very short.");
  if (/\b(dear sir|dear madam|to whom it may concern)\b/i.test(body)) warn("generic_greeting", "The greeting is generic.");
  return { blocks, warnings };
}
