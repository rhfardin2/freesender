import { SPAM_WORDS } from "./guard";

/**
 * A sequence score out of 100, in the spirit of Saleshandy's "Sequence Score": a quick grade of the
 * writing and the shape of a sequence, with one tip per check that fails. Pure, so the editor can
 * score unsaved changes as you type.
 */
export type ScoreStep = {
  delayDays: number;
  threadMode: "reply" | "new";
  noLink: boolean;
  variants: { subject: string; body: string; active: boolean }[];
};
export type ScoreCheck = { id: string; label: string; points: number; max: number; tip: string | null };
export type SequenceScore = { score: number; grade: "Great" | "Good" | "Needs work" | "Weak"; checks: ScoreCheck[] };

/** Picks the first option of every spintax group, innermost first, and counts a merge tag as one word. */
export function firstSpin(text: string): string {
  let out = text.replace(/\{\{[^{}]*?\}\}/g, "TAG");
  for (let i = 0; i < 50 && /\{[^{}]*\}/.test(out); i++) out = out.replace(/\{([^{}]*)\}/g, (_, g: string) => g.split("|")[0] ?? "");
  return out;
}

const words = (text: string) => (firstSpin(text).trim().match(/\S+/g) ?? []).length;
const LINK = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|co|dev|app)\/?\S*/i;

export function scoreSequence(steps: ScoreStep[]): SequenceScore {
  const checks: ScoreCheck[] = [];
  const add = (id: string, label: string, max: number, points: number, tip: string) => checks.push({ id, label, max, points, tip: points >= max ? null : tip });
  const live = (s: ScoreStep) => s.variants.filter((v) => v.active && (v.subject.trim() || v.body.trim()));
  const first = steps[0] ? live(steps[0]) : [];
  const firstBodies = first.map((v) => v.body);
  const follow = steps.slice(1);

  add("length", "2 to 5 emails", 10, steps.length >= 2 && steps.length <= 5 ? 10 : steps.length > 5 ? 6 : 3, steps.length < 2 ? "Add a follow-up: most replies come after the first email." : "More than 5 emails starts to feel like spam. Cut the weakest.");
  add(
    "waits",
    "At least 2 days between emails",
    10,
    follow.length === 0 ? 0 : follow.every((s) => s.delayDays >= 2) ? 10 : follow.every((s) => s.delayDays >= 1) ? 5 : 0,
    follow.length === 0 ? "Add a follow-up 2 to 4 days after Email 1." : "Give people 2 days or more before the next email.",
  );
  add("thread", "Follow-ups reply in the same thread", 5, follow.length > 0 && follow.every((s) => s.threadMode === "reply") ? 5 : 0, "Send follow-ups as replies, so they read as a nudge, not a new pitch.");
  const firstHasLink = firstBodies.some((b) => LINK.test(firstSpin(b)));
  add("nolink", "No link in Email 1", 15, first.length > 0 && !firstHasLink ? 15 : 0, "Take the link out of Email 1 and offer it instead (\"want me to send it?\"). Links in a first email are a spam signal.");
  const longest = Math.max(0, ...firstBodies.map(words));
  add(
    "short",
    "Email 1 is 40 to 150 words",
    15,
    longest >= 40 && longest <= 150 ? 15 : longest > 150 && longest <= 200 ? 8 : longest > 0 && longest < 40 ? 8 : 0,
    longest > 150 ? `Email 1 is about ${longest} words. Cut it to 150 or fewer.` : "Email 1 is very short. Say who you are and why you are writing.",
  );
  const subjects = first.map((v) => v.subject.trim()).filter(Boolean);
  const subjectOk = subjects.length > 0 && subjects.every((s) => /^\{\{[^{}]+\}\}$/.test(s) || (words(s) <= 7 && s !== s.toUpperCase()));
  add("subject", "Short, plain subject", 10, subjectOk ? 10 : subjects.length > 0 ? 4 : 0, "Keep the subject to a few small words, like a note from a person. No capitals shouting.");
  add("personal", "Personal details in Email 1", 10, firstBodies.some((b) => /\{\{[^{}]+\}\}/.test(b)) ? 10 : 0, "Add a merge tag such as {{first_name|there}} or {{company}} so each email is about them.");
  const all = steps.flatMap((s) => live(s)).map((v) => `${v.subject}\n${v.body}`.toLowerCase());
  const spam = SPAM_WORDS.filter((w) => all.some((t) => t.includes(w)));
  add("spam", "No spam-filter words", 10, Math.max(0, 10 - spam.length * 5), `Reword: ${spam.slice(0, 3).join(", ")}.`);
  const varied = first.length >= 2 || firstBodies.some((b) => /\{[^{}]*\|[^{}]*\}/.test(b.replace(/\{\{[^{}]*?\}\}/g, "")));
  add("variety", "Wording varies between emails", 10, varied ? 10 : 0, "Vary a few phrases with {this|that}, or add a B version. Identical emails are easy for filters to spot.");
  add("ask", "Email 1 asks a question", 5, firstBodies.some((b) => firstSpin(b).includes("?")) ? 5 : 0, "End Email 1 with one easy question they can answer in a word.");

  const score = Math.round(checks.reduce((a, c) => a + c.points, 0));
  const grade = score >= 85 ? "Great" : score >= 70 ? "Good" : score >= 50 ? "Needs work" : "Weak";
  return { score, grade, checks };
}
