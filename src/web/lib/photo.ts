import { isWebmail } from "../../core/leads/verify";

/**
 * A face or a logo for an email address, found from the owner's browser:
 * 1. the person's Gravatar (by a SHA-256 of the address; nothing is shown if they have none),
 * 2. else the business's own site icon: the lead's website, or the address's domain when it is not webmail.
 * Gmail, iCloud and Outlook profile photos are private to those companies and cannot be fetched.
 * Answers are remembered for a week in localStorage, so a list does not ask again on every visit.
 */

export type Photo = { src: string; kind: "photo" | "logo" } | null;

const STORE = "avatar-photos:v1";
const WEEK = 7 * 86_400_000;
const memory = new Map<string, Photo>();
const pending = new Map<string, Promise<Photo>>();
let saved: Record<string, { p: Photo; at: number }> | null = null;

function store(): Record<string, { p: Photo; at: number }> {
  if (saved) return saved;
  try {
    saved = JSON.parse(localStorage.getItem(STORE) ?? "{}") as Record<string, { p: Photo; at: number }>;
  } catch {
    saved = {};
  }
  return saved;
}

function remember(key: string, photo: Photo) {
  memory.set(key, photo);
  const all = store();
  all[key] = { p: photo, at: Date.now() };
  try {
    // Keep the newest 800 answers.
    const keys = Object.keys(all);
    if (keys.length > 800) for (const k of keys.sort((a, b) => all[a]!.at - all[b]!.at).slice(0, keys.length - 800)) delete all[k];
    localStorage.setItem(STORE, JSON.stringify(all));
  } catch {
    /* storage full or blocked: memory still works */
  }
}

export function knownPhoto(email: string, website?: string | null): Photo | undefined {
  const key = photoKey(email, website);
  if (memory.has(key)) return memory.get(key);
  const hit = store()[key];
  if (hit && Date.now() - hit.at < WEEK) {
    memory.set(key, hit.p);
    return hit.p;
  }
  return undefined;
}

const photoKey = (email: string, website?: string | null) => `${email.trim().toLowerCase()}|${siteHost(website) ?? ""}`;

/** "https://www.prairiestonefarm.com/about" -> "prairiestonefarm.com". */
export function siteHost(website?: string | null): string | null {
  const raw = (website ?? "").trim();
  if (!raw) return null;
  try {
    const host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, "");
    return host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Loads an image; a missing one, or a tiny default icon (16 px or less), is a miss. */
function loads(src: string, minSize: number): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    const timer = setTimeout(() => resolve(false), 6000);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img.naturalWidth > minSize);
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(false);
    };
    img.referrerPolicy = "no-referrer";
    img.src = src;
  });
}

export function findPhoto(email: string, website?: string | null): Promise<Photo> {
  const key = photoKey(email, website);
  const known = knownPhoto(email, website);
  if (known !== undefined) return Promise.resolve(known);
  const running = pending.get(key);
  if (running) return running;
  const job = (async (): Promise<Photo> => {
    const address = email.trim().toLowerCase();
    const at = address.lastIndexOf("@");
    if (at < 1) return null;
    const gravatar = `https://gravatar.com/avatar/${await sha256(address)}?s=160&d=404`;
    if (await loads(gravatar, 1)) return { src: gravatar, kind: "photo" };
    const domain = address.slice(at + 1);
    const host = siteHost(website) ?? (isWebmail(domain) ? null : domain);
    if (host) {
      const icon = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=128`;
      // Google answers a 16 px globe for a site with no icon of its own.
      if (await loads(icon, 16)) return { src: icon, kind: "logo" };
    }
    return null;
  })()
    .catch(() => null)
    .then((photo) => {
      remember(key, photo);
      pending.delete(key);
      return photo;
    });
  pending.set(key, job);
  return job;
}
