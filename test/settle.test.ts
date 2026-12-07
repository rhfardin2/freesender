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

describe("a fresh install without APP_URL (2026-12-07)", () => {
  it("trusts the address it is reached at only when APP_URL is not set", async () => {
    const { trustedOrigins } = await import("../src/worker/auth");
    const fresh = trustedOrigins({} as never, "https://freesender.someone.workers.dev/api/auth/sign-in/email");
    expect(fresh).toContain("https://freesender.someone.workers.dev");
    expect(fresh).not.toContain("https://evil.example");
    const configured = trustedOrigins({ APP_URL: "https://app.example.com" } as never, "https://other.workers.dev/api/x");
    expect(configured).toContain("https://app.example.com");
    expect(configured).not.toContain("https://other.workers.dev");
    expect(trustedOrigins({ APP_URL: "  " } as never, "https://blank.workers.dev/")).toContain("https://blank.workers.dev");
  });

  it("uses the remembered address for unsubscribe links, never a local one", async () => {
    const { publicBase } = await import("../src/worker/outbound");
    expect(publicBase({ APP_URL: "https://app.example.com/" } as never, null, "https://ignored.workers.dev").unsubscribe).toBe("https://app.example.com");
    expect(publicBase({} as never, null, "https://mine.workers.dev").unsubscribe).toBe("https://mine.workers.dev");
    expect(publicBase({} as never, "go.example.com", "https://mine.workers.dev").unsubscribe).toBe("https://go.example.com");
    expect(publicBase({} as never, null, null).unsubscribe).toBeNull();
    expect(publicBase({ APP_URL: "http://localhost:8795" } as never, null, null).unsubscribe).toBeNull();
  });

  it("remembers the owner's address in its own settings row", async () => {
    const { env } = await import("cloudflare:test");
    const { createDb, getAppOrigin, rememberAppOrigin, getSettings } = await import("../src/worker/store");
    const db = createDb(env.DB);
    const before = await getSettings(db);
    await rememberAppOrigin(db, "http://localhost:8795");
    expect(await getAppOrigin(db)).toBeNull();
    await rememberAppOrigin(db, "https://freesender.someone.workers.dev");
    expect(await getAppOrigin(db)).toBe("https://freesender.someone.workers.dev");
    expect(await getSettings(db)).toEqual(before);
  });
});
