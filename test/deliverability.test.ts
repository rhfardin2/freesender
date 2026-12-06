import { describe, expect, it } from "vitest";
import { checkBlacklists } from "../src/core/deliverability/blacklist";
import { bouncePause, complaintPause, complaintWarning, healthScore, parseAuthResults, placementRate } from "../src/core/deliverability/health";
import { isWarmupHour, warmupOpener, warmupReply, warmupTargetToday } from "../src/core/deliverability/warmup";

const clean = { sent: 400, bounced: 2, complained: 0, replied: 12, dns: "pass" as const, inboxPlacement: 1, hasError: false };

describe("health score", () => {
  it("is 100 for a clean inbox and explains every point it takes away", () => {
    expect(healthScore(clean)).toEqual({ score: 100, grade: "good", reasons: [] });
    const bad = healthScore({ ...clean, bounced: 30, complained: 2, dns: "fail", inboxPlacement: 0.25, hasError: true });
    expect(bad.score).toBe(0);
    expect(bad.grade).toBe("poor");
    expect(bad.reasons).toHaveLength(5);
  });

  it("grades in between and ignores rates on a tiny sample", () => {
    expect(healthScore({ ...clean, bounced: 10 }).grade).toBe("good"); // 2.5% → -15
    expect(healthScore({ ...clean, bounced: 10, inboxPlacement: 0.7, dns: "warn" }).grade).toBe("watch");
    expect(healthScore({ ...clean, sent: 5, bounced: 3 }).score).toBe(100);
    expect(healthScore({ ...clean, inboxPlacement: null, dns: "unknown" }).score).toBe(90);
  });
});

describe("pause rules", () => {
  it("pauses on bounce rate only past a minimum sample", () => {
    expect(bouncePause(40, 10, 3, 50).pause).toBe(false);
    expect(bouncePause(60, 1, 3, 50).pause).toBe(false);
    const hit = bouncePause(60, 3, 3, 50);
    expect(hit.pause).toBe(true);
    expect(hit.reason).toContain("5.0%");
  });

  it("pauses a domain at Gmail's 0.3% complaint line", () => {
    expect(complaintPause(1000, 2).pause).toBe(false);
    expect(complaintPause(1000, 3).pause).toBe(true);
    expect(complaintPause(30, 2).pause).toBe(false);
    expect(complaintPause(200, 1).pause).toBe(false);
  });

  it("warns between Google's 0.1% guideline and the 0.3% pause", () => {
    expect(complaintWarning(1000, 1)).toMatch(/0\.10%/);
    expect(complaintWarning(2000, 1)).toBeNull();
    expect(complaintWarning(1000, 3)).toBeNull(); // the pause handles it
    expect(complaintWarning(30, 1)).toBeNull();
  });
});

describe("placement results", () => {
  it("reads the receiving server's verdicts", () => {
    expect(parseAuthResults("mx.google.com; dkim=pass header.i=@example.com; spf=pass smtp.mailfrom=em1.example.com; dmarc=pass (p=NONE)")).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass" });
    expect(parseAuthResults("mx; spf=softfail; dkim=fail")).toEqual({ spf: "softfail", dkim: "fail", dmarc: null });
    expect(parseAuthResults(undefined)).toEqual({ spf: null, dkim: null, dmarc: null });
  });

  it("scores inbox as full, promotions as half and spam as nothing", () => {
    expect(placementRate(["inbox", "inbox"])).toBe(1);
    expect(placementRate(["inbox", "promotions", "spam", null])).toBe(0.5);
    expect(placementRate([null, null])).toBeNull();
  });
});

describe("blocklists", () => {
  it("reports a listing, a clean result, and a refused lookup honestly", async () => {
    const resolver = (answers: Record<string, string[]>) => async (name: string) => answers[name] ?? [];
    expect((await checkBlacklists("bad.test", resolver({ "bad.test.dbl.spamhaus.org": ["127.0.1.2"] }))).status).toBe("fail");
    const cleanResult = await checkBlacklists("good.test", resolver({}));
    expect(cleanResult.status).toBe("pass");
    expect(cleanResult.detail).toContain("3 blocklists");
    const refused = await checkBlacklists("x.test", resolver({ "x.test.dbl.spamhaus.org": ["127.255.255.254"], "x.test.multi.surbl.org": ["127.0.0.1"], "x.test.multi.uribl.com": ["127.0.0.1"] }));
    expect(refused.status).toBe("pass");
    expect(refused.detail).toContain("not confirmed");
  });
});

describe("warm-up", () => {
  it("writes ordinary short emails, the same for the same seed", () => {
    const a = warmupOpener("<m1@example.com>", "Jo", "Fardin");
    expect(a).toEqual(warmupOpener("<m1@example.com>", "Jo", "Fardin"));
    expect(a.text).toContain("Jo");
    expect(a.text).not.toMatch(/\{name\}|\{me\}|https?:/);
    expect(warmupReply("r1", "", "Sam")).toContain("there");
  });

  it("ramps the daily target and keeps to weekday working hours", () => {
    expect(warmupTargetToday(10, null, 0)).toBe(2);
    expect(warmupTargetToday(10, 0, 3 * 86_400_000)).toBe(5);
    expect(warmupTargetToday(10, 0, 60 * 86_400_000)).toBe(10);
    expect(isWarmupHour(2, 10 * 60)).toBe(true);
    expect(isWarmupHour(6, 10 * 60)).toBe(false);
    expect(isWarmupHour(2, 22 * 60)).toBe(false);
  });
});
