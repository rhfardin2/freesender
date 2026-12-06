import { describe, expect, it } from "vitest";
import { firstSpin, scoreSequence, type ScoreStep } from "../src/core/content/score";

const v = (subject: string, body: string) => ({ subject, body, active: true });
const step = (body: string, opts: Partial<ScoreStep> = {}, subject = "quick q"): ScoreStep => ({ delayDays: 0, threadMode: "reply", noLink: false, variants: [v(subject, body)], ...opts });
const filler = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

describe("sequence score (2026-12-04)", () => {
  it("first spin picks the first option, innermost first, and keeps merge tags as one word", () => {
    expect(firstSpin("{hi|hey} {{first_name|there}}, {a {big|small}|tiny} site")).toBe("hi TAG, a big site");
  });

  it("a well-shaped sequence scores Great", () => {
    const body = `{hi|hey} {{first_name|there}}, ${filler(60)} can i send it?`;
    const s = scoreSequence([step(body, { noLink: true }), step(`following up ${filler(20)}`, { delayDays: 2 }), step(`last one ${filler(10)}`, { delayDays: 3 })]);
    expect(s.checks.filter((c) => c.tip).map((c) => c.id)).toEqual([]);
    expect(s.score).toBe(100);
    expect(s.grade).toBe("Great");
  });

  it("a single long email with a link and spam words scores low, with a tip for each", () => {
    const body = `Hello, ${filler(220)} click here for a free trial https://example.com/offer`;
    const s = scoreSequence([step(body, {}, "AMAZING OFFER FOR YOUR BUSINESS TODAY ONLY NOW")]);
    const failed = s.checks.filter((c) => c.tip).map((c) => c.id);
    expect(failed).toEqual(expect.arrayContaining(["length", "waits", "nolink", "short", "subject", "personal", "spam", "variety", "ask"]));
    expect(s.score).toBeLessThan(30);
    expect(s.grade).toBe("Weak");
  });

  it("a merge-tag subject counts as plain, and a B version counts as variety", () => {
    const s = scoreSequence([{ delayDays: 0, threadMode: "reply", noLink: true, variants: [v("{{subject}}", `${filler(50)} {{company}}?`), v("{{subject}}", `${filler(45)} {{company}}?`)] }]);
    expect(s.checks.find((c) => c.id === "subject")!.tip).toBeNull();
    expect(s.checks.find((c) => c.id === "variety")!.tip).toBeNull();
  });

  it("inactive or empty versions are ignored", () => {
    const s = scoreSequence([{ delayDays: 0, threadMode: "reply", noLink: false, variants: [v("", ""), { subject: "x", body: "https://a.com/x", active: false }] }]);
    expect(s.checks.find((c) => c.id === "nolink")!.points).toBe(0);
  });
});
