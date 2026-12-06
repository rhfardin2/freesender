import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processMailbox } from "../src/worker/sequencer";
import { createDb } from "../src/worker/store";

/** Phase 6: tracked links, own-site tagging, unsubscribe, the visit beacon and reports. Registered from api.test.ts. */

const BASE = "http://localhost:8795";
const DAY = 86_400_000;
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

export function registerPhase6(getCookie: () => string) {
  const call = (path: string, method = "GET", body?: unknown) =>
    SELF.fetch(`${BASE}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: getCookie() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async <T>(path: string, method = "GET", body?: unknown) => (await call(path, method, body)).json<T>();
  const sql = <T>(query: string, ...binds: unknown[]) => env.DB.prepare(query).bind(...binds).all<T>().then((r) => r.results);
  const pub = (path: string, init: RequestInit = {}) => SELF.fetch(`${BASE}${path}`, { redirect: "manual", ...init, headers: { "User-Agent": BROWSER, ...(init.headers ?? {}) } });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Sent = { text_body: string; html_body: string; custom_headers: { header: string; value: string }[] };
  let campaignId = "";
  let inbox = "";
  const sent: Record<string, Sent> = {};

  describe("tracking", () => {
    it("sends with own-site tagging, a redirect link and one-click unsubscribe headers", async () => {
      inbox = (await json<{ mailboxes: { id: string; address: string }[] }>("/mailboxes")).mailboxes.find((m) => m.address === "hello@example.com")!.id;
      expect((await call(`/mailboxes/${inbox}`, "PATCH", { trackingHost: "go.example.com" })).status).toBe(200);
      expect((await call(`/mailboxes/${inbox}`, "PATCH", { trackingHost: "not a host" })).status).toBe(400);
      await call("/settings", "PUT", { ...(await json<Record<string, unknown>>("/settings")), ownSiteDomains: "example.org", alertWebhookUrl: "" });

      const listId = (
        await json<{ listId: string }>("/leads/import", "POST", {
          listName: "Tracking",
          leads: [
            { email: "own@track.test", firstName: "Own", custom: { link: "https://demo.example.org/own/" } },
            { email: "other@track.test", firstName: "Other", custom: { link: "https://elsewhere.test/page" } },
          ],
        })
      ).listId;
      campaignId = (await json<{ id: string }>("/campaigns", "POST", { name: "Tracking" })).id;
      await call(`/campaigns/${campaignId}`, "PATCH", { approvalMode: "once", trackClicks: true, trackOpens: true, schedule: { start: "00:00", end: "23:59", days: [0, 1, 2, 3, 4, 5, 6], timezoneMode: "fixed", timezone: "Etc/UTC", skipUsHolidays: false } });
      await call(`/campaigns/${campaignId}/sequence`, "PUT", {
        steps: [
          { delayDays: 0, threadMode: "new", noLink: false, variants: [{ label: "A", subject: "A page for {{first_name}}", body: "Hi {{first_name}}, have a look: {{link}}\n\nFardin", weight: 1, active: true }] },
          { delayDays: 3, threadMode: "reply", noLink: true, variants: [{ label: "A", subject: "", body: "Hi {{first_name}}, any thoughts?\n\nFardin", weight: 1, active: true }] },
        ],
      });
      await call(`/campaigns/${campaignId}/mailboxes`, "PUT", { mailboxIds: [inbox] });
      await call(`/campaigns/${campaignId}/leads`, "POST", { listId, includeUnchecked: true });
      expect(await json(`/campaigns/${campaignId}/start`, "POST")).toMatchObject({ planned: 2 });

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (url.hostname !== "api.smtp2go.com") throw new Error(`Unexpected request to ${url.hostname}`);
        const body = JSON.parse(String(init?.body)) as Sent & { to: string[] };
        sent[body.to[0]!] = body;
        return Response.json({ data: { succeeded: 1, failed: 0, failures: [], email_id: `1xTrk-${body.to[0]}` } });
      });
      let now = Date.now() + 60 * DAY;
      await env.DB.prepare("UPDATE send_jobs SET scheduled_at = ? WHERE campaign_id = ?").bind(now - 1000, campaignId).run();
      for (let i = 0; i < 2; i++) {
        expect((await processMailbox(env, createDb(env.DB), inbox, now)).sent).toBe(1);
        now += 5 * 60_000;
      }

      const own = sent["own@track.test"]!;
      const code = (await sql<{ track_code: string }>("SELECT track_code FROM send_jobs WHERE to_address = 'own@track.test' AND campaign_id = ?", campaignId))[0]!.track_code;
      expect(own.text_body).toContain(`https://demo.example.org/own/?r=${code}`);
      expect(own.html_body).toContain(`<a href="https://demo.example.org/own/?r=${code}">https://demo.example.org/own/?r=${code}</a>`);
      expect(own.html_body).toMatch(/<img src="https:\/\/go\.example\.com\/t\/o\/[\w.-]+\.gif"/);

      const other = sent["other@track.test"]!;
      expect(other.text_body).toContain("https://elsewhere.test/page");
      expect(other.html_body).toMatch(/<a href="https:\/\/go\.example\.com\/t\/c\/[\w.-]+">https:\/\/elsewhere\.test\/page<\/a>/);

      const headers = Object.fromEntries(other.custom_headers.map((h) => [h.header, h.value]));
      expect(headers["List-Unsubscribe"]).toMatch(/^<https:\/\/go\.example\.com\/t\/u\/[\w.-]+>, <mailto:hello@example\.com\?subject=unsubscribe>$/);
      expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    });

    it("follows a tracked link to the real page and counts the click once per person, not per scanner", async () => {
      const path = /https:\/\/go\.example\.com(\/t\/c\/[\w.-]+)"/.exec(sent["other@track.test"]!.html_body)![1]!;
      const scanner = await pub(path, { method: "HEAD" });
      expect(scanner.status).toBe(302);
      const person = await pub(path);
      expect(person.status).toBe(302);
      expect(person.headers.get("location")).toBe("https://elsewhere.test/page");
      const events = await sql<{ automated: number }>("SELECT automated FROM events WHERE type = 'click' AND campaign_id = ? ORDER BY at", campaignId);
      expect(events.map((e) => e.automated)).toEqual([1, 0]);
      expect((await pub(`${path.slice(0, -3)}AAA`)).status).toBe(404);
      expect((await pub("/t/c/not-a-token")).status).toBe(404);
    });

    it("records a visit reported by the script on the owner's own site", async () => {
      const code = (await sql<{ track_code: string }>("SELECT track_code FROM send_jobs WHERE to_address = 'own@track.test' AND campaign_id = ?", campaignId))[0]!.track_code;
      const res = await pub(`/t/v?r=${code}&p=${encodeURIComponent("/own/")}`);
      expect(res.headers.get("content-type")).toBe("image/gif");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      await pub("/t/v?r=zzzzzzzz&p=/"); // an unknown code is ignored
      const visits = await sql<{ url: string }>("SELECT url FROM events WHERE type = 'visit' AND campaign_id = ?", campaignId);
      expect(visits).toEqual([{ url: "/own/" }]);
      const script = await pub("/t/s.js").then((r) => r.text());
      expect(script).toContain("/t/v?r=");
      expect(script).not.toContain("document.cookie");
    });

    it("serves the open pixel", async () => {
      const path = /https:\/\/go\.example\.com(\/t\/o\/[\w.-]+\.gif)/.exec(sent["own@track.test"]!.html_body)![1]!;
      const res = await pub(path);
      expect(res.headers.get("content-type")).toBe("image/gif");
      expect((await sql("SELECT id FROM events WHERE type = 'open' AND campaign_id = ?", campaignId)).length).toBe(1);
    });

    it("does not unsubscribe when a scanner opens the page, only when the button is pressed", async () => {
      const header = sent["other@track.test"]!.custom_headers.find((h) => h.header === "List-Unsubscribe")!.value;
      const path = /https:\/\/go\.example\.com(\/t\/u\/[\w.-]+)>/.exec(header)![1]!;
      const page = await pub(path);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('<form method="post">');
      expect(await json("/suppressions?search=other@track.test")).toEqual([]);

      // What Gmail and Outlook send for the one-click button.
      const post = await pub(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
      expect(post.status).toBe(200);
      expect(await post.text()).toContain("You are unsubscribed");
      expect(await json<{ reason: string }[]>("/suppressions?search=other@track.test")).toMatchObject([{ reason: "opt_out" }]);
      const state = await sql<{ state: string }>("SELECT cl.state FROM campaign_leads cl JOIN leads l ON l.id = cl.lead_id WHERE l.email = 'other@track.test' AND cl.campaign_id = ?", campaignId);
      expect(state[0]!.state).toBe("unsubscribed");
      expect((await pub("/t/u/forged.token")).status).toBe(404);
    });

    it("an email with the subject 'unsubscribe' (the mailto link) also opts the sender out", async () => {
      const worker = (await import("../src/worker/index")).default;
      const bytes = new TextEncoder().encode(["From: own@track.test", "To: hello@example.com", "Subject: unsubscribe", "Message-ID: <unsub-own@track.test>", "", ""].join("\r\n"));
      await worker.email({ from: "own@track.test", to: "hello@example.com", raw: new Response(bytes).body!, rawSize: bytes.length, headers: new Headers(), forward: vi.fn(async () => {}), setReject: vi.fn(), reply: vi.fn(async () => {}) } as unknown as ForwardableEmailMessage, env);
      expect(await json<{ reason: string }[]>("/suppressions?search=own@track.test")).toMatchObject([{ reason: "opt_out" }]);
    });
  });

  describe("reports", () => {
    it("counts sends, clicks, opens and opt-outs for a campaign", async () => {
      const report = await json<{ totals: Record<string, number>; byStep: { key: string; sent: number; clicked: number }[]; byInbox: { key: string }[]; byProvider: unknown[] }>(`/reports?campaignId=${campaignId}&days=365`);
      // Both people opted out: one with the link, one by emailing "unsubscribe" (the mailto link). Every route counts.
      expect(report.totals).toMatchObject({ sent: 2, clicked: 2, opened: 1, opted_out: 2, bounced: 0 });
      expect(report.byStep).toMatchObject([{ key: "Email 1", sent: 2, clicked: 2 }]);
      expect(report.byInbox.map((r) => r.key)).toEqual(["hello@example.com"]);
    });

    it("gives an overall report and a spreadsheet export", async () => {
      const all = await json<{ totals: { sent: number; replied: number }; byDay: unknown[]; byStep: unknown[] }>("/reports?days=365");
      expect(all.totals.sent).toBeGreaterThan(10);
      expect(all.totals.replied).toBeGreaterThanOrEqual(1);
      expect(all.byStep).toEqual([]);
      const csv = await call(`/reports/export.csv?campaignId=${campaignId}`);
      expect(csv.headers.get("content-type")).toContain("text/csv");
      const lines = (await csv.text()).split("\r\n");
      expect(lines[0]).toBe("at,direction,kind,from_address,to_address,subject,status,delivery_status,category,campaign,step,version");
      expect(lines.length).toBeGreaterThanOrEqual(3);
      expect((await SELF.fetch(`${BASE}/api/reports`)).status).toBe(401);
    });
  });
}
