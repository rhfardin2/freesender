/**
 * Spintax: "{Hi|Hello|Hey} there" picks one option per lead. The pick is a
 * pure function of the seed (lead id + step), so the preview, the approval
 * queue and the real send always show the same text, and no two leads in a
 * row are forced to share wording.
 */

/** FNV-1a, 32-bit. Small, fast and stable across runtimes. */
export function hash32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic pseudo-random numbers in [0, 1) from a string seed (mulberry32). */
export function seededRandom(seed: string): () => number {
  let a = hash32(seed) || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The index of the brace that closes the one at `at`, counting nesting, or -1. */
function closingBrace(text: string, at: number): number {
  let depth = 0;
  for (let j = at; j < text.length; j++) {
    if (text[j] === "{") depth++;
    else if (text[j] === "}" && --depth === 0) return j;
  }
  return -1;
}

/**
 * Resolves every {a|b|c} group, innermost first. Merge tags ({{first_name}},
 * {{first_name|there}}) are left untouched, and so is a brace group with no
 * "|" in it.
 */
export function spin(template: string, seed: string): string {
  let n = 0;
  const resolve = (text: string): string => {
    let out = "";
    let i = 0;
    while (i < text.length) {
      if (text.startsWith("{{", i)) {
        // A merge tag. Its name stays as written; a choice inside its fallback,
        // as in {{first_name|{there|friend}}}, is resolved like any other.
        const end = closingBrace(text, i);
        if (end === -1) return out + text.slice(i);
        const inner = text.slice(i + 2, end - 1);
        const bar = inner.indexOf("|");
        out += bar === -1 ? text.slice(i, end + 1) : `{{${inner.slice(0, bar)}|${resolve(inner.slice(bar + 1))}}}`;
        i = end + 1;
        continue;
      }
      if (text[i] !== "{") {
        out += text[i];
        i++;
        continue;
      }
      // Find the matching brace, splitting top-level options on "|".
      let depth = 0;
      let j = i;
      let start = i + 1;
      const options: string[] = [];
      let closed = false;
      for (; j < text.length; j++) {
        if (text.startsWith("{{", j)) {
          const end = closingBrace(text, j);
          if (end === -1) break;
          j = end;
          continue;
        }
        const ch = text[j];
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            options.push(text.slice(start, j));
            closed = true;
            break;
          }
        } else if (ch === "|" && depth === 1) {
          options.push(text.slice(start, j));
          start = j + 1;
        }
      }
      if (!closed || options.length < 2) {
        out += text[i];
        i++;
        continue;
      }
      const pick = options[hash32(`${seed}#${n++}`) % options.length]!;
      out += resolve(pick);
      i = j + 1;
    }
    return out;
  };
  return resolve(template);
}
