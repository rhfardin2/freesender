/**
 * RFC 5322 / MIME message building for the connectors that hand a provider a
 * finished email (Gmail API, Microsoft Graph, SMTP), plus the small base64
 * helpers those connectors need and the reverse step for raw inbound mail.
 *
 * Platform-free: TextEncoder, crypto.getRandomValues, btoa/atob only.
 *
 * What a built message looks like:
 *   Date, From, To, Subject, Message-ID, [Reply-To], [In-Reply-To, References],
 *   [extra headers], MIME-Version, Content-Type: multipart/alternative
 *   -> text/plain and text/html, both UTF-8 and quoted-printable.
 *
 * The output is pure ASCII with CRLF line endings and carries no X-Mailer or
 * any other header that names the tool.
 */
import type { Address, InboundFolder, InboundMessage, OutboundMessage } from "../connectors/types";
import { parseInbound } from "../inbound/parse";
import { formatAddress, isEmailAddress, textToHtml } from "./html";

const encoder = new TextEncoder();

const CRLF = "\r\n";
/** RFC 5322 2.1.1: lines SHOULD be at most 78 characters, MUST be at most 998. */
const SOFT_LINE = 78;
const HARD_LINE = 998;
/** RFC 2047: an encoded-word is at most 75 characters, a line holding one at most 76. */
const ENCODED_WORD_MAX = 75;
const ENCODED_LINE_MAX = 76;
/** `=?UTF-8?Q?` + `?=` */
const ENCODED_WORD_OVERHEAD = 12;

const MESSAGE_ID = /^<[^<>\s@]+@[^<>\s@]+>$/;
const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
// Every control character except TAB. CR and LF are what make header injection possible.
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const NON_ASCII = /[^\u0000-\u007f]/;

/**
 * Headers the builder writes itself. Passing one of them in `message.headers`
 * would produce a second copy (invalid, and for Bcc/Cc it would add
 * recipients), so it is refused.
 */
const RESERVED_HEADERS = new Set([
  "date",
  "from",
  "sender",
  "to",
  "cc",
  "bcc",
  "subject",
  "message-id",
  "reply-to",
  "in-reply-to",
  "references",
  "mime-version",
  "content-type",
  "content-transfer-encoding",
  "return-path",
]);

export type BuildMimeOptions = {
  /** Value for the Date header. Defaults to now. */
  date?: Date;
};

// --- validation --------------------------------------------------------------

function assertClean(label: string, value: string): void {
  if (/[\r\n]/.test(value)) throw new Error(`${label} contains a line break.`);
  if (CONTROL.test(value)) throw new Error(`${label} contains a control character.`);
}

function assertAddress(label: string, address: string): void {
  assertClean(label, address);
  if (NON_ASCII.test(address) || !isEmailAddress(address)) {
    throw new Error(`${label} is not a valid email address.`);
  }
}

function assertMessageId(label: string, value: string): void {
  assertClean(label, value);
  if (NON_ASCII.test(value) || !MESSAGE_ID.test(value)) {
    throw new Error(`${label} must look like <id@domain>.`);
  }
}

// --- RFC 2047 encoded-words ----------------------------------------------------

/** Characters that may appear as themselves in a Q encoded-word in any header position. */
function isQSafe(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    byte === 0x21 || // !
    byte === 0x2a || // *
    byte === 0x2b || // +
    byte === 0x2d || // -
    byte === 0x2f // /
  );
}

function hexByte(byte: number): string {
  return `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * `text` as one or more UTF-8 encoded-words, joined by a folding line break.
 * Q encoding when that is the shorter form (mostly-ASCII text stays readable),
 * B otherwise. A character is never split between two words.
 *
 * @param used characters already on the first line (the `Subject: ` prefix).
 */
function encodedWords(text: string, used: number): string {
  const all = encoder.encode(text);
  let escapes = 0;
  for (const byte of all) if (!isQSafe(byte) && byte !== 0x20) escapes += 1;
  const useQ = all.length + 2 * escapes <= Math.ceil(all.length / 3) * 4;

  const words: string[] = [];
  // Room for the first word; never so little that a long header name forces one character per word.
  let room = Math.min(ENCODED_WORD_MAX, Math.max(ENCODED_LINE_MAX - used, 30));
  let q = "";
  let b: number[] = [];

  const flush = () => {
    if (useQ ? q.length === 0 : b.length === 0) return;
    words.push(useQ ? `=?UTF-8?Q?${q}?=` : `=?UTF-8?B?${bytesToBase64(new Uint8Array(b))}?=`);
    q = "";
    b = [];
    room = ENCODED_WORD_MAX; // continuation lines start with one space: 1 + 75 = 76
  };

  for (const char of text) {
    const bytes = encoder.encode(char);
    if (useQ) {
      let piece = "";
      for (const byte of bytes) piece += byte === 0x20 ? "_" : isQSafe(byte) ? String.fromCharCode(byte) : hexByte(byte);
      if (ENCODED_WORD_OVERHEAD + q.length + piece.length > room) flush();
      q += piece;
    } else {
      if (ENCODED_WORD_OVERHEAD + Math.ceil((b.length + bytes.length) / 3) * 4 > room) flush();
      b.push(...bytes);
    }
  }
  flush();
  return words.join(`${CRLF} `);
}

/**
 * A free-text header value. ASCII text stays as it is. Otherwise only the
 * stretch from the first to the last word that needs it is encoded, so a
 * subject like "Re: Acme — website concept" keeps a readable "Re: Acme" in
 * the raw header.
 */
function unstructured(value: string, used: number): string {
  if (!NON_ASCII.test(value)) return value;
  const words = value.split(" ");
  let first = 0;
  while (!NON_ASCII.test(words[first]!)) first += 1;
  let last = words.length - 1;
  while (!NON_ASCII.test(words[last]!)) last -= 1;
  const head = words.slice(0, first).join(" ");
  const tail = words.slice(last + 1).join(" ");
  const prefix = head ? `${head} ` : "";
  // The spaces next to plain text stay outside the encoded-words, where they are kept as written.
  return prefix + encodedWords(words.slice(first, last + 1).join(" "), used + prefix.length) + (tail ? ` ${tail}` : "");
}

/** `Name <address>` with the display name quoted or encoded as needed. */
function mailbox(label: string, entry: Address, used: number): string {
  assertAddress(`${label} address`, entry.address);
  const name = entry.name?.trim();
  if (!name) return entry.address;
  assertClean(`${label} name`, name);
  if (!NON_ASCII.test(name)) return formatAddress(entry.address, name);
  return `${encodedWords(name, used)} <${entry.address}>`;
}

// --- folding -------------------------------------------------------------------

/**
 * `Name: value` folded so no line passes 78 characters where a space allows
 * it. A value that already contains folds (encoded-words) keeps them.
 */
function foldHeader(name: string, value: string): string {
  const out: string[] = [];
  const physical = `${name}: ${value}`.split(CRLF);
  for (let index = 0; index < physical.length; index++) {
    let line = physical[index]!;
    // Never break inside the "Name: " prefix of the first line.
    let floor = index === 0 ? name.length + 2 : 1;
    while (line.length > SOFT_LINE) {
      let at = line.lastIndexOf(" ", SOFT_LINE);
      if (at < floor) at = line.indexOf(" ", SOFT_LINE);
      if (at < floor || at >= line.length - 1) break;
      out.push(line.slice(0, at));
      line = line.slice(at); // the space itself starts the continuation line
      floor = 1;
    }
    out.push(line);
  }
  for (const line of out) {
    if (line.length > HARD_LINE) throw new Error(`The ${name} header has a line longer than ${HARD_LINE} characters.`);
  }
  return out.join(CRLF);
}

// --- headers -------------------------------------------------------------------

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** RFC 5322 date-time in UTC, e.g. `Thu, 26 Nov 2026 09:05:00 +0000`. */
export function formatMimeDate(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return (
    `${DAYS[date.getUTCDay()]}, ${two(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ` +
    `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} +0000`
  );
}

/**
 * The message headers in sending order, as `[name, value]` pairs whose values
 * are already encoded and folded (a value may contain CRLF + space folds).
 * MIME-Version and Content-Type are not included: they belong to whoever
 * builds the body. Throws when any value would break or forge a header.
 *
 * Exported for transports that only accept structured fields (worker-mailer),
 * so they send exactly the same headers as `buildMime`.
 */
export function buildMessageHeaders(message: OutboundMessage, options: BuildMimeOptions = {}): [name: string, value: string][] {
  const headers: [string, string][] = [];
  const add = (name: string, value: string) => {
    // Strip the "Name: " prefix again: callers get the value only.
    headers.push([name, foldHeader(name, value).slice(name.length + 2)]);
  };

  assertMessageId("Message-ID", message.messageId);
  assertClean("Subject", message.subject);

  add("Date", formatMimeDate(options.date ?? new Date()));
  add("From", mailbox("From", message.from, "From: ".length));
  add("To", mailbox("To", message.to, "To: ".length));
  add("Subject", unstructured(message.subject, "Subject: ".length));
  add("Message-ID", message.messageId);

  if (message.replyTo) {
    assertAddress("Reply-To", message.replyTo);
    add("Reply-To", message.replyTo);
  }

  const references = message.references?.length ? message.references : message.inReplyTo ? [message.inReplyTo] : [];
  if (message.inReplyTo) {
    assertMessageId("In-Reply-To", message.inReplyTo);
    add("In-Reply-To", message.inReplyTo);
  }
  if (references.length) {
    for (const reference of references) assertMessageId("References", reference);
    add("References", references.join(" "));
  }

  const seen = new Set<string>();
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    const lower = name.toLowerCase();
    if (!HEADER_NAME.test(name)) throw new Error(`"${name.slice(0, 40)}" is not a valid header name.`);
    if (RESERVED_HEADERS.has(lower)) throw new Error(`The ${name} header is set by the message itself and cannot be passed as an extra header.`);
    if (seen.has(lower)) throw new Error(`The ${name} header is given twice.`);
    seen.add(lower);
    assertClean(`The ${name} header`, value);
    add(name, unstructured(value, name.length + 2));
  }
  return headers;
}

// --- bodies --------------------------------------------------------------------

/**
 * Quoted-printable (RFC 2045 6.7) of UTF-8 text. Line breaks become CRLF, no
 * line passes 76 characters, trailing whitespace is encoded so relays cannot
 * strip it, and a line that starts with "From " or "." is protected from mbox
 * and SMTP rewriting.
 */
export function encodeQuotedPrintable(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const bytes = encoder.encode(line);
    const startsWithFrom = line.startsWith("From ");
    let encoded = "";
    let column = 0;
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i]!;
      const last = i === bytes.length - 1;
      let token: string;
      if (byte === 0x3d) token = "=3D";
      else if (byte === 0x20 || byte === 0x09) token = last ? hexByte(byte) : String.fromCharCode(byte);
      else if (byte >= 0x21 && byte <= 0x7e) token = String.fromCharCode(byte);
      else token = hexByte(byte);
      if (i === 0 && startsWithFrom) token = "=46";
      // 75 characters of content plus the "=" of a soft break is the 76 limit.
      if (column + token.length > 75) {
        encoded += `=${CRLF}`;
        column = 0;
      }
      if (column === 0 && token === ".") token = "=2E";
      encoded += token;
      column += token.length;
    }
    out.push(encoded);
  }
  return out.join(CRLF);
}

function randomBoundary(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * A complete RFC 5322 message: headers, then multipart/alternative with a
 * text/plain and a text/html part (the HTML defaults to `textToHtml(text)`).
 * Pure ASCII, CRLF line endings.
 *
 * Throws when an address, the subject, a Message-ID or an extra header
 * contains a line break or is otherwise unusable; callers turn that into a
 * permanent send failure without contacting the provider.
 */
export function buildMime(message: OutboundMessage, options: BuildMimeOptions = {}): string {
  const headers = buildMessageHeaders(message, options);
  const text = encodeQuotedPrintable(message.text);
  const html = encodeQuotedPrintable(message.html ?? textToHtml(message.text));

  // 128 random bits; regenerated in the (practically impossible) case a body line collides.
  let boundary = randomBoundary();
  while (text.includes(`--${boundary}`) || html.includes(`--${boundary}`)) boundary = randomBoundary();

  const lines: string[] = headers.map(([name, value]) => `${name}: ${value}`);
  lines.push(
    "MIME-Version: 1.0",
    // Folded: on one line it would be 80 characters.
    "Content-Type: multipart/alternative;",
    ` boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: quoted-printable",
    "",
    text,
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: quoted-printable",
    "",
    html,
    `--${boundary}--`,
    "",
  );
  return lines.join(CRLF);
}

// --- base64 helpers --------------------------------------------------------------

/** Standard base64 of the message bytes (Microsoft Graph MIME send). */
export function mimeToBase64(mime: string): string {
  return bytesToBase64(encoder.encode(mime));
}

/** URL-safe base64 without padding (the Gmail API `raw` field). */
export function mimeToBase64Url(mime: string): string {
  return mimeToBase64(mime).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes standard or URL-safe base64, with or without padding. */
export function base64ToBytes(input: string): Uint8Array {
  const standard = input.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  const binary = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// --- inbound -------------------------------------------------------------------

export type InboundMeta = {
  providerId: string;
  providerThreadId?: string;
  /** When the provider says it arrived (ms). Falls back to the Date header, then to now. */
  receivedAt?: number;
  folder?: InboundFolder;
};

/**
 * The connector-level view of a raw RFC 822 message: the threading headers
 * and addresses, with the raw source attached. A message that cannot be
 * parsed still comes back (with empty fields) so one broken email never
 * blocks the mailbox cursor.
 */
export async function inboundFromRaw(raw: Uint8Array, meta: InboundMeta): Promise<InboundMessage> {
  const base = { providerId: meta.providerId, providerThreadId: meta.providerThreadId, raw, folder: meta.folder };
  try {
    const parsed = await parseInbound(raw);
    return {
      ...base,
      messageId: parsed.messageId ?? undefined,
      inReplyTo: parsed.inReplyTo ?? undefined,
      references: parsed.references,
      from: { address: parsed.from.address, name: parsed.from.name || undefined },
      to: parsed.to.map((address) => ({ address })),
      subject: parsed.subject,
      receivedAt: meta.receivedAt ?? parsed.date ?? Date.now(),
    };
  } catch {
    return { ...base, references: [], from: { address: "" }, to: [], subject: "", receivedAt: meta.receivedAt ?? Date.now() };
  }
}

/** Largest inbound email the app downloads whole. Bigger ones are stored as their headers and a note. */
export const MAX_INBOUND_BYTES = 5 * 1024 * 1024;

/**
 * A response body, read up to `limit` bytes. Null when it is longer: the rest is
 * discarded unread, so one huge email cannot fill the Worker's memory.
 */
export async function readCapped(res: Response, limit: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** Headers worth keeping when an email is too large: enough to match it to its thread and its sender. */
const KEPT_HEADERS = new Set(["from", "to", "cc", "reply-to", "subject", "date", "message-id", "in-reply-to", "references", "content-type", "auto-submitted", "precedence", "x-failed-recipients", "x-autoreply", "x-autorespond"]);

/** A stand-in for an email too large to download: its own headers, and a short note as the body. */
export function headersOnlyRaw(headers: { name: string; value: string }[]): Uint8Array {
  const lines = headers
    .filter((h) => KEPT_HEADERS.has(h.name.toLowerCase()) && h.name.toLowerCase() !== "content-type")
    .map((h) => `${h.name}: ${h.value.replace(/[\r\n]+/g, " ")}`);
  lines.push("Content-Type: text/plain; charset=utf-8", "", "(This email was too large to download into the app. Open it in the inbox itself to read it.)", "");
  return new TextEncoder().encode(lines.join("\r\n"));
}
