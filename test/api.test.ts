import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { registerPhase2 } from "./phase2.api";
import { registerPhase3 } from "./phase3.api";
import { registerPhase4 } from "./phase4.api";
import { registerPhase5 } from "./phase5.api";
import { registerPhase6 } from "./phase6.api";
import { registerPhase8 } from "./phase8.api";
import { registerPhase9 } from "./phase9.api";
import { registerFixes } from "./fixes.api";
import { registerRound3 } from "./round3.api";
import { registerRound4 } from "./round4.api";
import { registerRound5 } from "./round5.api";
import { registerRound6 } from "./round6.api";

/**
 * The real Worker in workerd against a migrated D1. Tests run in order in one
 * worker with shared storage, so later tests build on earlier state.
 */

const BASE = "http://localhost:8795";
// Throwaway values that exist only inside this test database.
const OWNER = { name: "Owner", email: "owner@example.test", password: "test-only-passphrase-1" };
let cookie = "";

function extractCookies(res: Response): string {
  const cookies: string[] = [];
  res.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") cookies.push(value.split(";")[0]!);
  });
  return cookies.join("; ");
}

function json(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE, ...headers },
    body: JSON.stringify(body),
  };
}

describe("first run", () => {
  it("is healthy and needs setup", async () => {
    expect((await SELF.fetch(`${BASE}/api/health`)).status).toBe(200);
    const status = await SELF.fetch(`${BASE}/api/setup/status`).then((r) => r.json<{ needsSetup: boolean; codeRequired: boolean }>());
    expect(status.needsSetup).toBe(true);
    expect(status.codeRequired).toBe(true);
  });

  it("refuses the owner sign-up without the right setup code", async () => {
    expect((await SELF.fetch(`${BASE}/api/auth/sign-up/email`, json(OWNER))).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/api/auth/sign-up/email`, json(OWNER, { "x-setup-code": "wrong-code" }))).status).toBe(403);
    const status = await SELF.fetch(`${BASE}/api/setup/status`).then((r) => r.json<{ needsSetup: boolean }>());
    expect(status.needsSetup).toBe(true);
  });

  it("keeps everything else behind the login", async () => {
    expect((await SELF.fetch(`${BASE}/api/me`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/api/settings`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/api/audit`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/api/settings`, { ...json({}), method: "PUT" })).status).toBe(401);
  });

  it("refuses a short password", async () => {
    const res = await SELF.fetch(`${BASE}/api/auth/sign-up/email`, json({ ...OWNER, password: "short" }));
    expect(res.ok).toBe(false);
  });

  it("creates the owner once", async () => {
    const res = await SELF.fetch(`${BASE}/api/auth/sign-up/email`, json(OWNER, { "x-setup-code": "test-setup-code" }));
    expect(res.status).toBe(200);
    cookie = extractCookies(res);
    expect(cookie).toContain("session_token");
    const status = await SELF.fetch(`${BASE}/api/setup/status`).then((r) => r.json<{ needsSetup: boolean; codeRequired: boolean }>());
    expect(status.needsSetup).toBe(false);
    expect(status.codeRequired).toBe(false);
  });

  it("closes sign-up after the owner exists, even for the owner", async () => {
    const second = { name: "Intruder", email: "second@example.test", password: "test-only-passphrase-2" };
    expect((await SELF.fetch(`${BASE}/api/auth/sign-up/email`, json(second))).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/api/auth/sign-up/email`, json(second, { "x-setup-code": "test-setup-code" }))).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/api/auth/sign-up/email`, json(second, { Cookie: cookie }))).status).toBe(403);
  });
});

describe("signed in", () => {
  it("signs in with the password and rejects a wrong one", async () => {
    const bad = await SELF.fetch(
      `${BASE}/api/auth/sign-in/email`,
      json({ email: OWNER.email, password: "wrong-passphrase-000" }),
    );
    expect(bad.ok).toBe(false);
    const good = await SELF.fetch(
      `${BASE}/api/auth/sign-in/email`,
      json({ email: OWNER.email, password: OWNER.password }),
    );
    expect(good.status).toBe(200);
    cookie = extractCookies(good);
  });

  it("returns the owner", async () => {
    const me = await SELF.fetch(`${BASE}/api/me`, { headers: { Cookie: cookie } }).then((r) =>
      r.json<{ email: string }>(),
    );
    expect(me.email).toBe(OWNER.email);
  });

  it("serves default settings, then saves and reloads changes", async () => {
    const before = await SELF.fetch(`${BASE}/api/settings`, { headers: { Cookie: cookie } }).then((r) =>
      r.json<Record<string, unknown>>(),
    );
    expect(before.defaultDailyCap).toBe(30);
    expect(before.postalAddress).toBe("");

    // The story sends many emails to one test domain, so the per-company cap is off here (tested on its own later).
    const next = { ...before, postalAddress: "1 Test Street, Testville", defaultDailyCap: 25, companyDailyCap: 0 };
    const put = await SELF.fetch(`${BASE}/api/settings`, { ...json(next, { Cookie: cookie }), method: "PUT" });
    expect(put.status).toBe(200);

    const after = await SELF.fetch(`${BASE}/api/settings`, { headers: { Cookie: cookie } }).then((r) =>
      r.json<Record<string, unknown>>(),
    );
    expect(after.postalAddress).toBe("1 Test Street, Testville");
    expect(after.defaultDailyCap).toBe(25);
  });

  it("rejects settings that are out of range and names the field", async () => {
    const res = await SELF.fetch(`${BASE}/api/settings`, {
      ...json({ defaultDailyCap: 99999 }, { Cookie: cookie }),
      method: "PUT",
    });
    expect(res.status).toBe(400);
    const body = await res.json<{ fields: { path: string }[] }>();
    expect(body.fields.some((f) => f.path === "defaultDailyCap")).toBe(true);
  });

  it("blocks a write from another site even with a valid cookie", async () => {
    const res = await SELF.fetch(`${BASE}/api/settings`, {
      ...json({}, { Cookie: cookie, Origin: "https://evil.example" }),
      method: "PUT",
    });
    expect(res.status).toBe(403);
  });

  it("records the settings change in the audit log", async () => {
    const rows = await SELF.fetch(`${BASE}/api/audit`, { headers: { Cookie: cookie } }).then((r) =>
      r.json<{ action: string; actor: string }[]>(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action).toBe("settings.update");
    expect(rows[0]!.actor.startsWith("user:")).toBe(true);
  });

  it("answers unknown API paths with JSON 404, not the dashboard page", async () => {
    const res = await SELF.fetch(`${BASE}/api/nope`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("signs out", async () => {
    const out = await SELF.fetch(`${BASE}/api/auth/sign-out`, json({}, { Cookie: cookie }));
    expect(out.status).toBe(200);
    expect((await SELF.fetch(`${BASE}/api/me`, { headers: { Cookie: cookie } })).status).toBe(401);
  });
});

/** RFC 6238 code (SHA-1, 6 digits, 30 s), the same thing an authenticator app shows. */
async function totp(base32Secret: string, at = Date.now()): Promise<string> {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of base32Secret.replace(/=+$/, "").toUpperCase()) {
    bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  }
  const keyBytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < keyBytes.length; i++) keyBytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = new DataView(new ArrayBuffer(8));
  counter.setUint32(4, Math.floor(at / 30_000));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, counter.buffer));
  const offset = mac[19]! & 15;
  const value =
    ((mac[offset]! & 127) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(value % 1_000_000).padStart(6, "0");
}

describe("two-step sign-in", () => {
  let secret = "";

  it("turns on after the password and one valid code", async () => {
    const signIn = await SELF.fetch(
      `${BASE}/api/auth/sign-in/email`,
      json({ email: OWNER.email, password: OWNER.password }),
    );
    cookie = extractCookies(signIn);

    const wrong = await SELF.fetch(
      `${BASE}/api/auth/two-factor/enable`,
      json({ password: "wrong-passphrase-000" }, { Cookie: cookie }),
    );
    expect(wrong.ok).toBe(false);

    const enable = await SELF.fetch(
      `${BASE}/api/auth/two-factor/enable`,
      json({ password: OWNER.password }, { Cookie: cookie }),
    );
    expect(enable.status).toBe(200);
    const body = await enable.json<{ totpURI: string; backupCodes: string[] }>();
    secret = new URL(body.totpURI).searchParams.get("secret") ?? "";
    expect(secret.length).toBeGreaterThan(10);
    expect(body.backupCodes.length).toBeGreaterThan(0);

    const verify = await SELF.fetch(
      `${BASE}/api/auth/two-factor/verify-totp`,
      json({ code: await totp(secret) }, { Cookie: cookie }),
    );
    expect(verify.status).toBe(200);
    const fresh = extractCookies(verify);
    if (fresh) cookie = fresh;

    const me = await SELF.fetch(`${BASE}/api/me`, { headers: { Cookie: cookie } }).then((r) =>
      r.json<{ twoFactorEnabled: boolean }>(),
    );
    expect(me.twoFactorEnabled).toBe(true);
  });

  it("then needs the code as well as the password", async () => {
    await SELF.fetch(`${BASE}/api/auth/sign-out`, json({}, { Cookie: cookie }));

    const signIn = await SELF.fetch(
      `${BASE}/api/auth/sign-in/email`,
      json({ email: OWNER.email, password: OWNER.password }),
    );
    expect(signIn.status).toBe(200);
    expect((await signIn.json<{ twoFactorRedirect?: boolean }>()).twoFactorRedirect).toBe(true);
    const pending = extractCookies(signIn);
    // The password alone does not open the app.
    expect((await SELF.fetch(`${BASE}/api/me`, { headers: { Cookie: pending } })).status).toBe(401);

    const bad = await SELF.fetch(
      `${BASE}/api/auth/two-factor/verify-totp`,
      json({ code: "000000" }, { Cookie: pending }),
    );
    expect(bad.ok).toBe(false);

    const good = await SELF.fetch(
      `${BASE}/api/auth/two-factor/verify-totp`,
      json({ code: await totp(secret) }, { Cookie: pending }),
    );
    expect(good.status).toBe(200);
    cookie = extractCookies(good);
    expect((await SELF.fetch(`${BASE}/api/me`, { headers: { Cookie: cookie } })).status).toBe(200);
  });
});

// Later phases build on the signed-in owner above.
registerPhase2(() => cookie);
registerPhase3(() => cookie);
registerPhase4(() => cookie);
registerPhase5(() => cookie);
registerPhase6(() => cookie);
registerPhase8(() => cookie);
registerPhase9(() => cookie);
registerFixes(() => cookie);
registerRound3(() => cookie);
registerRound4(() => cookie);
registerRound5(() => cookie);
registerRound6(() => cookie);
