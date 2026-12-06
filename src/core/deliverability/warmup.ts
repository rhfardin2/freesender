/**
 * Own-pool warm-up: short, ordinary emails between the owner's own inboxes.
 * A closed pool this small is a weak signal compared with the large warm-up
 * networks; its main value is steady low volume and pulling mail out of spam.
 */
import { seededRandom } from "../content/spintax";

const OPENERS: [string, string][] = [
  ["Quick question about Thursday", "Hi {name},\n\nAre we still on for Thursday afternoon? I can do any time after two.\n\nThanks,\n{me}"],
  ["Notes from this morning", "Hi {name},\n\nThanks for the call this morning. I wrote up the three points we agreed and will send the draft tomorrow.\n\n{me}"],
  ["Invoice for last month", "Hi {name},\n\nCould you confirm you received last month's invoice? I want to close the books this week.\n\nBest,\n{me}"],
  ["Lunch next week?", "Hey {name},\n\nAre you around for lunch next week? Tuesday or Wednesday works for me.\n\n{me}"],
  ["That article you mentioned", "Hi {name},\n\nWhat was the name of the article you mentioned? I wanted to read it over the weekend.\n\nCheers,\n{me}"],
  ["Photos from the shoot", "Hi {name},\n\nThe photos came back and they look good. Which ones should go on the homepage?\n\n{me}"],
  ["Updated schedule", "Hi {name},\n\nThe schedule moved by a day. Does Friday morning still work on your side?\n\nThanks,\n{me}"],
  ["Thanks for the intro", "Hi {name},\n\nThank you for the introduction last week. We spoke yesterday and it went well.\n\nBest,\n{me}"],
  ["Checking the address", "Hi {name},\n\nIs this still the best address to reach you on? I have two on file.\n\n{me}"],
  ["Small favour", "Hey {name},\n\nCould you take a quick look at the draft when you have ten minutes? No rush.\n\nThanks,\n{me}"],
];

const REPLIES = [
  "Hi {name},\n\nYes, that works for me. Talk then.\n\n{me}",
  "Thanks {name}, got it. I'll come back to you by the end of the week.\n\n{me}",
  "Hi {name},\n\nSounds good. Send it over when it's ready.\n\n{me}",
  "Hey {name},\n\nWednesday is better for me. Same place as last time?\n\n{me}",
  "Hi {name},\n\nReceived, thank you. All looks right on my side.\n\nBest,\n{me}",
  "Thanks {name}. Let me check and I'll confirm tomorrow morning.\n\n{me}",
];

const fill = (text: string, name: string, me: string) => text.replace(/\{name\}/g, name || "there").replace(/\{me\}/g, me || "Me");

export function warmupOpener(seed: string, toName: string, fromName: string): { subject: string; text: string } {
  const [subject, body] = OPENERS[Math.floor(seededRandom(seed)() * OPENERS.length)]!;
  return { subject, text: fill(body, toName, fromName) };
}

export function warmupReply(seed: string, toName: string, fromName: string): string {
  return fill(REPLIES[Math.floor(seededRandom(seed)() * REPLIES.length)]!, toName, fromName);
}

/** Warm-up emails per day for an inbox: starts at 2 and adds one a day up to its target. */
export function warmupTargetToday(target: number, enabledAt: number | null, now: number): number {
  if (enabledAt === null) return Math.min(target, 2);
  const days = Math.max(0, Math.floor((now - enabledAt) / 86_400_000));
  return Math.max(1, Math.min(target, 2 + days));
}

/** Warm-up only runs on weekdays in working hours, like real correspondence. */
export function isWarmupHour(weekday: number, minutes: number): boolean {
  return weekday >= 1 && weekday <= 5 && minutes >= 8 * 60 + 30 && minutes <= 17 * 60 + 30;
}
