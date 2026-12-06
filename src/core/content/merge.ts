/** Merge tags: {{first_name}}, {{first_name|there}}, plus every custom spreadsheet column. */

export type MergeVars = Record<string, string>;

export type LeadForMerge = {
  email: string;
  firstName: string;
  lastName: string;
  company: string;
  website: string;
  phone: string;
  city: string;
  state: string;
  country: string;
  custom: Record<string, string>;
};

export function leadVars(lead: LeadForMerge, sender: { name: string; address: string }): MergeVars {
  return {
    ...lead.custom,
    email: lead.email,
    first_name: lead.firstName,
    last_name: lead.lastName,
    company: lead.company,
    website: lead.website,
    phone: lead.phone,
    city: lead.city,
    state: lead.state,
    country: lead.country,
    sender_name: sender.name,
    sender_email: sender.address,
  };
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/\s+/g, "_");
}

type Tag = { end: number; key: string; fallback?: string };
const KEY = /^\s*([A-Za-z0-9_ ]+?)\s*(\||\}\})/;

/** Reads one {{key}} or {{key|fallback}} starting at `i`; the fallback may hold whole tags of its own. */
function parseTag(src: string, i: number): Tag | null {
  const head = KEY.exec(src.slice(i + 2, i + 2 + 200));
  if (!head) return null;
  const key = normalizeKey(head[1]!);
  let j = i + 2 + head[0].length;
  if (head[2] === "}}") return { end: j, key };
  const start = j;
  let depth = 0;
  while (j < src.length) {
    if (src.startsWith("{{", j)) {
      depth++;
      j += 2;
    } else if (src.startsWith("}}", j)) {
      if (depth === 0) return { end: j + 2, key, fallback: src.slice(start, j) };
      depth--;
      j += 2;
    } else j++;
  }
  return null;
}

/** Calls `onTag` for each top-level tag and copies the text between them. */
function walk(src: string, onTag: (tag: Tag, raw: string) => string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const at = src.indexOf("{{", i);
    if (at === -1) break;
    const tag = parseTag(src, at);
    if (!tag) {
      out += src.slice(i, at + 2);
      i = at + 2;
      continue;
    }
    out += src.slice(i, at) + onTag(tag, src.slice(at, tag.end));
    i = tag.end;
  }
  return out + src.slice(i);
}

/**
 * Tags with no value and no fallback stay in the text and are reported, so the
 * guard can block the send. A fallback may itself hold tags, as in
 * {{email_1|I had an idea for {{company}}.}}: it is only filled (and its tags
 * only required) when the outer tag has no value. A lead's own text is never
 * read as a tag.
 */
export function renderTemplate(template: string, vars: MergeVars): { text: string; missing: string[] } {
  const missing = new Set<string>();
  const render = (src: string, depth: number): string =>
    walk(src, (tag, raw) => {
      const value = vars[tag.key]?.trim();
      if (value) return value;
      if (tag.fallback !== undefined && depth < 4) return render(tag.fallback.trim(), depth + 1);
      missing.add(tag.key);
      return raw;
    });
  return { text: render(template, 0), missing: [...missing] };
}

/** Every tag a template uses, nested ones included, for the editor's hints. */
export function templateTags(template: string): string[] {
  const tags = new Set<string>();
  const visit = (src: string, depth: number) =>
    walk(src, (tag, raw) => {
      tags.add(tag.key);
      if (tag.fallback !== undefined && depth < 4) visit(tag.fallback, depth + 1);
      return raw;
    });
  visit(template, 0);
  return [...tags];
}
