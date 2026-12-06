const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32, lower case

/** Random id with a readable prefix, e.g. `mbx_3f9k2…`. 20 chars = 100 bits. */
export function newId(prefix: string, length = 20): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ALPHABET[b & 31];
  return `${prefix}_${out}`;
}

/**
 * RFC 5322 Message-ID on the sender's own domain. Generated once per send job
 * and stored, so a retry or a Sent-folder lookup always uses the same value.
 */
export function newMessageId(domain: string): string {
  const clean = domain.trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(clean)) {
    throw new Error(`Invalid domain for Message-ID: ${domain}`);
  }
  return `<${crypto.randomUUID()}@${clean}>`;
}
