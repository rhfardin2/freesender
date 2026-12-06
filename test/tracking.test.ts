import { describe, expect, it } from "vitest";
import { textToHtml } from "../src/core/content/html";
import { checkDomain } from "../src/core/deliverability/dns";
import { buildBodies, isOwnSite, looksAutomated, tagUrl, unsubscribeHeaders } from "../src/core/tracking/links";
import { newTrackCode, readToken, signToken } from "../src/core/tracking/tokens";

describe("tracking tokens", () => {
  it("round-trips and rejects anything altered or signed with another secret", async () => {
    const token = await signToken("s1", { t: "c", j: "job_1", u: "https://demo.example.com/x/?a=1&b=2" });
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/);
    expect(await readToken("s1", token)).toEqual({ t: "c", j: "job_1", u: "https://demo.example.com/x/?a=1&b=2" });
    expect(await readToken("s1", `${token}.gif`)).not.toBeNull();
    expect(await readToken("s2", token)).toBeNull();
    const [payload, sig] = token.split(".");
    expect(await readToken("s1", `${payload}x.${sig}`)).toBeNull();
    expect(await readToken("s1", `${payload}.${sig!.slice(0, -1)}A`)).toBeNull();
    expect(await readToken("s1", "garbage")).toBeNull();
    expect(newTrackCode()).toMatch(/^[a-z2-9]{8}$/);
  });
});

describe("links in outgoing email", () => {
  const text = "Hey Jo,\n\nYour site: https://demo.example.org/mousa/.\nMore: https://other.test/page?a=1&b=2\n\nFardin";

  it("tags own-site links with a short code and keeps them direct", () => {
    const out = buildBodies(text, { ownDomains: ["example.org"], trackCode: "k3j9x2ma", redirect: null, pixelUrl: null });
    expect(out.text).toContain("https://demo.example.org/mousa/?r=k3j9x2ma.");
    expect(out.html).toContain('<a href="https://demo.example.org/mousa/?r=k3j9x2ma">https://demo.example.org/mousa/?r=k3j9x2ma</a>.');
    expect(out.html).toContain('<a href="https://other.test/page?a=1&amp;b=2">https://other.test/page?a=1&amp;b=2</a>');
    expect(out.html).not.toContain("<img");
    expect(out.links).toEqual(["https://demo.example.org/mousa/", "https://other.test/page?a=1&b=2"]);
  });

  it("redirects other links in the HTML only, and adds the pixel when asked", () => {
    const out = buildBodies(text, { ownDomains: ["example.org"], trackCode: "code1234", redirect: (u) => `https://go.example.com/t/c/${encodeURIComponent(u).length}`, pixelUrl: "https://go.example.com/t/o/tok.gif" });
    expect(out.text).toContain("https://other.test/page?a=1&b=2");
    expect(out.html).toMatch(/<a href="https:\/\/go\.example\.com\/t\/c\/\d+">https:\/\/other\.test\/page\?a=1&amp;b=2<\/a>/);
    expect(out.html).toContain('<img src="https://go.example.com/t/o/tok.gif" width="1" height="1"');
  });

  it("ends a link at a closing bracket or quote in both parts", () => {
    const out = buildBodies("Have a look (https://demo.example.org/a) or 'https://other.test/b'.", {
      ownDomains: ["example.org"],
      trackCode: "k3j9x2ma",
      redirect: (u) => `https://go.example.com/t/c/${u === "https://other.test/b" ? "ok" : "wrong"}`,
      pixelUrl: null,
    });
    expect(out.text).toContain("(https://demo.example.org/a?r=k3j9x2ma)");
    expect(out.html).toContain('(<a href="https://demo.example.org/a?r=k3j9x2ma">https://demo.example.org/a?r=k3j9x2ma</a>)');
    expect(out.html).toContain('<a href="https://go.example.com/t/c/ok">https://other.test/b</a>&#x27;.');
    expect(out.links).toEqual(["https://demo.example.org/a", "https://other.test/b"]);
  });

  it("ends a link written in angle brackets at the bracket", () => {
    const out = buildBodies("See <https://acme.example/demo> and <https://demo.example.org/x>.", {
      ownDomains: ["example.org"],
      trackCode: "k3j9x2ma",
      redirect: (u) => `https://go.example.com/t/c/${u === "https://acme.example/demo" ? "ok" : "wrong"}`,
      pixelUrl: null,
    });
    expect(out.html).toContain('&lt;<a href="https://go.example.com/t/c/ok">https://acme.example/demo</a>&gt;');
    expect(out.html).toContain('&lt;<a href="https://demo.example.org/x?r=k3j9x2ma">https://demo.example.org/x?r=k3j9x2ma</a>&gt;.');
    expect(out.links).toEqual(["https://acme.example/demo", "https://demo.example.org/x"]);
    expect(textToHtml("See <https://acme.example/demo>.")).toContain('&lt;<a href="https://acme.example/demo">https://acme.example/demo</a>&gt;.');
  });

  it("leaves everything alone with tracking off", () => {
    const out = buildBodies(text, { ownDomains: ["example.org"], trackCode: null, redirect: null, pixelUrl: null });
    expect(out.text).toBe(text);
  });

  it("knows own sites and tags URLs correctly", () => {
    expect(isOwnSite("https://sites8.riserit.com/x/", ["rhfardin.com", "riserit.com"])).toBe(true);
    expect(isOwnSite("https://notriserit.com/x/", ["riserit.com"])).toBe(false);
    expect(tagUrl("https://a.test/x?y=1#top", "c0de")).toBe("https://a.test/x?y=1&r=c0de#top");
    expect(tagUrl("https://a.test/x?r=old", "c0de")).toBe("https://a.test/x?r=old");
  });

  it("builds one-click unsubscribe headers", () => {
    expect(unsubscribeHeaders({ httpsUrl: "https://go.example.com/t/u/tok", mailto: "hello@example.com" })).toEqual({
      "List-Unsubscribe": "<https://go.example.com/t/u/tok>, <mailto:hello@example.com?subject=unsubscribe>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(unsubscribeHeaders({ httpsUrl: null, mailto: "hello@example.com" })).toEqual({ "List-Unsubscribe": "<mailto:hello@example.com?subject=unsubscribe>" });
  });

  it("tells scanners from people", () => {
    expect(looksAutomated("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15", "GET")).toBe(false);
    expect(looksAutomated("Mozilla/5.0 (compatible; Proofpoint URL Defense)", "GET")).toBe(true);
    expect(looksAutomated("Mozilla/5.0 (Macintosh) Safari/605.1.15 long enough agent", "HEAD")).toBe(true);
    expect(looksAutomated(null, "GET")).toBe(true);
  });
});

describe("tracking address DNS check", () => {
  const zone: Record<string, string[]> = { "MX example.com": ["10 mx.test"], "CNAME go.example.com": ["app.example.workers.dev"] };
  const resolve = async (name: string, type: string) => zone[`${type} ${name}`] ?? [];

  it("passes when it resolves, warns when missing or on another domain, and never blocks", async () => {
    const ok = await checkDomain("example.com", { resolve, connector: "dryrun", trackingHost: "go.example.com" });
    expect(ok.checks.tracking!.status).toBe("pass");
    const missing = await checkDomain("example.com", { resolve, connector: "dryrun", trackingHost: "t.example.com" });
    expect(missing.checks.tracking!.status).toBe("warn");
    const foreign = await checkDomain("example.com", { resolve, connector: "dryrun", trackingHost: "go.other.test" });
    expect(foreign.checks.tracking!.status).toBe("warn");
    expect((await checkDomain("example.com", { resolve, connector: "dryrun" })).checks.tracking).toBeUndefined();
  });
});

describe("display names", () => {
  it("turns line breaks and control characters into spaces instead of failing", async () => {
    const { cleanDisplayName, formatAddress } = await import("../src/core/content/html");
    expect(cleanDisplayName("Jo\r\nBcc: x@y.test\tSmith")).toBe("Jo Bcc: x@y.test Smith");
    expect(cleanDisplayName(null)).toBe("");
    expect(formatAddress("jo@a.test", "Jo\nSmith")).toBe("Jo Smith <jo@a.test>");
  });
});
