import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Plus, Search, Send } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Badge, Button, EmptyState, IconTile, Loading, Notice, PageHeader, Progress, Tabs } from "@/components/ui";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

const STATUS_FILTERS = ["all", "active", "paused", "draft", "finished"] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

export type CampaignSummary = {
  id: string;
  name: string;
  status: "draft" | "active" | "paused" | "finished" | "archived";
  statusReason: string | null;
  leads: Record<string, number>;
  jobs: Record<string, number>;
  positive?: number;
  bounced?: number;
};

export const CAMPAIGN_TONE = { draft: "neutral", active: "good", paused: "warn", finished: "brand", archived: "neutral" } as const;
export const CAMPAIGN_LABEL = { draft: "Draft", active: "Running", paused: "Paused", finished: "Finished", archived: "Archived" } as const;
const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
const rate = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "–");

export function CampaignsPage() {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const list = useQuery({ queryKey: ["campaigns"], queryFn: () => api<CampaignSummary[]>("/campaigns") });
  const create = useMutation({
    mutationFn: () => api<{ id: string }>("/campaigns", { method: "POST", body: { name: name.trim() } }),
    onSuccess: (r) => void navigate({ to: "/campaigns/$id", params: { id: r.id } }),
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not create the campaign."),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    if (name.trim()) create.mutate();
  }

  const [status, setStatus] = useState<StatusFilter>("all");
  const [search, setSearch] = useState("");
  const archived = list.data?.filter((c) => c.status === "archived").length ?? 0;
  const needle = search.trim().toLowerCase();
  const visible = list.data?.filter((c) => showArchived || c.status !== "archived") ?? [];
  const rows = visible.filter((c) => (status === "all" || c.status === status) && (!needle || c.name.toLowerCase().includes(needle)));
  const countOf = (k: StatusFilter) => (k === "all" ? visible.length : visible.filter((c) => c.status === k).length);

  return (
    <>
      <PageHeader
        title="Campaigns"
        description="A sequence of emails, the leads who get it and the inboxes that send it. Nothing is sent until you approve it."
        actions={
          <form onSubmit={submit} className="flex w-full items-center gap-2 md:w-auto">
            <input aria-label="New campaign name" className="h-11 min-w-0 flex-1 border px-3 text-sm md:h-9 md:w-60 md:flex-none" placeholder="New campaign name" required value={name} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" disabled={create.isPending || !name.trim()}>
              <Plus aria-hidden />
              Create
            </Button>
          </form>
        }
      />
      {list.isError ? <Notice>Could not load campaigns.</Notice> : null}
      {list.data && list.data.length === 0 ? (
        <EmptyState icon={<Send />} title="No campaigns yet">
          Give your first campaign a name above. You'll add the emails, leads and inboxes next.
        </EmptyState>
      ) : null}
      {list.isPending ? <Loading rows={2} /> : null}
      {list.data && list.data.length > 0 ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <Tabs
            label="Campaign status"
            className="mb-0 w-fit max-w-full"
            items={STATUS_FILTERS}
            value={status}
            onChange={setStatus}
            labelOf={(k) => (k === "all" ? "All" : CAMPAIGN_LABEL[k])}
            extra={(k) => {
              const n = countOf(k);
              return n ? <span className="rounded-full bg-muted px-1.5 text-[11px] leading-5 font-bold text-muted-foreground tabular-nums">{n}</span> : null;
            }}
          />
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <input type="search" aria-label="Search campaigns" className="h-10 w-full border pr-3 pl-9 text-sm" placeholder="Search campaigns" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
        </div>
      ) : null}
      {list.data && list.data.length > 0 && rows.length === 0 ? <p className="py-8 text-center text-sm text-muted-foreground">No campaign matches.</p> : null}
      {rows.length > 0 ? (
        <ul className="stagger grid gap-3">
          {rows.map((c, i) => {
            const waiting = (c.jobs.needs_approval ?? 0) + (c.jobs.blocked ?? 0) + (c.jobs.unknown ?? 0);
            const total = sum(c.leads);
            const done = total - (c.leads.active ?? 0) - (c.leads.paused ?? 0);
            const replied = c.leads.replied ?? 0;
            const sent = c.jobs.sent ?? 0;
            return (
              <li key={c.id}>
                <Link
                  to="/campaigns/$id"
                  params={{ id: c.id }}
                  className="group grid items-center gap-4 rounded-2xl border bg-card p-4 shadow-sm transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5 hover:border-brand/30 hover:shadow-md sm:grid-cols-[minmax(0,1fr)_10rem_4.5rem_6rem] sm:px-5 lg:grid-cols-[minmax(0,1fr)_11rem_4.5rem_6rem_6rem_5.5rem_7rem]"
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <IconTile tone={(["brand", "violet", "teal", "pink"] as const)[i % 4]}>
                      <Send />
                    </IconTile>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-bold transition-colors group-hover:text-brand">{c.name}</span>
                      <span className="block text-xs text-muted-foreground">
                        {total.toLocaleString()} {total === 1 ? "lead" : "leads"}
                        {waiting > 0 ? <span className="font-semibold text-warning"> · {waiting} waiting on you</span> : null}
                      </span>
                    </span>
                    <span className="shrink-0 sm:hidden">
                      <Badge tone={CAMPAIGN_TONE[c.status]} live={c.status === "active"}>
                        {CAMPAIGN_LABEL[c.status]}
                      </Badge>
                    </span>
                  </span>
                  <span className="grid gap-1.5">
                    <Progress value={done} max={total} />
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {done.toLocaleString()} of {total.toLocaleString()} done
                    </span>
                  </span>
                  <span className="grid grid-cols-4 gap-2 text-center sm:hidden">
                    {(
                      [
                        ["Sent", sent, ""],
                        ["Replied", replied, rate(replied, sent)],
                        ["Positive", c.positive ?? 0, rate(c.positive ?? 0, sent)],
                        ["Bounced", c.bounced ?? 0, rate(c.bounced ?? 0, sent)],
                      ] as [string, number, string][]
                    ).map(([label, n, r]) => (
                      <span key={label} className="grid rounded-lg bg-muted/60 py-1.5">
                        <span className="text-[15px] font-bold tabular-nums">{n.toLocaleString()}</span>
                        <span className="text-[12px] text-muted-foreground">{label}</span>
                        {r && sent > 0 ? <span className="text-[11px] text-muted-foreground">{r}</span> : null}
                      </span>
                    ))}
                  </span>
                  <span className="hidden sm:grid">
                    <Metric label="Sent" value={sent.toLocaleString()} />
                  </span>
                  <span className="hidden sm:grid">
                    <Metric label="Replied" value={replied.toLocaleString()} note={rate(replied, sent)} />
                  </span>
                  <span className="hidden lg:grid">
                    <Metric label="Positive" value={(c.positive ?? 0).toLocaleString()} note={rate(c.positive ?? 0, sent)} tone={(c.positive ?? 0) > 0 ? "good" : undefined} />
                  </span>
                  <span className="hidden lg:grid">
                    <Metric label="Bounced" value={(c.bounced ?? 0).toLocaleString()} note={rate(c.bounced ?? 0, sent)} tone={sent >= 20 && (c.bounced ?? 0) / sent >= 0.03 ? "bad" : undefined} />
                  </span>
                  <span className="hidden sm:col-span-4 sm:block lg:col-span-1 lg:text-right">
                    <Badge tone={CAMPAIGN_TONE[c.status]} live={c.status === "active"}>
                      {CAMPAIGN_LABEL[c.status]}
                    </Badge>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : null}
      {archived > 0 ? (
        <Button variant="ghost" size="sm" className="mt-3" onClick={() => setShowArchived(!showArchived)}>
          {showArchived ? "Hide archived campaigns" : `Show archived campaigns (${archived})`}
        </Button>
      ) : null}
    </>
  );
}

function Metric({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: "good" | "bad" }) {
  return (
    <span className="grid text-sm sm:text-right">
      <span className="text-[11px] font-bold tracking-wider text-muted-foreground uppercase">{label}</span>
      <span className={cn("font-bold tabular-nums", tone === "good" && "text-success", tone === "bad" && "text-destructive")}>
        {value}
        {note ? <span className="ml-1 text-xs font-medium text-muted-foreground">{note}</span> : null}
      </span>
    </span>
  );
}
