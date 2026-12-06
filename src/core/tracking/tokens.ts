/** Signed, self-contained tokens for tracking links, the open pixel and unsubscribe links. Nothing is looked up to verify one. */
import { hmacSign } from "../crypto";

export type TokenData =
  | { t: "c"; j: string; u: string } // click: job id, destination
  | { t: "o"; j: string } // open: job id
  | { t: "u"; l: string; c?: string }; // unsubscribe: lead id, campaign id

const enc = new TextEncoder();
const dec = new TextDecoder();

function toBase64Url(text: string): string {
  let bin = "";
  for (const b of enc.encode(text)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): string {
  const std = value.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(std + "=".repeat((4 - (std.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return dec.decode(bytes);
}

export async function signToken(secret: string, data: TokenData): Promise<string> {
  const payload = toBase64Url(JSON.stringify(data));
  const sig = (await hmacSign(secret, `track:${payload}`)).slice(0, 22);
  return `${payload}.${sig}`;
}

/** The data inside a token, or null when it was not made by this app or has been altered. */
export async function readToken(secret: string, token: string): Promise<TokenData | null> {
  const [payload, sig, extra] = token.replace(/\.gif$/i, "").split(".");
  if (!payload || !sig || extra !== undefined) return null;
  const expected = (await hmacSign(secret, `track:${payload}`)).slice(0, 22);
  // Compare through a second HMAC so timing does not reveal how many characters matched.
  if ((await hmacSign(secret, `cmp:${sig}`)) !== (await hmacSign(secret, `cmp:${expected}`))) return null;
  try {
    const data = JSON.parse(fromBase64Url(payload)) as TokenData;
    return data && typeof data === "object" && typeof data.t === "string" ? data : null;
  } catch {
    return null;
  }
}

const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** A short code for clean own-site links (…/?r=k3j9x2ma). 8 characters, about 39 bits. */
export function newTrackCode(length = 8): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}
