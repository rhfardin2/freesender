import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { BarChart, Card, Notice, PageHeader, Stat, StatStrip, Loading, buttonClass } from "@/components/ui";
import { cn } from "@/lib/utils";
import { ownerDays } from "@/lib/days";
import { api } from "@/lib/api";

type Totals = { sent: number; delivered: number; bounced: number; complained: number; replied: number; positive: number; opted_out: number; clicked: number; opened: number };
type Group = { key: string; sent: number; replied: number; positive: number; bounced: number; clicked: number };
type Report = { days: number; timezone: string; totals: Totals; byStep: Group[]; byVariant: Group[]; byInbox: Group[]; byDomain: Group[]; byProvider: Group[]; byHour: Group[]; byWeekday: Group[]; byDay: Group[] };

const pct = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(part / whole < 0.1 ? 1 : 0)}%` : "–");
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const PROVIDER: Record<string, string> = { google: "Google", microsoft: "Microsoft", yahoo: "Yahoo", gateway: "Corporate filter", other: "Other", unknown: "Not checked" };

export function ReportView({ campaignId }: { campaignId?: string }) {
  const [days, setDays] = useState(30);
  const report = useQuery({ queryKey: ["report", campaignId ?? "all", days], queryFn: () => api<Report>(`/reports?days=${days}${campaignId ? `&campaignId=${campaignId}` : ""}`) });
  if (report.isError) return <Notice>Could not load the report.</Notice>;
  if (!report.data) return <Loading />;
  const { totals } = report.data;
  const tiles: [string, string, string][] = [
    ["Sent", totals.sent.toLocaleString(), ""],
    ["Replied", totals.replied.toLocaleString(), pct(totals.replied, totals.sent)],
    ["Positive replies", totals.positive.toLocaleString(), pct(totals.positive, totals.sent)],
    ["Clicked or visited", totals.clicked.toLocaleString(), pct(totals.clicked, totals.sent)],
    ["Bounced", totals.bounced.toLocaleString(), pct(totals.bounced, totals.sent)],
    ["Opted out", totals.opted_out.toLocaleString(), pct(totals.opted_out, totals.sent)],
    ["Spam complaints", totals.complained.toLocaleString(), pct(totals.complained, totals.sent)],
    ["Opened", totals.opened.toLocaleString(), totals.opened ? pct(totals.opened, totals.sent) : "off"],
  ];

  return (
    <div className="grid min-w-0 grid-cols-1 gap-5 md:gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-1.5">
          <label htmlFor="report-days" className="text-sm font-medium">
            Period
          </label>
          <select id="report-days" className="h-11 border px-3 text-sm md:h-9" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
            <option value={365}>Last year</option>
          </select>
        </div>
        <a className={buttonClass("outline")} href={`/api/reports/export.csv${campaignId ? `?campaignId=${campaignId}` : ""}`}>
          Download CSV
        </a>
      </div>
      <StatStrip
        label="Totals"
        items={tiles
          .filter(([label, , rate]) => !(label === "Opened" && rate === "off"))
          .map(([label, value, rate]) => ({ label: label.replace("Clicked or visited", "Clicked").replace("Positive replies", "Positive").replace("Spam complaints", "Spam"), value, note: rate || undefined }))}
      />
      <section className="stagger hidden grid-cols-2 gap-3 md:grid lg:grid-cols-4">
        {tiles.map(([label, value, rate]) => (
          <Stat key={label} label={label} value={value} note={rate === "off" ? "Tracking is off" : rate ? `${rate} of sent` : undefined} />
        ))}
      </section>
      {totals.sent === 0 ? <p className="text-sm text-muted-foreground">Nothing was sent in this period.</p> : null}
      {totals.sent > 0 ? (
        <div className="grid min-w-0 grid-cols-1 gap-5 md:gap-6 lg:grid-cols-[1.6fr_1fr]">
          <Card title="Sent per day" description={`Campaign emails, ${report.data.timezone.replace(/_/g, " ")} days. Tap or point at a bar for its replies and bounces.`}>
            <BarChart data={dailySeries(report.data.byDay, days, report.data.timezone)} valueLabel="emails sent" />
          </Card>
          <Card title="From sent to interested" description="Each step as a share of emails sent.">
            <Funnel
              steps={[
                ["Sent", totals.sent],
                // Delivery reports come only from SMTP2GO; Google inboxes send none, so the step is left out then.
                ...(totals.delivered > 0 ? [["Delivered", totals.delivered] as [string, number]] : []),
                ["Clicked or visited", totals.clicked],
                ["Replied", totals.replied],
                ["Positive", totals.positive],
              ]}
            />
          </Card>
        </div>
      ) : null}
      {totals.complained / Math.max(totals.sent, 1) >= 0.001 ? <Notice>Spam complaints are at or above 0.1% of sends. Gmail starts filtering at 0.3%. Slow down and review the copy and the list.</Notice> : null}
      <Table clicks={totals.clicked > 0} title="By email in the sequence" rows={report.data.byStep} ordered />
      <Table clicks={totals.clicked > 0} title="By version (A/B)" rows={report.data.byVariant} />
      <Table clicks={totals.clicked > 0} title="By inbox" rows={report.data.byInbox} />
      <Table clicks={totals.clicked > 0} title="By sending domain" rows={report.data.byDomain} />
      <Table clicks={totals.clicked > 0} title="By the recipient's mail provider" rows={report.data.byProvider.map((r) => ({ ...r, key: PROVIDER[r.key] ?? r.key }))} />
      <Table clicks={totals.clicked > 0} title={`By day of the week (${report.data.timezone})`} rows={report.data.byWeekday.map((r) => ({ ...r, key: WEEKDAYS[Number(r.key)] ?? r.key }))} />
      <Table clicks={totals.clicked > 0} title={`By hour sent (${report.data.timezone})`} rows={report.data.byHour.map((r) => ({ ...r, key: `${r.key}:00` }))} />
      <Table clicks={totals.clicked > 0} title="By day (newest first)" rows={[...report.data.byDay].reverse().slice(0, 31).map((r) => ({ ...r, key: dayName(r.key) }))} ordered />
    </div>
  );
}

/** "2026-12-02" → "Wed, Dec 2". */
function dayName(key: string) {
  const d = new Date(`${key}T12:00:00`);
  return Number.isNaN(d.getTime()) ? key : d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

/** One bar per day of the period, days with nothing sent included (the last 90 at most). */
function dailySeries(byDay: Group[], days: number, timezone: string) {
  const byKey = new Map(byDay.map((d) => [d.key, d]));
  return ownerDays(Math.min(days, 90), timezone).map(({ key, label }) => {
    const g = byKey.get(key);
    return {
      key,
      label,
      value: g?.sent ?? 0,
      detail: g ? `${g.replied} replied · ${g.positive} positive · ${g.bounced} bounced` : "nothing sent",
    };
  });
}

function Funnel({ steps }: { steps: [string, number][] }) {
  const top = Math.max(steps[0]?.[1] ?? 0, 1);
  return (
    <ol className="grid gap-3">
      {steps.map(([label, n], i) => (
        <li key={label} className="grid gap-1">
          <span className="flex items-baseline justify-between gap-2 text-[13px]">
            <span className="font-medium">{label}</span>
            <span className="tabular-nums">
              <span className="font-bold">{n.toLocaleString()}</span> <span className="text-xs text-muted-foreground">{i === 0 ? "" : pct(n, top)}</span>
            </span>
          </span>
          <span className="h-2.5 overflow-hidden rounded-full bg-muted">
            <span className={cn("block h-full rounded-full", i === steps.length - 1 ? "bg-success" : "bg-brand")} style={{ width: `${Math.max((n / top) * 100, n > 0 ? 1.5 : 0)}%`, opacity: 1 - i * 0.12 }} />
          </span>
        </li>
      ))}
    </ol>
  );
}

/** A number with a small bar behind it showing the rate. */
function RateCell({ part, whole, tone = "brand", scale = 0.2 }: { part: number; whole: number; tone?: "brand" | "bad"; scale?: number }) {
  const rate = whole > 0 ? part / whole : 0;
  return (
    <td className="py-1.5 pr-4 text-right">
      <span className="inline-flex items-center justify-end gap-2">
        <span className="hidden h-1.5 w-14 overflow-hidden rounded-full bg-muted sm:block" aria-hidden>
          <span className={cn("block h-full rounded-full", tone === "bad" ? "bg-destructive" : "bg-brand")} style={{ width: `${Math.min(100, (rate / scale) * 100)}%` }} />
        </span>
        {part} <span className="w-12 text-muted-foreground">({pct(part, whole)})</span>
      </span>
    </td>
  );
}

/** `ordered`: the rows have a natural order (steps, days), so a phone keeps it instead of putting the busiest first. */
function Table({ title, rows, ordered = false, clicks = true }: { title: string; rows: Group[]; ordered?: boolean; clicks?: boolean }) {
  const [all, setAll] = useState(false);
  // On a phone each breakdown is a row that opens, so the page is a list of questions, not a wall of tables.
  const [open, setOpen] = useState(false);
  if (rows.length === 0) return null;
  const PHONE_ROWS = 4;
  const phoneRows = ordered ? rows : [...rows].sort((a, b) => b.sent - a.sent);
  return (
    <>
    <div className="overflow-hidden rounded-2xl border bg-card shadow-sm md:hidden">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-h-14 w-full items-center gap-3 px-4 text-left active:bg-accent">
        <span className="flex-1 text-[15px] font-semibold">{title}</span>
        <span className="text-sm text-muted-foreground tabular-nums">{rows.length}</span>
        <ChevronDown className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-180")} aria-hidden />
      </button>
      {open ? (
      <div className="border-t px-4 pb-2">
      <ul className="divide-y">
        {(all ? phoneRows : phoneRows.slice(0, PHONE_ROWS)).map((r) => (
          <li key={r.key} className="py-2.5">
            <p className="truncate text-[15px] font-medium">{r.key}</p>
            <dl className={cn("mt-1.5 grid gap-1 text-center tabular-nums", clicks ? "grid-cols-5" : "grid-cols-4")}>
              {(
                [
                  ["Sent", r.sent.toLocaleString(), ""],
                  ["Replied", String(r.replied), pct(r.replied, r.sent)],
                  ["Positive", String(r.positive), ""],
                  ["Clicked", String(r.clicked), ""],
                  ["Bounced", String(r.bounced), pct(r.bounced, r.sent)],
                ] as const
              ).filter(([label]) => clicks || label !== "Clicked").map(([label, value, rate]) => (
                <div key={label} className="min-w-0 rounded-lg bg-muted/60 px-1 py-1.5">
                  <dt className="truncate text-[12px] text-muted-foreground">{label}</dt>
                  <dd className={cn("text-[15px] font-bold", label === "Bounced" && r.bounced > 0 && "text-destructive")}>{value}</dd>
                  {rate ? <dd className="text-[12px] text-muted-foreground">{rate}</dd> : null}
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
      {rows.length > PHONE_ROWS ? (
        <button type="button" className="min-h-11 text-sm font-semibold text-brand" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${rows.length}${ordered ? "" : ", busiest first"}`}
        </button>
      ) : null}
      </div>
      ) : null}
    </div>
    <Card title={title} className="max-md:hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm tabular-nums">
          <thead className="text-muted-foreground">
            <tr>
              <th className="py-1 pr-4 font-medium"> </th>
              <th className="py-1 pr-4 text-right font-medium">Sent</th>
              <th className="py-1 pr-4 text-right font-medium">Replied</th>
              <th className="py-1 pr-4 text-right font-medium">Positive</th>
              <th className="py-1 pr-4 text-right font-medium">Clicked</th>
              <th className="py-1 text-right font-medium">Bounced</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((r) => (
              <tr key={r.key}>
                <th scope="row" className="max-w-56 truncate py-1.5 pr-4 font-normal">
                  {r.key}
                </th>
                <td className="py-1.5 pr-4 text-right">{r.sent.toLocaleString()}</td>
                <RateCell part={r.replied} whole={r.sent} />
                <td className="py-1.5 pr-4 text-right">{r.positive}</td>
                <td className="py-1.5 pr-4 text-right">{r.clicked}</td>
                <RateCell part={r.bounced} whole={r.sent} tone="bad" scale={0.05} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
    </>
  );
}

export function ReportsPage() {
  return (
    <>
      <PageHeader title="Reports" description="Replies are the number that matters. Clicks count people, not security scanners. Opens are only counted for campaigns where you switched the hidden image on." />
      <ReportView />
    </>
  );
}
