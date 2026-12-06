import { describe, expect, it } from "vitest";
import { createDryRunConnector } from "../src/core/connectors/dryrun";
import type { OutboundMessage } from "../src/core/connectors/types";
import { decryptSecret, encryptSecret, hmacSign, hmacVerify, sha256Hex } from "../src/core/crypto";
import { newId, newMessageId } from "../src/core/ids";
import { defaultSettings, settingsSchema } from "../src/core/settings";

// Two different 32-byte keys, base64 encoded. Test-only values.
const KEY = btoa("test-credentials-key-32-bytes!!!");
const OTHER_KEY = btoa("other-credentials-key-32-bytes!!");

describe("ids", () => {
  it("makes prefixed ids that do not repeat", () => {
    const ids = new Set(Array.from({ length: 500 }, () => newId("mbx")));
    expect(ids.size).toBe(500);
    for (const id of ids) expect(id).toMatch(/^mbx_[0-9a-hjkmnp-tv-z]{20}$/);
  });

  it("makes a Message-ID on the sender's domain", () => {
    expect(newMessageId("Example.com")).toMatch(/^<[0-9a-f-]{36}@example\.com>$/);
  });

  it("refuses a Message-ID for something that is not a domain", () => {
    expect(() => newMessageId("not a domain")).toThrow();
    expect(() => newMessageId("evil.com>\r\nBcc: x@y.z")).toThrow();
  });
});

describe("crypto", () => {
  it("round-trips a secret and never stores it in the clear", async () => {
    const sealed = await encryptSecret(KEY, "app-password-1234");
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(sealed).not.toContain("app-password-1234");
    expect(await decryptSecret(KEY, sealed)).toBe("app-password-1234");
  });

  it("gives a different ciphertext each time", async () => {
    expect(await encryptSecret(KEY, "same")).not.toBe(await encryptSecret(KEY, "same"));
  });

  it("fails with the wrong key or a tampered value", async () => {
    const sealed = await encryptSecret(KEY, "secret");
    await expect(decryptSecret(OTHER_KEY, sealed)).rejects.toThrow();
    // Change the second-to-last character to something it is not (checking that same character, not the last one).
    const tampered = sealed.slice(0, -2) + (sealed.at(-2) === "A" ? "B" : "A") + sealed.slice(-1);
    await expect(decryptSecret(KEY, tampered)).rejects.toThrow();
    await expect(decryptSecret(KEY, "v2.abc.def")).rejects.toThrow();
  });

  it("rejects a key that is not 32 bytes", async () => {
    await expect(encryptSecret("c2hvcnQ=", "x")).rejects.toThrow(/32 bytes/);
  });

  it("signs and verifies tokens", async () => {
    const sig = await hmacSign("s3cret", "lead_1:camp_2");
    expect(await hmacVerify("s3cret", "lead_1:camp_2", sig)).toBe(true);
    expect(await hmacVerify("s3cret", "lead_1:camp_3", sig)).toBe(false);
    expect(await hmacVerify("other", "lead_1:camp_2", sig)).toBe(false);
    expect(await hmacVerify("s3cret", "lead_1:camp_2", "%%%not-base64%%%")).toBe(false);
  });

  it("hashes to hex", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("settings", () => {
  it("has safe defaults", () => {
    const s = defaultSettings();
    expect(s.defaultDailyCap).toBe(30);
    expect(s.openTrackingDefault).toBe(false);
    expect(s.weekdaysOnly).toBe(true);
    expect(s.optOutLine).toContain("stop");
  });

  it("rejects a gap range or window that runs backwards", () => {
    const base = defaultSettings();
    expect(settingsSchema.safeParse({ ...base, defaultMinGapSeconds: 200, defaultMaxGapSeconds: 100 }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...base, sendWindowStart: "11:00", sendWindowEnd: "09:00" }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...base, sendWindowStart: "9am" }).success).toBe(false);
  });
});

describe("dry-run connector", () => {
  it("records the message and sends nothing", async () => {
    const seen: OutboundMessage[] = [];
    const connector = createDryRunConnector((m) => {
      seen.push(m);
    });
    const message: OutboundMessage = {
      messageId: newMessageId("example.com"),
      from: { name: "Fardin", address: "hello@example.com" },
      to: { address: "owner@business.test" },
      subject: "The Mousa Boat — website concept",
      text: "Hey there",
    };
    const first = await connector.send(message);
    const second = await connector.send(message);
    expect(first).toEqual({ ok: true, providerId: "dryrun-1", providerThreadId: undefined });
    expect(second.ok && second.providerId).toBe("dryrun-2");
    expect(seen).toHaveLength(2);
    expect(await connector.fetchInbound("c1")).toEqual({ messages: [], cursor: "c1" });
    expect(await connector.healthCheck()).toEqual({ ok: true });
  });
});
