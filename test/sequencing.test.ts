import { describe, expect, it } from "vitest";
import { checkEmail, DEFAULT_GUARD, extractLinks, type GuardOptions } from "../src/core/content/guard";
import { leadVars, renderTemplate, templateTags } from "../src/core/content/merge";
import { hash32, seededRandom, spin } from "../src/core/content/spintax";
import { effectiveDailyCap, gapMs, jitteredCap, retryDelayMs } from "../src/core/sequencing/pacing";
import { planSends, type MailboxLoad, type PlanInput, type PlanLead } from "../src/core/sequencing/planner";
import { localParts, nextWindow, usHolidays, zonedTimeToUtc } from "../src/core/sequencing/windows";

describe("spintax", () => {
  it("picks one option per group and is the same every time for the same lead", () => {
    const template = "{Hi|Hello|Hey} {{first_name|there}}, {I made|I built} a {site|website {concept|draft}} for you.";
    const a = spin(template, "lead_1:step_1");
    expect(a).toBe(spin(template, "lead_1:step_1"));
    expect(a).toMatch(/^(Hi|Hello|Hey) \{\{first_name\|there\}\}, (I made|I built) a (site|website (concept|draft)) for you\.$/);
  });

  it("varies across leads", () => {
    const variants = new Set(Array.from({ length: 60 }, (_, i) => spin("{a|b|c|d} {e|f|g}", `lead_${i}`)));
    expect(variants.size).toBeGreaterThan(6);
  });

  it("leaves merge tags, single braces and broken groups alone", () => {
    expect(spin("{{first_name|there}} {plain} {unclosed|x", "s")).toBe("{{first_name|there}} {plain} {unclosed|x");
    expect(hash32("abc")).toBe(hash32("abc"));
    const r = seededRandom("seed");
    const first = r();
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(1);
    expect(seededRandom("seed")()).toBe(first);
  });
});

describe("merge tags", () => {
  const lead = { email: "jo@business.test", firstName: "Jo", lastName: "", company: "The Mousa Boat", website: "", phone: "", city: "Sandwick", state: "", country: "UK", custom: { demo: "https://demo.example.com/mousa/", email_1: "Hey Jo,\nfull pre-written email." } };
  const vars = leadVars(lead, { name: "Fardin", address: "hello@example.com" });

  it("fills standard fields, custom columns and fallbacks", () => {
    expect(renderTemplate("Hey {{first_name}}, {{ Company }} — {{demo}} {{last_name|friend}}", vars)).toEqual({
      text: "Hey Jo, The Mousa Boat — https://demo.example.com/mousa/ friend",
      missing: [],
    });
    expect(renderTemplate("{{email_1}}", vars).text).toBe("Hey Jo,\nfull pre-written email.");
  });

  it("reports a tag with no value instead of sending a blank", () => {
    const out = renderTemplate("Hi {{first_name}} {{nickname}} {{phone}}", vars);
    expect(out.missing).toEqual(["nickname", "phone"]);
    expect(out.text).toContain("{{nickname}}");
    expect(templateTags("{{a}} {{ B c }} {{a|x}}")).toEqual(["a", "b_c"]);
  });

  it("fills tags inside a fallback, innermost first", () => {
    const template = "{{email_2|I had a quick idea for {{company}}.}}";
    expect(renderTemplate(template, vars)).toEqual({ text: "I had a quick idea for The Mousa Boat.", missing: [] });
    expect(renderTemplate("{{email_1|Hi {{first_name}}}}", vars).text).toBe("Hey Jo,\nfull pre-written email.");
    expect(templateTags(template).sort()).toEqual(["company", "email_2"]);
    // An unfilled inner tag is reported, so the guard blocks the email instead of sending braces.
    const broken = renderTemplate("{{email_2|Idea for {{nickname}}}}", vars);
    expect(broken.missing).toEqual(["nickname"]);
    // ...but only when the fallback is needed: a lead with the main value is never blocked by it.
    expect(renderTemplate("{{email_1|Idea for {{nickname}}}}", vars)).toEqual({ text: "Hey Jo,\nfull pre-written email.", missing: [] });
    expect(renderTemplate("Hi {{first_name}}, { not a tag } {{ broken", vars).text).toBe("Hi Jo, { not a tag } {{ broken");
  });

  it("never reads a lead's own text as a tag", () => {
    const tricky = leadVars({ ...lead, company: "{{email_1}}" }, { name: "Fardin", address: "hello@example.com" });
    expect(renderTemplate("About {{company}}", tricky).text).toBe("About {{email_1}}");
  });
});

const guardOpts = (over: Partial<GuardOptions> = {}): GuardOptions => ({ ...DEFAULT_GUARD, isFirstStep: true, noLink: false, optOutLine: 'Reply "stop" and I won\'t email again', ...over });
const GOOD_BODY = 'Hey Jo, I made a website for The Mousa Boat.\n\nYour current homepage hides the booking button on a phone and the photos load slowly.\n\nHere it is: https://demo.example.com/mousa/\n\nReply "yes" and I\'ll send the details.\n\nFardin\nReply "stop" and I won\'t email again';
const codes = (r: { blocks: { code: string }[] }) => r.blocks.map((b) => b.code);

describe("content guard", () => {
  it("passes a clean email", () => {
    const result = checkEmail("The Mousa Boat — website concept", GOOD_BODY, guardOpts());
    expect(result.blocks).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("blocks unfilled tags, prices, extra links, pages.dev, shorteners and bare links", () => {
    expect(codes(checkEmail("Hi {{first_name}}", GOOD_BODY, guardOpts()))).toContain("unfilled_tag");
    expect(codes(checkEmail("Hi", GOOD_BODY + "\nOnly $350", guardOpts()))).toContain("price");
    expect(codes(checkEmail("Hi", GOOD_BODY + "\nhttps://other.example.org/x", guardOpts()))).toContain("too_many_links");
    expect(codes(checkEmail("Hi", GOOD_BODY.replace("demo.example.com", "site.pages.dev"), guardOpts()))).toContain("pages_dev");
    expect(codes(checkEmail("Hi", GOOD_BODY.replace("https://demo.example.com/mousa/", "https://bit.ly/abc"), guardOpts()))).toContain("shortener");
    expect(codes(checkEmail("Hi", GOOD_BODY.replace("https://demo", "demo"), guardOpts()))).toContain("bare_link");
    expect(codes(checkEmail("Hi", GOOD_BODY.replace("https://", "http://"), guardOpts()))).toContain("insecure_link");
    expect(codes(checkEmail("Hi", "{Hey|Hi} there " + GOOD_BODY, guardOpts()))).toContain("unresolved_spintax");
  });

  it("blocks a fake reply subject, a banned phrase and a missing opt-out", () => {
    expect(codes(checkEmail("Re: your site", GOOD_BODY, guardOpts()))).toContain("fake_reply");
    expect(codes(checkEmail("Re: your site", GOOD_BODY, guardOpts({ isFirstStep: false })))).not.toContain("fake_reply");
    expect(codes(checkEmail("Hi", "I came across your site. " + GOOD_BODY, guardOpts()))).toContain("banned_phrase");
    expect(codes(checkEmail("Hi", GOOD_BODY.replace(/\nReply "stop".*/, ""), guardOpts()))).toContain("no_opt_out");
    expect(codes(checkEmail("", "", guardOpts()))).toEqual(expect.arrayContaining(["empty_subject", "empty_body"]));
  });

  it("enforces a no-link step", () => {
    const noLinkBody = 'Hey Jo, last note from me about the site.\n\nFardin\nReply "stop" and I won\'t email again';
    expect(checkEmail("Re: x", noLinkBody, guardOpts({ isFirstStep: false, noLink: true })).blocks).toEqual([]);
    expect(codes(checkEmail("Re: x", GOOD_BODY, guardOpts({ isFirstStep: false, noLink: true })))).toContain("link_in_no_link_step");
    expect(codes(checkEmail("Re: x", noLinkBody + "\nsee example.com", guardOpts({ isFirstStep: false, noLink: true })))).toContain("link_in_no_link_step");
  });

  it("warns about spammy wording without blocking", () => {
    const result = checkEmail("LIMITED TIME offer, ACT NOW!", GOOD_BODY + "\nThis is guaranteed.", guardOpts());
    expect(result.blocks).toEqual([]);
    expect(result.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(["spam_words", "all_caps", "exclamation"]));
    expect(extractLinks("a https://x.test/a. b https://x.test/a")).toEqual(["https://x.test/a"]);
  });
});

describe("send windows", () => {
  const schedule = { start: "09:00", end: "11:00", days: [1, 2, 3, 4, 5] };

  it("converts local wall time to the right instant, across a clock change", () => {
    expect(zonedTimeToUtc(2026, 11, 24, 9 * 60, "America/Chicago")).toBe(Date.parse("2026-11-24T15:00:00Z"));
    expect(zonedTimeToUtc(2026, 7, 1, 9 * 60, "America/Chicago")).toBe(Date.parse("2026-07-01T14:00:00Z"));
    expect(zonedTimeToUtc(2026, 3, 30, 9 * 60, "Europe/London")).toBe(Date.parse("2026-03-30T08:00:00Z"));
    expect(localParts(Date.parse("2026-11-24T15:30:00Z"), "America/Chicago")).toMatchObject({ dateKey: "2026-11-24", minutes: 570, weekday: 2 });
  });

  it("opens at 9 in the recipient's morning, or right now if already inside", () => {
    const before = nextWindow(Date.parse("2026-11-24T10:00:00Z"), { ...schedule, timezone: "America/Chicago" })!;
    expect(new Date(before.startMs).toISOString()).toBe("2026-11-24T15:00:00.000Z");
    expect(new Date(before.endMs).toISOString()).toBe("2026-11-24T17:00:00.000Z");
    const inside = nextWindow(Date.parse("2026-11-24T16:10:00Z"), { ...schedule, timezone: "America/Chicago" })!;
    expect(new Date(inside.startMs).toISOString()).toBe("2026-11-24T16:10:00.000Z");
  });

  it("skips weekends and holidays", () => {
    // Friday 27 Nov 2026 after the window → Monday 30 Nov.
    const afterFriday = nextWindow(Date.parse("2026-11-27T18:00:00Z"), { ...schedule, timezone: "America/New_York" })!;
    expect(afterFriday.dateKey).toBe("2026-11-30");
    const holidays = new Set(usHolidays(2026));
    expect(holidays.has("2026-11-26")).toBe(true); // Thanksgiving
    expect(holidays.has("2026-11-27")).toBe(true);
    expect(holidays.has("2026-07-03")).toBe(true); // July 4 is a Saturday: observed Friday
    expect(holidays.has("2026-10-12")).toBe(true); // Columbus Day
    expect(new Set(usHolidays(2027)).has("2027-06-18")).toBe(true); // Juneteenth on a Saturday
    expect(new Set(usHolidays(2022)).has("2022-12-26")).toBe(true); // Christmas on a Sunday: observed Monday
    const skip = nextWindow(Date.parse("2026-11-25T18:00:00Z"), { ...schedule, timezone: "America/New_York", holidays })!;
    expect(skip.dateKey).toBe("2026-11-30");
    expect(nextWindow(0, { ...schedule, days: [], timezone: "UTC" })).toBeNull();
  });
});

describe("pacing", () => {
  it("ramps a new inbox up to its ceiling", () => {
    const day = 86_400_000;
    expect(effectiveDailyCap(30, 0, 0)).toBe(8);
    expect(effectiveDailyCap(30, 0, 3 * day)).toBe(17);
    expect(effectiveDailyCap(30, 0, 30 * day)).toBe(30);
    expect(effectiveDailyCap(5, 0, 0)).toBe(5);
    expect(effectiveDailyCap(30, null, 0)).toBe(30);
  });

  it("keeps gaps inside the range and the daily total uneven", () => {
    const r = seededRandom("x");
    for (let i = 0; i < 200; i++) {
      const g = gapMs(60, 180, r);
      expect(g).toBeGreaterThanOrEqual(60_000);
      expect(g).toBeLessThanOrEqual(180_000);
      const c = jitteredCap(30, r);
      expect(c).toBeGreaterThanOrEqual(25);
      expect(c).toBeLessThanOrEqual(30);
    }
    expect(retryDelayMs(1)).toBe(300_000);
    expect(retryDelayMs(3)).toBe(2_700_000);
  });
});

describe("planner", () => {
  const now = Date.parse("2026-11-24T10:00:00Z"); // a Tuesday
  const base = (over: Partial<PlanInput> = {}): PlanInput => ({
    now,
    horizonMs: 36 * 3600_000,
    schedule: { start: "09:00", end: "11:00", days: [1, 2, 3, 4, 5], timezoneMode: "recipient", timezone: "America/New_York" },
    dailyNewLeads: 100,
    newLeadsByDay: new Map(),
    steps: [{ id: "s1" }, { id: "s2" }, { id: "s3" }],
    leads: [],
    mailboxes: [{ id: "mb_a", kind: "other", dailyCap: 30, minGapSeconds: 60, maxGapSeconds: 180 }],
    load: new Map() as MailboxLoad,
    seed: "test",
    ...over,
  });
  const lead = (n: number, over: Partial<PlanLead> = {}): PlanLead => ({
    campaignLeadId: `cl_${n}`,
    leadId: `led_${n}`,
    timezone: "America/Chicago",
    provider: "other",
    stepsSent: 0,
    nextDueAt: 0,
    mailboxId: null,
    ...over,
  });

  it("schedules inside the recipient's window with uneven gaps", () => {
    const result = planSends(base({ leads: Array.from({ length: 12 }, (_, i) => lead(i)) }));
    expect(result.jobs).toHaveLength(12);
    const times = result.jobs.map((j) => j.scheduledAt).sort((a, b) => a - b);
    expect(times[0]!).toBeGreaterThanOrEqual(Date.parse("2026-11-24T15:00:00Z"));
    expect(times.at(-1)!).toBeLessThan(Date.parse("2026-11-24T17:00:00Z"));
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(60_000);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(180_000);
    expect(new Set(gaps).size).toBeGreaterThan(6);
    expect(times[0]! % 60_000 === 0 && times[1]! % 60_000 === 0).toBe(false);
  });

  it("respects the inbox daily cap and pushes the rest to the next day inside the horizon", () => {
    const input = base({ leads: Array.from({ length: 8 }, (_, i) => lead(i)), mailboxes: [{ id: "mb_a", kind: "other", dailyCap: 5, minGapSeconds: 60, maxGapSeconds: 90 }] });
    const result = planSends(input);
    const byDay = result.jobs.reduce<Record<string, number>>((acc, j) => ({ ...acc, [j.dateKey]: (acc[j.dateKey] ?? 0) + 1 }), {});
    expect(byDay).toEqual({ "2026-11-24": 5, "2026-11-25": 3 });
  });

  it("limits new leads per day but never holds back follow-ups", () => {
    const leads = [lead(1), lead(2), lead(3), lead(4, { stepsSent: 1, mailboxId: "mb_a" }), lead(5, { stepsSent: 2, mailboxId: "mb_a" })];
    const result = planSends(base({ leads, dailyNewLeads: 1, horizonMs: 10 * 3600_000 }));
    const planned = result.jobs.map((j) => j.campaignLeadId);
    expect(planned.slice(0, 2)).toEqual(["cl_5", "cl_4"]); // furthest along first
    expect(result.jobs.filter((j) => j.stepIndex === 0)).toHaveLength(1);
    expect(result.jobs.find((j) => j.campaignLeadId === "cl_5")!.stepId).toBe("s3");
    expect(result.unplaced.filter((u) => u.reason === "outside_horizon")).toHaveLength(2);
  });

  it("keeps follow-ups on the inbox that sent the first email, and matches providers for new leads", () => {
    const mailboxes = [
      { id: "mb_google", kind: "google" as const, dailyCap: 30, minGapSeconds: 60, maxGapSeconds: 120 },
      { id: "mb_ms", kind: "microsoft" as const, dailyCap: 30, minGapSeconds: 60, maxGapSeconds: 120 },
    ];
    const leads = [lead(1, { provider: "microsoft" }), lead(2, { provider: "google" }), lead(3, { stepsSent: 1, mailboxId: "mb_ms", provider: "google" }), lead(4, { stepsSent: 1, mailboxId: "mb_gone" })];
    const result = planSends(base({ leads, mailboxes }));
    const inbox = Object.fromEntries(result.jobs.map((j) => [j.campaignLeadId, j.mailboxId]));
    expect(inbox).toEqual({ cl_1: "mb_ms", cl_2: "mb_google", cl_3: "mb_ms" });
    expect(result.unplaced).toEqual([{ campaignLeadId: "cl_4", reason: "inbox_missing" }]);
  });

  it("waits for the follow-up delay, finishes leads with no steps left, and is repeatable", () => {
    const leads = [lead(1, { stepsSent: 1, mailboxId: "mb_a", nextDueAt: now + 3 * 86_400_000 }), lead(2, { stepsSent: 3, mailboxId: "mb_a" }), lead(3)];
    const a = planSends(base({ leads }));
    expect(a.finished).toEqual(["cl_2"]);
    expect(a.unplaced).toEqual([{ campaignLeadId: "cl_1", reason: "outside_horizon" }]);
    expect(a.jobs.map((j) => j.campaignLeadId)).toEqual(["cl_3"]);
    expect(planSends(base({ leads })).jobs).toEqual(a.jobs);
  });

  it("uses the campaign zone for a lead with no zone, and spreads load across inboxes", () => {
    const mailboxes = ["a", "b", "c"].map((id) => ({ id: `mb_${id}`, kind: "other" as const, dailyCap: 30, minGapSeconds: 60, maxGapSeconds: 120 }));
    const result = planSends(base({ leads: Array.from({ length: 9 }, (_, i) => lead(i, { timezone: null })), mailboxes }));
    const perInbox = result.jobs.reduce<Record<string, number>>((acc, j) => ({ ...acc, [j.mailboxId]: (acc[j.mailboxId] ?? 0) + 1 }), {});
    expect(perInbox).toEqual({ mb_a: 3, mb_b: 3, mb_c: 3 });
    expect(Math.min(...result.jobs.map((j) => j.scheduledAt))).toBeGreaterThanOrEqual(Date.parse("2026-11-24T14:00:00Z")); // 9 am New York
  });

  it("uses free time earlier in the day: later bookings in another zone never starve a lead", () => {
    // The inbox already has New York sends booked for this afternoon (UTC); a London lead is due this morning.
    const nyAfternoon = Array.from({ length: 5 }, (_, i) => Date.parse("2026-11-24T14:10:00Z") + i * 120_000);
    const result = planSends(
      base({
        now: Date.parse("2026-11-24T06:00:00Z"),
        leads: [lead(1, { timezone: "Europe/London" })],
        load: new Map([["mb_a", nyAfternoon]]),
      }),
    );
    expect(result.unplaced).toEqual([]);
    const at = result.jobs[0]!.scheduledAt;
    expect(at).toBeGreaterThanOrEqual(Date.parse("2026-11-24T09:00:00Z"));
    expect(at).toBeLessThan(Date.parse("2026-11-24T11:00:00Z"));
  });

  it("keeps a gap from bookings of overlapping windows, and counts the cap by the day of each send", () => {
    const booked = [Date.parse("2026-11-24T15:05:00Z"), Date.parse("2026-11-24T15:06:00Z")];
    const r1 = planSends(base({ leads: [lead(1)], load: new Map([["mb_a", [...booked]]]) }));
    const at = r1.jobs[0]!.scheduledAt;
    expect(Math.min(...booked.map((t) => Math.abs(t - at)))).toBeGreaterThanOrEqual(60_000);

    // A Sydney window (9–11 am) runs 22:00–00:00 UTC; the cap is the UTC day each send lands on.
    const full = Array.from({ length: 3 }, (_, i) => Date.parse("2026-11-24T20:00:00Z") + i * 120_000);
    const r2 = planSends(
      base({
        leads: [lead(1, { timezone: "Australia/Sydney" })],
        mailboxes: [{ id: "mb_a", kind: "other", dailyCap: 3, minGapSeconds: 60, maxGapSeconds: 90 }],
        load: new Map([["mb_a", full]]),
      }),
    );
    for (const job of r2.jobs) expect(new Date(job.scheduledAt).toISOString().slice(0, 10)).not.toBe("2026-11-24");
  });
});

describe("spintax inside merge tags", () => {
  it("resolves a choice in a fallback and keeps the tag whole", () => {
    const out = spin("Hi {{first_name|{there|friend}}}, {a|b}", "lead_9");
    expect(out).toMatch(/^Hi \{\{first_name\|(there|friend)\}\}, (a|b)$/);
    expect(renderTemplate(out, {}).text).toMatch(/^Hi (there|friend), (a|b)$/);
    expect(renderTemplate(out, { first_name: "Jo" }).text).toMatch(/^Hi Jo, (a|b)$/);
  });

  it("blocks a stray brace", () => {
    expect(codes(checkEmail("Hi", "Hi Jo} " + GOOD_BODY, guardOpts()))).toContain("stray_brace");
  });
});
