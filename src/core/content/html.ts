const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" };

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESCAPES[ch]!);
}

/**
 * A plain email as the simplest possible HTML, so every mail app shows a real,
 * tappable link. No images, no tracking. The visible link text is the link
 * itself. Same output as `to_html` in the old smtp2go_send.py.
 */
export function textToHtml(text: string): string {
  const escaped = escapeHtml(text);
  // A link ends at a closing bracket or quote, escaped or not: "<https://site/a>" links to https://site/a.
  const linked = escaped.replace(/https:\/\/[^\s<]+/g, (match) => {
    const cut = match.search(/&gt;|&lt;|&quot;|&#x27;|\)/);
    const url = cut === -1 ? match : match.slice(0, cut);
    return `<a href="${url}">${url}</a>${cut === -1 ? "" : match.slice(cut)}`;
  });
  return (
    '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">' +
    linked.replace(/\n/g, "<br>\n") +
    "</div>"
  );
}

/** `Name <address>`, quoting the name when it needs it. */
/** A display name safe for a header: control characters and line breaks become spaces, at most 100 characters. */
export function cleanDisplayName(name: string | null | undefined): string {
  // eslint-disable-next-line no-control-regex
  return (name ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100).trim();
}

export function formatAddress(address: string, name?: string): string {
  const clean = cleanDisplayName(name);
  if (!clean) return address;
  const safe = /^[A-Za-z0-9 .'-]+$/.test(clean) ? clean : `"${clean.replace(/(["\\])/g, "\\$1")}"`;
  return `${safe} <${address}>`;
}

const ADDRESS = /^[^@\s<>"',;]+@[^@\s<>"',;]+\.[a-z]{2,}$/i;

export function isEmailAddress(value: string): boolean {
  return value.length <= 254 && ADDRESS.test(value);
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}
