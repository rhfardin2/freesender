import { Hono } from "hono";
import { sql } from "drizzle-orm";
import { isTimezone } from "../../core/leads/timezone";
import { localParts, zonedTimeToUtc } from "../../core/sequencing/windows";
import { csvCell } from "../csv";
import type { AppContext } from "../env";
import { getSettings } from "../store";

type Totals = { sent: number; delivered: number; bounced: number; complained: number; replied: number; positive: number; opted_out: number; clicked: number; opened: number };
type Group = { key: string; sent: number; replied: number; positive: number; bounced: number; clicked: number };

export const reportsRoute = new Hono<AppContext>()
  .get("/", async (c) => {
    const db = c.get("db");
    const campaignId = c.req.query("campaignId") || null;
    const days = Math.min(Math.max(Number(c.req.query("days") ?? "30") || 30, 1), 365);
    const since = Date.now() - days * 86_400_000;
    // Hours, weekdays and days are shown on the owner's clock. SQLite has no time zones, so today's
    // offset is used for the whole range (an hour off across a daylight-saving change at most).
    const settings = await getSettings(c.get("db"));
    const timezone = isTimezone(settings.timezone) ? settings.timezone : "Etc/UTC";
    const offsetSeconds = utcOffsetSeconds(Date.now(), timezone);
    const scope = campaignId ? sql`AND m.campaign_id = ${campaignId}` : sql``;
    // "Positive" = a reply marked interested or meeting booked. Clicks count people, not hits, and skip scanners.
    const replied = sql`EXISTS (SELECT 1 FROM messages r WHERE r.direction = 'in' AND r.kind = 'reply' AND r.matched_message_id = m.id)`;
    const positive = sql`EXISTS (SELECT 1 FROM messages r WHERE r.direction = 'in' AND r.kind = 'reply' AND r.matched_message_id = m.id AND r.category IN ('interested', 'meeting_booked'))`;
    const clicked = sql`EXISTS (SELECT 1 FROM send_jobs j JOIN events e ON e.job_id = j.id WHERE j.message_row_id = m.id AND e.type IN ('click', 'visit') AND e.automated = 0)`;
    const opened = sql`EXISTS (SELECT 1 FROM send_jobs j JOIN events e ON e.job_id = j.id WHERE j.message_row_id = m.id AND e.type = 'open' AND e.automated = 0)`;
    const base = sql`FROM messages m WHERE m.direction = 'out' AND m.status = 'sent' AND m.kind IN ('campaign', 'legacy') AND m.at >= ${since} ${scope}`;

    const [totals] = await db.all<Totals>(sql`
      SELECT count(*) AS sent,
        sum(CASE WHEN m.delivery_status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
        sum(CASE WHEN m.delivery_status IN ('bounced_hard', 'bounced_soft', 'rejected') THEN 1 ELSE 0 END) AS bounced,
        sum(CASE WHEN m.delivery_status = 'complained' THEN 1 ELSE 0 END) AS complained,
        sum(CASE WHEN ${replied} THEN 1 ELSE 0 END) AS replied,
        sum(CASE WHEN ${positive} THEN 1 ELSE 0 END) AS positive,
        -- People emailed in the period who opted out by any route: the link, a "stop" reply, or the provider.
        -- (Someone already on the list is never emailed, so every match opted out after being written to.)
        count(DISTINCT CASE WHEN EXISTS (
          SELECT 1 FROM suppressions s WHERE s.kind = 'email' AND s.value = m.to_address AND s.reason IN ('opt_out', 'complaint')
        ) THEN m.to_address END) AS opted_out,
        sum(CASE WHEN ${clicked} THEN 1 ELSE 0 END) AS clicked,
        sum(CASE WHEN ${opened} THEN 1 ELSE 0 END) AS opened
      ${base}
    `);

    const group = (key: ReturnType<typeof sql>, join = sql``, order = sql`sent DESC`, limit = 60) =>
      db.all<Group>(sql`
        SELECT ${key} AS key, count(*) AS sent,
          sum(CASE WHEN ${replied} THEN 1 ELSE 0 END) AS replied,
          sum(CASE WHEN ${positive} THEN 1 ELSE 0 END) AS positive,
          sum(CASE WHEN m.delivery_status IN ('bounced_hard', 'bounced_soft', 'rejected') THEN 1 ELSE 0 END) AS bounced,
          sum(CASE WHEN ${clicked} THEN 1 ELSE 0 END) AS clicked
        FROM messages m ${join}
        WHERE m.direction = 'out' AND m.status = 'sent' AND m.kind IN ('campaign', 'legacy') AND m.at >= ${since} ${scope}
        GROUP BY 1 ORDER BY ${order} LIMIT ${limit}
      `);

    const [byStep, byVariant, byInbox, byDomain, byProvider, byHour, byWeekday, byDay] = await Promise.all([
      group(sql`'Email ' || (coalesce(st.position, 0) + 1)`, sql`LEFT JOIN campaign_steps st ON st.id = m.step_id`),
      group(sql`'Email ' || (coalesce(st.position, 0) + 1) || ' · version ' || coalesce(v.label, 'A')`, sql`LEFT JOIN campaign_steps st ON st.id = m.step_id LEFT JOIN step_variants v ON v.id = m.variant_id`),
      group(sql`m.from_address`),
      group(sql`substr(m.from_address, instr(m.from_address, '@') + 1)`),
      group(sql`coalesce(l.provider, 'unknown')`, sql`LEFT JOIN leads l ON l.email = m.to_address`),
      group(sql`strftime('%H', m.at / 1000 + ${offsetSeconds}, 'unixepoch')`),
      group(sql`strftime('%w', m.at / 1000 + ${offsetSeconds}, 'unixepoch')`),
      // The latest days, not the busiest ones.
      group(sql`strftime('%Y-%m-%d', m.at / 1000 + ${offsetSeconds}, 'unixepoch')`, sql``, sql`1 DESC`, 366),
    ]);

    return c.json({
      days,
      timezone,
      totals: zeroTotals(totals),
      byStep: campaignId ? byStep : [],
      byVariant: campaignId ? byVariant : [],
      byInbox,
      byDomain,
      byProvider,
      byHour: byHour.sort((a, b) => a.key.localeCompare(b.key)),
      byWeekday: byWeekday.sort((a, b) => a.key.localeCompare(b.key)),
      byDay: byDay.sort((a, b) => a.key.localeCompare(b.key)),
    });
  })

  /**
   * Today on the owner's clock: campaign emails sent so far, still booked before midnight,
   * replies, bounces, and each inbox's sends against its cap. Hellos (the address check)
   * are counted on their own and never mixed into the campaign numbers.
   */
  .get("/today", async (c) => {
    const db = c.get("db");
    const settings = await getSettings(db);
    const timezone = isTimezone(settings.timezone) ? settings.timezone : "Etc/UTC";
    const now = Date.now();
    // Midnight to midnight on the owner's calendar (a clock-change day is 23 or 25 hours long).
    const p = localParts(now, timezone);
    const start = zonedTimeToUtc(p.year, p.month, p.day, 0, timezone);
    const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
    const end = zonedTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, timezone);
    const [row] = await db.all<{ sent: number; hellos: number; booked: number; waiting: number; replies: number; bounces: number; failed: number }>(sql`
      SELECT
        (SELECT count(*) FROM messages WHERE direction = 'out' AND kind = 'campaign' AND status IN ('sent', 'unknown') AND at >= ${start}) AS sent,
        (SELECT count(*) FROM messages WHERE direction = 'out' AND kind = 'probe' AND status IN ('sent', 'unknown') AND at >= ${start}) AS hellos,
        (SELECT count(*) FROM send_jobs WHERE state IN ('scheduled', 'claimed') AND scheduled_at < ${end}) AS booked,
        (SELECT count(*) FROM send_jobs WHERE state = 'needs_approval') AS waiting,
        (SELECT count(*) FROM messages WHERE direction = 'in' AND kind = 'reply' AND at >= ${start}) AS replies,
        (SELECT count(*) FROM messages WHERE direction = 'out' AND kind = 'campaign' AND delivery_status IN ('bounced_hard', 'bounced_soft', 'rejected') AND at >= ${start}) AS bounces,
        (SELECT count(*) FROM send_jobs WHERE state IN ('failed', 'unknown', 'blocked') AND updated_at >= ${start}) AS failed
    `);
    const inboxes = await db.all<{ id: string; address: string; status: string; daily_cap: number; sent: number; booked: number }>(sql`
      SELECT b.id, b.address, b.status, b.daily_cap,
        (SELECT count(*) FROM messages m WHERE m.mailbox_id = b.id AND m.direction = 'out' AND m.kind = 'campaign' AND m.status IN ('sent', 'unknown') AND m.at >= ${start}) AS sent,
        (SELECT count(*) FROM send_jobs j WHERE j.mailbox_id = b.id AND j.state IN ('scheduled', 'claimed') AND j.scheduled_at < ${end}) AS booked
      FROM mailboxes b WHERE b.status IN ('active', 'paused', 'error') AND b.is_seed = 0
      ORDER BY sent DESC, b.address
    `);
    return c.json({
      timezone,
      start,
      sent: Number(row?.sent ?? 0),
      hellos: Number(row?.hellos ?? 0),
      booked: Number(row?.booked ?? 0),
      waiting: Number(row?.waiting ?? 0),
      replies: Number(row?.replies ?? 0),
      bounces: Number(row?.bounces ?? 0),
      failed: Number(row?.failed ?? 0),
      inboxes: inboxes.map((b) => ({ id: b.id, address: b.address, status: b.status, dailyCap: Number(b.daily_cap), sent: Number(b.sent), booked: Number(b.booked) })),
    });
  })

  /** Every email of a campaign (or the last 90 days of everything) as a spreadsheet. */
  .get("/export.csv", async (c) => {
    const db = c.get("db");
    const campaignId = c.req.query("campaignId") || null;
    const rows = await db.all<Record<string, unknown>>(sql`
      SELECT m.at, m.direction, m.kind, m.from_address, m.to_address, m.subject, m.status, m.delivery_status, m.category,
             c.name AS campaign, (coalesce(st.position, 0) + 1) AS step, v.label AS version
      FROM messages m
      LEFT JOIN campaigns c ON c.id = m.campaign_id
      LEFT JOIN campaign_steps st ON st.id = m.step_id
      LEFT JOIN step_variants v ON v.id = m.variant_id
      WHERE ${campaignId ? sql`m.campaign_id = ${campaignId}` : sql`m.at >= ${Date.now() - 90 * 86_400_000}`}
      ORDER BY m.at DESC LIMIT 20000
    `);
    const columns = ["at", "direction", "kind", "from_address", "to_address", "subject", "status", "delivery_status", "category", "campaign", "step", "version"];
    const lines = [columns.join(",")];
    for (const row of rows) lines.push(columns.map((col) => csvCell(col === "at" ? new Date(Number(row.at)).toISOString() : row[col])).join(","));
    return new Response(lines.join("\r\n"), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="freesender-${campaignId ?? "all"}.csv"` } });
  });

/** How far the zone's clock is ahead of UTC at this moment, in seconds. */
function utcOffsetSeconds(now: number, timezone: string): number {
  const p = localParts(now, timezone);
  const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, Math.floor(p.minutes / 60), p.minutes % 60);
  return Math.round((localAsUtc - Math.floor(now / 60_000) * 60_000) / 1000);
}

const TOTAL_KEYS = ["sent", "delivered", "bounced", "complained", "replied", "positive", "opted_out", "clicked", "opened"] as const;

/** SQL `sum()` over no rows is NULL; with nothing sent yet every total must still be a number. */
function zeroTotals(row: Partial<Record<keyof Totals, number | null>> | undefined): Totals {
  return Object.fromEntries(TOTAL_KEYS.map((k) => [k, Number(row?.[k] ?? 0)])) as Totals;
}
