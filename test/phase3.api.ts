import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

/** Phase 3 API: lead import, lists, search, verification. Registered from api.test.ts. */

const BASE = "http://localhost:8795";

export function registerPhase3(getCookie: () => string) {
  const call = (path: string, method = "GET", body?: unknown) =>
    SELF.fetch(`${BASE}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: getCookie() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("leads", () => {
    let listId = "";
    const rows = [
      { email: "Jo@Business.test", firstName: "Jo", company: "The Mousa Boat", country: "United Kingdom", custom: { email_1: "Hey Jo, I made a website.", demo: "https://demo.example.com/mousa/" } },
      { email: "pat@texas-co.test", firstName: "Pat", company: "Texas Co", state: "TX", country: "USA", custom: {} },
      { email: "someone@gmail.com", custom: {} },
      { email: "ghost@nomail.test", custom: {} },
      { email: "ceo@bigcorp.test", custom: {} },
    ];

    it("is behind the login and refuses a bad row", async () => {
      expect((await SELF.fetch(`${BASE}/api/leads`)).status).toBe(401);
      expect((await call("/leads/import", "POST", { listName: "x", leads: [{ email: "nope" }] })).status).toBe(400);
    });

    it("imports a batch into a new list and works out time zones", async () => {
      const res = await call("/leads/import", "POST", { listName: "Charters wave 1", leads: rows }).then((r) =>
        r.json<{ added: number; updated: number; alreadyThere: number; listId: string }>(),
      );
      expect(res).toMatchObject({ added: 5, updated: 0, alreadyThere: 0 });
      listId = res.listId;
      const list = await call(`/leads?listId=${listId}&search=texas`).then((r) => r.json<{ total: number; leads: Record<string, unknown>[] }>());
      expect(list.total).toBe(1);
      expect(list.leads[0]).toMatchObject({ email: "pat@texas-co.test", timezone: "America/Chicago", verification: "unchecked" });
    });

    it("shows who was already emailed and who is on the do-not-contact list", async () => {
      const list = await call("/leads?search=business.test").then((r) => r.json<{ leads: { email: string; timesEmailed: number; suppressed: boolean }[] }>());
      // jo@business.test got one imported legacy email and hard-bounced in the phase 2 tests.
      expect(list.leads[0]).toMatchObject({ email: "jo@business.test", timesEmailed: 1, suppressed: true });
    });

    it("leaves existing leads alone unless told to update them", async () => {
      const again = [{ email: "jo@business.test", firstName: "Joanna", custom: { email_2: "Following up." } }, { email: "new@fresh.test", custom: {} }];
      expect(await call("/leads/import", "POST", { listId, leads: again }).then((r) => r.json())).toMatchObject({ added: 1, updated: 0, alreadyThere: 1 });
      expect(await call("/leads/import", "POST", { listId, leads: again, updateExisting: true }).then((r) => r.json())).toMatchObject({ added: 0, updated: 2 });
      const list = await call("/leads?search=jo@business").then((r) => r.json<{ leads: { id: string }[] }>());
      const detail = await call(`/leads/${list.leads[0]!.id}`).then((r) => r.json<{ lead: { firstName: string; company: string; custom: Record<string, string> }; timeline: unknown[]; suppression: { reason: string } }>());
      expect(detail.lead.firstName).toBe("Joanna");
      expect(detail.lead.company).toBe("The Mousa Boat"); // an empty incoming value does not erase the old one
      expect(detail.lead.custom).toEqual({ email_1: "Hey Jo, I made a website.", demo: "https://demo.example.com/mousa/", email_2: "Following up." });
      expect(detail.timeline.length).toBeGreaterThan(0);
      expect(detail.suppression.reason).toBe("bounce");
    });

    it("checks mail servers and sorts the addresses", async () => {
      const zone: Record<string, string[]> = {
        "business.test": ["10 aspmx.l.google.com."],
        "texas-co.test": ["10 texas-co-test.mail.protection.outlook.com."],
        "bigcorp.test": ["10 mxa-001.gslb.pphosted.com."],
        "nomail.test": [],
        "fresh.test": ["5 mx.zoho.com."],
      };
      // The mail servers themselves exist (have an address); since 2026-12-01 the checker looks.
      const servers = new Set(Object.values(zone).flat().map((r) => r.split(" ")[1]!.replace(/\.$/, "")));
      const looked: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(String(input));
        const name = url.searchParams.get("name")!;
        looked.push(name);
        if (url.searchParams.get("type") === "A") return Response.json({ Status: 0, Answer: servers.has(name) ? [{ type: 1, data: "192.0.2.1" }] : [] });
        return Response.json({ Status: 0, Answer: (zone[name] ?? []).map((data) => ({ type: 15, data })) });
      });
      // A few domains per call (each costs several outside calls); the dashboard calls until none remain.
      let checked = 0;
      let remaining = -1;
      for (let i = 0; i < 10 && remaining !== 0; i++) {
        const res = await call("/leads/verify", "POST", {}).then((r) => r.json<{ checked: number; remaining: number }>());
        checked += res.checked;
        remaining = res.remaining;
      }
      expect({ checked, remaining }).toEqual({ checked: 6, remaining: 0 });
      expect(looked).not.toContain("gmail.com"); // big webmail providers need no lookup

      const byEmail = Object.fromEntries(
        (await call("/leads?limit=100").then((r) => r.json<{ leads: { email: string; verification: string; provider: string }[] }>())).leads.map((l) => [l.email, l]),
      );
      expect(byEmail["jo@business.test"]).toMatchObject({ verification: "valid", provider: "google" });
      expect(byEmail["pat@texas-co.test"]).toMatchObject({ verification: "valid", provider: "microsoft" });
      expect(byEmail["someone@gmail.com"]).toMatchObject({ verification: "valid", provider: "google" });
      expect(byEmail["ghost@nomail.test"]).toMatchObject({ verification: "invalid" });
      expect(byEmail["ceo@bigcorp.test"]).toMatchObject({ verification: "risky", provider: "gateway" });

      const counts = await call("/leads/counts").then((r) => r.json<{ total: number; byVerification: Record<string, number> }>());
      expect(counts).toEqual({ total: 6, byVerification: { valid: 4, invalid: 1, risky: 1 } });
      const lists = await call("/leads/lists").then((r) => r.json<{ name: string; leads: number }[]>());
      expect(lists).toMatchObject([{ name: "Charters wave 1", leads: 6 }]);
    });

    it("edits a lead and rejects a made-up time zone", async () => {
      const list = await call("/leads?search=pat@").then((r) => r.json<{ leads: { id: string }[] }>());
      const id = list.leads[0]!.id;
      expect((await call(`/leads/${id}`, "PATCH", { timezone: "Mars/Olympus" })).status).toBe(400);
      expect((await call(`/leads/${id}`, "PATCH", { notes: "Prefers a call", timezone: "America/Denver" })).status).toBe(200);
      const detail = await call(`/leads/${id}`).then((r) => r.json<{ lead: { notes: string; timezone: string } }>());
      expect(detail.lead).toMatchObject({ notes: "Prefers a call", timezone: "America/Denver" });
    });
  });
}
