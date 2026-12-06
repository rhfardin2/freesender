import { describe, expect, it } from "vitest";
import { contactLink, extractEmails, siteFactsFrom, siteVerdict, type SiteFacts } from "../src/core/leads/site";
import type { VerifyResult } from "../src/core/leads/verify";
import { checkAddresses, siteHostFor } from "../src/worker/address-check";

/** Cloudflare's email protection: the first byte is the key, every other byte is XOR'd with it. */
function cfProtect(email: string, key = 0x42): string {
  return [key, ...[...email].map((c) => c.charCodeAt(0) ^ key)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const VALID: VerifyResult = { status: "valid", provider: "other", detail: "Mail server found." };
const up = (emails: string[]): SiteFacts => ({ state: "up", host: "farm.test", emails });

describe("website check: reading addresses off a page", () => {
  it("finds mailto links, plain text, entities, [at]/[dot] and Cloudflare-protected addresses", () => {
    const html = `
      <a href="mailto:Events@Farm.test?subject=Hi">Email us</a>
      <p>Write to hello@farm.test.</p>
      <p>bookings&#64;farm&#46;test</p>
      <p>owner [at] farm [dot] test</p>
      <a href="/cdn-cgi/l/email-protection#${cfProtect("dawn@farm.test")}">[email protected]</a>
      <span class="__cf_email__" data-cfemail="${cfProtect("info@farm.test", 0x13)}">[email protected]</span>`;
    expect(extractEmails(html)).toEqual(["bookings@farm.test", "dawn@farm.test", "events@farm.test", "hello@farm.test", "info@farm.test", "owner@farm.test"]);
  });

  it("skips page furniture: images, error trackers, placeholders", () => {
    const html = `<img src="logo@2x.png"> 9f3a1b2c4d5e6f708192a3b4c5d6e7f8@sentry.wixpress.com you@example.com name@domain.com john@doe.test`;
    expect(extractEmails(html)).toEqual([]);
  });

  it("finds the contact page on the same site only", () => {
    expect(contactLink(`<a href="https://facebook.com/contact">Contact</a><a href="/contact-us/">Get in touch</a>`, "https://farm.test/")).toBe("https://farm.test/contact-us/");
    expect(contactLink(`<a href="mailto:a@farm.test">Contact</a>`, "https://farm.test/")).toBeNull();
  });

  it("tells a live site from a gone, parked or unreachable one", () => {
    const home = { status: 200, url: "https://farm.test/", html: `<a href="mailto:hi@farm.test">hi</a>` };
    expect(siteFactsFrom([home], [home])).toEqual({ state: "up", host: "farm.test", emails: ["hi@farm.test"] });
    const parked = { status: 200, url: "https://farm.test/", html: "<h1>This domain is for sale!</h1>" };
    expect(siteFactsFrom([parked], [parked])).toEqual({ state: "parked", host: "farm.test" });
    const missing = { status: 404, url: "https://farm.test/", html: "" };
    expect(siteFactsFrom([missing, missing], [])).toEqual({ state: "gone", detail: "error 404" });
    // One attempt timed out: that says nothing.
    expect(siteFactsFrom([missing, null], [])).toEqual({ state: "unreachable" });
    expect(siteFactsFrom([{ ...missing, status: 503 }, missing], [])).toEqual({ state: "unreachable" });
  });
});

describe("website check: what it means for the address", () => {
  it("only ever adjusts an address that passed, and says nothing when the site could not be read", () => {
    const invalid: VerifyResult = { status: "invalid", provider: "other", detail: "This domain does not exist." };
    expect(siteVerdict("a@farm.test", invalid, up(["a@farm.test"]), false)).toBe(invalid);
    expect(siteVerdict("a@farm.test", VALID, { state: "unreachable" }, false)).toBe(VALID);
    expect(siteVerdict("a@farm.test", VALID, undefined, false)).toBe(VALID);
    expect(siteVerdict("a@farm.test", VALID, up([]), false)).toBe(VALID);
  });

  it("a gone or parked site makes the address risky", () => {
    expect(siteVerdict("a@farm.test", VALID, { state: "gone", detail: "error 404" }, false)).toMatchObject({ status: "risky", detail: expect.stringMatching(/website is gone \(error 404\)/) });
    expect(siteVerdict("a@farm.test", VALID, { state: "parked", host: "farm.test" }, false)).toMatchObject({ status: "risky" });
  });

  it("an address the site lists is good", () => {
    expect(siteVerdict("Events@Farm.test", VALID, up(["events@farm.test"]), false)).toMatchObject({ status: "valid", detail: "Listed on their own website." });
  });

  it("a site that lists only a Gmail makes the domain address risky", () => {
    expect(siteVerdict("farmermike@farm.test", VALID, up(["farmvt@gmail.com"]), false)).toMatchObject({ status: "risky", detail: "Their website lists farmvt@gmail.com, not an address at farm.test." });
  });

  it("another address at the same domain keeps it valid, with a note", () => {
    expect(siteVerdict("mike@farm.test", VALID, up(["info@farm.test", "x@other.test"]), false)).toMatchObject({ status: "valid", detail: "Mail server found. Their website lists info@farm.test rather than this address." });
  });

  it("a Gmail lead whose own website lists other addresses is risky", () => {
    expect(siteVerdict("oldfarm@gmail.com", VALID, up(["hello@farm.test"]), true)).toMatchObject({ status: "risky", detail: "Their website lists hello@farm.test, not this address." });
    expect(siteVerdict("oldfarm@gmail.com", VALID, up(["oldfarm@gmail.com"]), true)).toMatchObject({ status: "valid" });
  });

  it("reads the address's own domain, or a Gmail lead's website", () => {
    expect(siteHostFor({ email: "a@farm.test" })).toBe("farm.test");
    expect(siteHostFor({ email: "a@gmail.com", website: "https://www.Farm.test/about" })).toBe("farm.test");
    expect(siteHostFor({ email: "a@gmail.com", website: "" })).toBeNull();
    expect(siteHostFor({ email: "a@gmail.com", website: "facebook.com/farm" })).toBe("facebook.com");
  });
});

describe("website check: end to end with fake DNS and pages", () => {
  const dns = (domain: string) => ({ Status: 0, Answer: [{ type: 15, data: `10 mx.${domain}.` }] });
  const pages: Record<string, { status: number; html: string }> = {
    "https://listed.test/": { status: 200, html: `<a href="mailto:events@listed.test">email</a>` },
    "https://gmailsite.test/": { status: 200, html: `<a href="/contact">Contact</a>` },
    "https://gmailsite.test/contact": { status: 200, html: `Reach us at gmailsite@gmail.com` },
    "https://gone.test/": { status: 404, html: "" },
    "https://www.gone.test/": { status: 404, html: "" },
  };
  const fakeFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") {
      const name = url.searchParams.get("name")!;
      const type = url.searchParams.get("type");
      if (type === "MX") return Response.json(dns(name));
      return Response.json({ Status: 0, Answer: [{ type: 1, data: "192.0.2.1" }] });
    }
    const page = pages[url.toString()];
    if (!page) throw new TypeError("unreachable");
    return new Response(page.html, { status: page.status, headers: { "content-type": "text/html" } });
  }) as typeof fetch;

  it("adjusts each passing address by its website, and leaves unreadable sites alone", async () => {
    const results = await checkAddresses(
      fakeFetch,
      [
        { id: "1", email: "events@listed.test" },
        { id: "2", email: "mike@gmailsite.test" },
        { id: "3", email: "owner@gone.test" },
        { id: "4", email: "owner@offline.test" },
      ],
      { site: true },
    );
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));
    expect(byId["1"]).toMatchObject({ status: "valid", detail: "Listed on their own website." });
    expect(byId["2"]).toMatchObject({ status: "risky", detail: expect.stringMatching(/gmailsite@gmail\.com/) });
    expect(byId["3"]).toMatchObject({ status: "risky", detail: expect.stringMatching(/website is gone/) });
    expect(byId["4"]).toMatchObject({ status: "valid" });
  });

  it("does not read websites unless asked", async () => {
    const [r] = await checkAddresses(fakeFetch, [{ id: "3", email: "owner@gone.test" }]);
    expect(r).toMatchObject({ status: "valid" });
  });
});

describe("address check rule (2026-12-02)", () => {
  it("holds every first email until the hello is old enough, unless the check is off", async () => {
    const { probeCleared, inProbeWindow, LISTED_ON_SITE } = await import("../src/core/leads/probe");
    const on = { probeEnabled: true, probeWaitHours: 12 };
    const now = Date.UTC(2026, 11, 2, 16);
    expect(probeCleared({ verificationDetail: "Mail server found.", probedAt: null }, on, now)).toBe(false);
    expect(probeCleared({ verificationDetail: "Mail server found.", probedAt: now - 11 * 3_600_000 }, on, now)).toBe(false);
    expect(probeCleared({ verificationDetail: "Mail server found.", probedAt: new Date(now - 12 * 3_600_000) }, on, now)).toBe(true);
    // Even an address listed on its own website waits for its hello (2026-12-03).
    expect(probeCleared({ verificationDetail: LISTED_ON_SITE, probedAt: null }, on, now)).toBe(false);
    expect(probeCleared({ verificationDetail: null, probedAt: null }, { ...on, probeEnabled: false }, now)).toBe(true);
    // Half hours: 1.5 hours after the hello, not before.
    const soon = { probeEnabled: true, probeWaitHours: 1.5 };
    expect(probeCleared({ verificationDetail: "Mail server found.", probedAt: now - 80 * 60_000 }, soon, now)).toBe(false);
    expect(probeCleared({ verificationDetail: "Mail server found.", probedAt: now - 90 * 60_000 }, soon, now)).toBe(true);
    const { settingsSchema } = await import("../src/core/settings");
    expect(settingsSchema.safeParse({ probeWaitHours: 1.5 }).success).toBe(true);
    expect(settingsSchema.safeParse({ probeWaitHours: 1.2 }).success).toBe(false);
    // Wednesday 10:00 in Chicago, 21:00 in Dhaka, and a Saturday.
    expect(inProbeWindow(now, null)).toBe(true);
    expect(inProbeWindow(now, "Asia/Dhaka")).toBe(false);
    // Saturday 10:00 in Chicago: hellos go out at weekends too.
    expect(inProbeWindow(Date.UTC(2026, 11, 5, 16), "America/Chicago")).toBe(true);
    expect(inProbeWindow(Date.UTC(2026, 11, 6, 2), "America/Chicago")).toBe(false);
    expect(inProbeWindow(now, "Not/AZone")).toBe(true);
  });
});
