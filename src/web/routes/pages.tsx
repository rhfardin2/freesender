import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight, CalendarClock, ChartColumn, CircleCheck, Hand, History, Inbox, MailX, MessagesSquare, Plus, Reply, Rocket, Send, Sparkles } from "lucide-react";
import { useState } from "react";
import { Avatar, Badge, BarChart, Button, buttonClass, Card, CountUp, EmptyState, Meter, Notice, PageHeader, Progress, Stat, StatStrip, Loading } from "@/components/ui";
import { CATEGORY_LABEL, shortTime, type Conversation } from "./replies";
import { useMe } from "@/lib/session";
import { cn } from "@/lib/utils";
import { ownerDays } from "@/lib/days";
import { api } from "@/lib/api";
import type { Settings } from "../../core/settings";
import { CAMPAIGN_LABEL, CAMPAIGN_TONE, type CampaignSummary } from "./campaigns";

type AuditRow = { id: string; at: string; actor: string; action: string; entity: string | null; entityId: string | null; detail: Record<string, unknown> | null };
type Totals = { sent: number; replied: number; positive: number; bounced: number; clicked: number };

// An API key acts as user "api:<id>", so its audit actor is "user:api:<id>": check that before "user:".
const actorLabel = (actor: string) => (actor.startsWith("user:api:") || actor.startsWith("api:") ? "API key" : actor.startsWith("user:") ? "You" : actor === "system" ? "The app" : actor);
const detailText = (detail: Record<string, unknown> | null) =>
  detail
    ? Object.entries(detail)
        .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
        .join(" · ")
        .slice(0, 300)
    : "";
/** "campaign.test_send" → ["Campaign", "test send"] */
const splitAction = (action: string): [string, string] => {
  const [head, ...rest] = action.split(".");
  const what = (head ?? action).replace(/_/g, " ");
  return [what.charAt(0).toUpperCase() + what.slice(1), rest.join(" ").replace(/_/g, " ")];
};
const pct = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "–");
const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);

/** The API sends dates as ISO text; older code typed them as numbers. Accept both. */
export function relativeTime(when: number | string, now = Date.now()) {
  const at = typeof when === "number" ? when : Date.parse(when);
  if (!Number.isFinite(at)) return "";
  const s = Math.round((now - at) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)} d ago`;
  return new Date(at).toLocaleDateString();
}

export function OverviewPage() {
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api<Settings>("/settings") });
  const week = useQuery({ queryKey: ["report", "all", 7], queryFn: () => api<{ totals: Totals }>("/reports?days=7") });
  const fortnight = useQuery({ queryKey: ["report", "all", 14], queryFn: () => api<{ totals: Totals }>("/reports?days=14") });
  // The 7 days before these 7: the last 14 days minus the last 7.
  const prev = (k: keyof Totals) => (week.data && fortnight.data ? Math.max(0, fortnight.data.totals[k] - week.data.totals[k]) : null);
  const trend = (k: keyof Totals, upIsGood: boolean) => {
    const before = prev(k);
    return t && before !== null ? { now: t[k], before, upIsGood, label: "the 7 days before" } : undefined;
  };
  const missingAddress = settings.data && !settings.data.postalAddress;
  const t = week.data?.totals;
  const me = useMe();
  const hour = new Date().getHours();
  const hello = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const name = me.data?.name?.split(" ")[0];

  return (
    <>
      <PageHeader
        title={
          <span className="inline-flex items-center gap-2">
            {hello}
            {name ? `, ${name}` : ""}
            <Hand className="size-6 origin-[70%_80%] animate-[wave_1.6s_ease-in-out_1] text-warning" aria-hidden />
          </span>
        }
        description="What needs you, and what happened recently."
        actions={
          <Link to="/campaigns" className={cn(buttonClass("primary"), "max-md:hidden")}>
            <Plus className="size-4" aria-hidden />
            New campaign
          </Link>
        }
      />
      {missingAddress ? (
        <div className="mb-6">
          <Notice tone="warn">
            Add your postal address in{" "}
            <Link to="/settings" className="font-medium underline">
              Settings
            </Link>
            . It goes at the bottom of every email, and no campaign can start without it.
          </Notice>
        </div>
      ) : null}
      <StatStrip
        label="Last 7 days"
        className="mb-5"
        items={[
          { label: "Sent · 7d", value: t ? t.sent.toLocaleString() : "–" },
          { label: "Replied", value: t ? t.replied.toLocaleString() : "–", note: t ? pct(t.replied, t.sent) : undefined },
          { label: "Positive", value: t ? t.positive.toLocaleString() : "–", tone: t && t.positive > 0 ? "good" : undefined, note: t ? pct(t.positive, t.sent) : undefined },
          { label: "Bounced", value: t ? t.bounced.toLocaleString() : "–", tone: t && t.sent >= 20 && t.bounced / t.sent >= 0.03 ? "bad" : undefined, note: t ? pct(t.bounced, t.sent) : undefined },
        ]}
      />
      <section aria-label="Last 7 days" className="stagger mb-6 hidden grid-cols-2 gap-3 md:grid lg:grid-cols-4">
        <Stat label="Sent · 7 days" value={t ? t.sent.toLocaleString() : "–"} icon={<Send />} iconTone="brand" trend={trend("sent", true)} />
        <Stat label="Replied" icon={<Reply />} iconTone="violet" value={t ? t.replied.toLocaleString() : "–"} trend={trend("replied", true)} note={t ? `${pct(t.replied, t.sent)} of sent` : undefined} />
        <Stat label="Positive replies" icon={<Sparkles />} iconTone="good" value={t ? t.positive.toLocaleString() : "–"} trend={trend("positive", true)} tone={t && t.positive > 0 ? "good" : undefined} note={t ? `${pct(t.positive, t.sent)} of sent` : undefined} />
        <Stat
          label="Bounced"
          icon={<MailX />}
          iconTone="warn"
          value={t ? t.bounced.toLocaleString() : "–"}
          trend={trend("bounced", false)}
          tone={t && t.sent >= 20 && t.bounced / t.sent >= 0.03 ? "bad" : undefined}
          note={t ? `${pct(t.bounced, t.sent)} · pauses at 3%` : undefined}
        />
      </section>
      {/* On a phone, what needs the owner comes straight after the numbers. */}
      <div className="mb-5 md:hidden">
        <WaitingOnYou />
      </div>
      <div className="mb-5 grid grid-cols-1 gap-5 md:mb-6 md:gap-6 lg:grid-cols-3">
        <TodayCard />
        <LatestReplies />
      </div>
      <div className="mb-5 md:mb-6">
        <SentChart />
      </div>
      <div className="mb-5 grid grid-cols-1 gap-5 md:mb-6 md:gap-6 lg:grid-cols-2">
        <div className="hidden min-w-0 md:block">
          <WaitingOnYou />
        </div>
        <RunningCampaigns />
      </div>
      <ActivityLog />
    </>
  );
}

function ActivityLog() {
  const [limit, setLimit] = useState(10);
  const [filter, setFilter] = useState("");
  const audit = useQuery({ queryKey: ["audit", limit], queryFn: () => api<AuditRow[]>(`/audit?limit=${limit}`) });
  const needle = filter.trim().toLowerCase();
  const rows = (audit.data ?? []).filter((r) => !needle || `${r.action} ${actorLabel(r.actor)} ${detailText(r.detail)}`.toLowerCase().includes(needle));
  const full = limit > 10;
  // The short list folds runs of the same thing by the same actor into one line ("×4").
  const shown = full
    ? rows.map((row) => ({ row, times: 1 }))
    : rows.reduce<{ row: AuditRow; times: number }[]>((acc, row) => {
        const last = acc[acc.length - 1];
        if (last && last.row.action === row.action && last.row.actor === row.actor) last.times++;
        else acc.push({ row, times: 1 });
        return acc;
      }, []);

  return (
    <Card
      title="Activity"
      icon={<History />}
      description={full ? "Every decision the app and you made, newest first." : undefined}
      actions={
        full ? (
          <input type="search" aria-label="Filter the activity" className="h-10 w-full border px-3 text-sm md:h-8 md:w-56" placeholder="Filter: pause, suppression, send…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        ) : null
      }
    >
      {audit.isPending ? (
        <Loading />
      ) : shown.length > 0 ? (
        <ol className={cn("stagger -my-2 divide-y", !full && "max-md:[&>li:nth-child(n+6)]:hidden")}>
          {shown.map(({ row, times }) => {
            const [what, verb] = splitAction(row.action);
            return (
              <li key={row.id} className="relative grid gap-0.5 py-2.5 pl-6 before:absolute before:top-[1.05rem] before:left-1.5 before:size-2 before:rounded-full before:bg-brand/70 before:ring-4 before:ring-brand-soft">
                <div className="flex items-baseline justify-between gap-4">
                  <p className="min-w-0 truncate text-sm">
                    <span className="font-medium">{what}</span>
                    {verb ? <span className="text-foreground/80"> {verb}</span> : null}
                    {times > 1 ? <span className="font-semibold text-muted-foreground"> ×{times}</span> : null}
                    <span className="text-muted-foreground"> · {actorLabel(row.actor)}</span>
                  </p>
                  <time className="shrink-0 text-xs text-muted-foreground tabular-nums" dateTime={new Date(row.at).toISOString()} title={new Date(row.at).toLocaleString()}>
                    {relativeTime(row.at)}
                  </time>
                </div>
                {full && row.detail ? <p className="text-xs break-words text-muted-foreground">{detailText(row.detail)}</p> : null}
              </li>
            );
          })}
        </ol>
      ) : (
        <EmptyState icon={<History />} title={needle ? "Nothing matches" : "No activity yet"} />
      )}
      {audit.data && audit.data.length > 0 && (limit === 10 || (audit.data.length === limit && limit < 500)) ? (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setLimit(limit === 10 ? 100 : 500)}>
            {limit === 10 ? "Show the full log" : "Show more"}
            <ArrowRight aria-hidden />
          </Button>
        </div>
      ) : null}
    </Card>
  );
}

export function ComingPage({ title, phase, what }: { title: string; phase: number; what: string }) {
  return (
    <>
      <PageHeader title={title} />
      <EmptyState title={`Not built yet (phase ${phase})`}>{what}</EmptyState>
    </>
  );
}

type Waiting = { campaignId: string; name: string; state: string; n: number };

/** Emails that cannot go anywhere until the owner acts: approvals, blocked emails, unknown sends, unread replies. */
function WaitingOnYou() {
  const waiting = useQuery({ queryKey: ["waiting"], queryFn: () => api<Waiting[]>("/campaigns/waiting"), refetchInterval: 60_000 });
  const inbox = useQuery({ queryKey: ["inbox-counts"], queryFn: () => api<Record<string, { unread: number }>>("/inbox/counts") });
  const unread = inbox.data?.reply?.unread ?? 0;
  const rows = waiting.data ?? [];
  const label: Record<string, string> = { needs_approval: "waiting for approval", blocked: "blocked by the content check", unknown: "sent with no clear answer" };
  const tone: Record<string, "warn" | "bad" | "brand"> = { needs_approval: "brand", blocked: "bad", unknown: "warn" };
  return (
    <Card title="Waiting on you" icon={<CircleCheck />}>
      {rows.length === 0 && unread === 0 ? (
        <div className="flex items-center gap-3 rounded-xl bg-success/8 px-4 py-3 text-sm font-medium text-success">
          <CircleCheck className="size-5 animate-pop" aria-hidden />
          You're all caught up.
        </div>
      ) : (
        <ul className="-my-1.5 divide-y">
          {unread > 0 ? (
            <li>
              <Link to="/replies" className="flex items-center justify-between gap-3 py-2.5 text-sm hover:text-brand">
                <span>
                  {unread} unread {unread === 1 ? "reply" : "replies"}
                </span>
                <Badge tone="brand">Read</Badge>
              </Link>
            </li>
          ) : null}
          {rows.map((r) => (
            <li key={`${r.campaignId}-${r.state}`}>
              <Link to="/campaigns/$id" params={{ id: r.campaignId }} className="flex items-center justify-between gap-3 py-2.5 text-sm hover:text-brand">
                <span className="min-w-0 truncate">
                  <span className="font-medium">{r.name}</span>
                  <span className="text-muted-foreground">
                    {" "}
                    · {r.n} {r.n === 1 ? "email" : "emails"}
                  </span>
                </span>
                <Badge tone={tone[r.state] ?? "warn"}>{label[r.state] ?? r.state}</Badge>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function RunningCampaigns() {
  const list = useQuery({ queryKey: ["campaigns"], queryFn: () => api<CampaignSummary[]>("/campaigns") });
  const rows = (list.data ?? []).filter((c) => c.status === "active" || c.status === "paused").slice(0, 5);
  return (
    <Card
      title="Running campaigns"
      icon={<Rocket />}
      actions={
        <Link to="/campaigns" className="-my-3 -mr-2 inline-flex min-h-11 items-center px-2 text-sm font-semibold text-brand hover:underline md:my-0 md:mr-0 md:min-h-0 md:px-0">
          All campaigns
        </Link>
      }
    >
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{list.isPending ? "Loading…" : "No campaign is running."}</p>
      ) : (
        <ul className="-my-1.5 divide-y">
          {rows.map((c) => {
            const total = sum(c.leads);
            const done = total - (c.leads.active ?? 0) - (c.leads.paused ?? 0);
            return (
              <li key={c.id}>
                <Link to="/campaigns/$id" params={{ id: c.id }} className="group grid gap-2 py-3 text-sm transition-colors">
                  <span className="flex items-center justify-between gap-3">
                    <span className="truncate font-semibold transition-colors group-hover:text-brand">{c.name}</span>
                    <Badge tone={CAMPAIGN_TONE[c.status]} live={c.status === "active"}>
                      {CAMPAIGN_LABEL[c.status]}
                    </Badge>
                  </span>
                  <Progress value={done} max={total} />
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {(c.jobs.sent ?? 0).toLocaleString()} sent · {(c.leads.replied ?? 0).toLocaleString()} replied · {done} of {total} leads done
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

type Today = {
  timezone: string;
  sent: number;
  hellos: number;
  booked: number;
  waiting: number;
  replies: number;
  bounces: number;
  failed: number;
  inboxes: { id: string; address: string; status: string; dailyCap: number; sent: number; booked: number }[];
};

/** Today on the owner's clock: what went, what is still booked, what came back, and each inbox against its cap. */
function TodayCard() {
  const today = useQuery({ queryKey: ["today"], queryFn: () => api<Today>("/reports/today"), refetchInterval: 60_000 });
  const t = today.data;
  const planned = t ? t.sent + t.booked : 0;
  return (
    <Card
      className="lg:col-span-2"
      title="Today"
      icon={<CalendarClock />}
      description={t ? `Since midnight, ${t.timezone.replace(/_/g, " ")}. Updates every minute.` : undefined}
      actions={
        <Link to="/inboxes" className="-my-3 -mr-2 inline-flex min-h-11 items-center px-2 text-sm font-semibold text-brand hover:underline md:my-0 md:mr-0 md:min-h-0 md:px-0">
          Inboxes
        </Link>
      }
    >
      {!t ? (
        <Loading rows={2} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Figure label="Sent so far" value={t.sent} note={planned > 0 ? `${Math.round((t.sent / planned) * 100)}% of today's ${planned.toLocaleString()}` : "Nothing planned"} strong />
            <Figure label="Still booked" value={t.booked} note={t.waiting > 0 ? `${t.waiting} waiting for approval` : "before midnight"} />
            <Figure label="Replies" value={t.replies} note="came in today" />
            <Figure label="Bounces" value={t.bounces} note={t.failed > 0 ? `${t.failed} not sent` : t.hellos > 0 ? `${t.hellos} address-check hellos` : "of today's sends"} bad={t.bounces > 0} />
          </div>
          <Progress value={t.sent} max={Math.max(planned, 1)} />
          {t.inboxes.length > 0 ? (
            <div>
              <p className="flex items-center gap-2 text-[13px] font-semibold text-muted-foreground">
                <Inbox className="size-4" aria-hidden />
                By inbox ({t.inboxes.filter((b) => b.status === "active").length} on)
              </p>
              <ul className="mt-3 grid gap-x-6 gap-y-3 sm:grid-cols-2 2xl:grid-cols-3">
                {t.inboxes.map((b) => (
                  <li key={b.id} className={cn("grid gap-1", b.status !== "active" && "max-md:hidden")}>
                    <span className="flex items-baseline justify-between gap-2 text-[13px]">
                      <span className={cn("truncate", b.status !== "active" && "text-muted-foreground line-through")} title={b.status !== "active" ? `This inbox is ${b.status}` : undefined}>
                        {b.address}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                        {b.sent}
                        {b.booked ? ` + ${b.booked}` : ""} / {b.dailyCap}
                      </span>
                    </span>
                    <Meter value={b.sent} max={b.dailyCap} tone={b.status === "error" ? "bad" : b.status !== "active" ? "warn" : "brand"} />
                  </li>
                ))}
              </ul>
              {t.inboxes.some((b) => b.status !== "active") ? (
                <p className="mt-2 text-[13px] text-muted-foreground md:hidden">
                  {t.inboxes.filter((b) => b.status !== "active").length} switched off: {t.inboxes.filter((b) => b.status !== "active").map((b) => b.address.split("@")[0]).join(", ")}
                </p>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </Card>
  );
}

function Figure({ label, value, note, strong, bad }: { label: string; value: number; note?: string; strong?: boolean; bad?: boolean }) {
  return (
    <div className={cn("rounded-xl px-3.5 py-3", strong ? "bg-brand-soft" : "bg-background")}>
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className={cn("text-[26px] leading-tight font-extrabold tracking-tight tabular-nums", strong && "text-brand", bad && "text-destructive")}>
        <CountUp value={value} />
      </p>
      {note ? <p className="truncate text-xs md:text-[11px] text-muted-foreground">{note}</p> : null}
    </div>
  );
}

function LatestReplies() {
  const list = useQuery({
    queryKey: ["inbox", "conversations", "latest"],
    queryFn: () => api<{ conversations: Conversation[]; total: number }>("/inbox/conversations?view=replies&limit=6"),
    refetchInterval: 60_000,
  });
  const rows = list.data?.conversations ?? [];
  return (
    <Card
      title="Latest replies"
      icon={<MessagesSquare />}
      actions={
        <Link to="/replies" className="-my-3 -mr-2 inline-flex min-h-11 items-center px-2 text-sm font-semibold text-brand hover:underline md:my-0 md:mr-0 md:min-h-0 md:px-0">
          Open
        </Link>
      }
    >
      {list.isPending ? (
        <Loading rows={3} />
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No replies yet.</p>
      ) : (
        <ul className="-mx-2 -my-1 grid">
          {rows.map((r) => (
            <li key={r.fromAddress}>
              <Link to="/replies" search={{ open: r.id }} className="flex items-center gap-3 rounded-xl px-2 py-2 transition-colors hover:bg-accent">
                <span className="relative">
                  <Avatar name={r.name} email={r.fromAddress} size="sm" />
                  {r.unreadCount > 0 ? <span className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 border-card bg-brand" aria-label="Unread" /> : null}
                </span>
                <span className="grid min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className={cn("truncate text-[13px]", r.unreadCount > 0 ? "font-bold" : "font-semibold")}>{r.name || r.fromAddress}</span>
                    <span className="shrink-0 text-xs md:text-[11px] text-muted-foreground">{shortTime(Math.max(r.at, r.last.at))}</span>
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {r.category ? <span className="font-semibold text-foreground/70">{CATEGORY_LABEL[r.category] ?? r.category} · </span> : null}
                    {r.last.direction === "out" ? "You: " : ""}
                    {r.last.snippet.replace(/\s+/g, " ")}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

type DayGroup = { key: string; sent: number; replied: number; positive: number; bounced: number; clicked: number };

/** Campaign emails sent each day for two weeks, days with nothing sent included. */
function SentChart() {
  const report = useQuery({ queryKey: ["report", "all", 14], queryFn: () => api<{ byDay: DayGroup[]; timezone: string }>("/reports?days=14") });
  const byKey = new Map((report.data?.byDay ?? []).map((d) => [d.key, d]));
  const data = ownerDays(14, report.data?.timezone).map(({ key, label }) => {
    const g = byKey.get(key);
    return {
      key,
      label,
      value: g?.sent ?? 0,
      detail: g ? `${g.replied} replied · ${g.bounced} bounced${g.clicked ? ` · ${g.clicked} clicked` : ""}` : "nothing sent",
    };
  });
  const total = data.reduce((a, d) => a + d.value, 0);
  return (
    <Card
      title="Sent per day"
      icon={<ChartColumn />}
      description={report.data ? `${total.toLocaleString()} campaign emails in the last 14 days. Tap or point at a bar for that day's replies and bounces.` : undefined}
      actions={
        <Link to="/reports" className="-my-3 -mr-2 inline-flex min-h-11 items-center px-2 text-sm font-semibold text-brand hover:underline md:my-0 md:mr-0 md:min-h-0 md:px-0">
          Reports
        </Link>
      }
    >
      {report.isPending ? <Loading rows={1} /> : report.isError ? <Notice>Could not load the chart.</Notice> : <BarChart data={data} valueLabel="emails sent" />}
    </Card>
  );
}
