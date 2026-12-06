import { describe, expect, it } from "vitest";
import { settle, UNREACHABLE } from "../src/web/lib/settle";

describe("sign-in never spins forever (2026-12-02)", () => {
  it("passes an answer through", async () => {
    expect(await settle(Promise.resolve({ data: { ok: true }, error: null }))).toEqual({ data: { ok: true }, error: null });
  });

  it("turns a failed request into an error the page shows", async () => {
    expect(await settle(Promise.reject(new TypeError("Failed to fetch")))).toEqual({ data: null, error: { message: UNREACHABLE } });
  });

  it("gives up when nothing answers", async () => {
    expect(await settle(new Promise(() => {}), 20)).toEqual({ data: null, error: { message: UNREACHABLE } });
  });
});

describe("the database's free daily limit (2026-12-02)", () => {
  it("is recognised through drizzle's wrapper, so the page can say what happened", async () => {
    const { isDatabaseLimit } = await import("../src/worker/db-limit");
    const d1 = new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit. [code: 7500]");
    const wrapped = Object.assign(new Error('Failed query: select count(*) from "user"'), { cause: d1 });
    expect(isDatabaseLimit(wrapped)).toBe(true);
    expect(isDatabaseLimit(new Error("Failed query: no such table"))).toBe(false);
  });

  it("plans every 15 minutes, not every minute", async () => {
    const { PLAN_EVERY_MINUTES } = await import("../src/worker/cron");
    expect(PLAN_EVERY_MINUTES).toBe(15);
  });
});

describe("the app on its own address (2026-12-02)", () => {
  it("trusts sign-ins from the custom domain and the old workers.dev link", async () => {
    const { trustedOrigins } = await import("../src/worker/auth");
    const origins = trustedOrigins({ APP_URL: "https://app.example.com", ALSO_ORIGINS: " https://old.workers.dev/ ,," } as never);
    expect(origins).toContain("https://app.example.com");
    expect(origins).toContain("https://old.workers.dev");
    expect(origins).toHaveLength(4);
  });
});

describe("address check needs bounce reports (2026-12-02)", () => {
  it("never sends hellos through SMTP2GO without its webhook secret", async () => {
    const { bounceReportsReady } = await import("../src/worker/probe");
    expect(bounceReportsReady({ SMTP2GO_WEBHOOK_SECRET: undefined }, "smtp2go")).toBe(false);
    expect(bounceReportsReady({ SMTP2GO_WEBHOOK_SECRET: "x" }, "smtp2go")).toBe(true);
    expect(bounceReportsReady({ SMTP2GO_WEBHOOK_SECRET: undefined }, "smtp_imap")).toBe(true);
  });
});
