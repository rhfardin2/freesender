import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Archive, ChevronLeft, ChevronRight, Clock, Copy, Ellipsis, Download, FlaskConical, Mail, MailX, Pause, Play, Plus, Reply, Send, Trash2, UserMinus, Users } from "lucide-react";
import { Badge, Button, Card, Drawer, Field, IconTile, LinkButton, LinkedText, Loading, Menu, Notice, Stat, StatStrip, Tabs, buttonClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ZONES } from "@/lib/days";
import { useUnsavedGuard } from "@/lib/unsaved";
import { CAMPAIGN_LABEL, CAMPAIGN_TONE } from "./campaigns";
import { scoreSequence } from "../../core/content/score";
import { ReportView } from "./reports";
import { TriggersCard } from "./settings-platform";

type Schedule = { start: string; end: string; days: number[]; timezoneMode: "recipient" | "fixed"; timezone: string; skipUsHolidays: boolean };
type Variant = { label: string; subject: string; body: string; weight: number; active: boolean };
type Step = { delayDays: number; threadMode: "reply" | "new"; noLink: boolean; variants: Variant[] };
type Campaign = {
  id: string;
  name: string;
  status: keyof typeof CAMPAIGN_LABEL;
  statusReason: string | null;
  approvalMode: "every_wave" | "once";
  schedule: Schedule;
  dailyNewLeads: number;
  stopOnReply: "lead" | "domain";
  trackOpens: boolean;
  trackClicks: boolean;
  /** ISO time; nothing is prepared before it. */
  startAt: string | null;
};
type Detail = { campaign: Campaign; steps: Step[]; mailboxIds: string[]; stats: { leads: Record<string, number>; jobs: Record<string, number>; delivery: Record<string, number> }; tags: string[] };
type Issue = { code: string; message: string };
type Job = { id: string; state: string; stepIndex: number; scheduledAt: number; waveDate: string; toAddress: string; subject: string; bodyText: string; guard: { blocks: Issue[]; warnings: Issue[] } | null; error: string | null; mailbox: string; updatedAt: string };
type Inbox = { id: string; address: string; status: string };

const TABS = ["Review", "Sequence", "Leads", "Results", "Setup"] as const;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const msg = (err: unknown) => (err instanceof Error ? err.message : "Something went wrong.");

export function CampaignPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<(typeof TABS)[number]>("Review");
  const [problems, setProblems] = useState<string[]>([]);
  const detail = useQuery({ queryKey: ["campaign", id], queryFn: () => api<Detail>(`/campaigns/${id}`) });
  const refresh = async () => {
    // Whatever was missing may be fixed now; the list comes back on the next failed start.
    setProblems([]);
    await queryClient.invalidateQueries({ queryKey: ["campaign", id] });
    await queryClient.invalidateQueries({ queryKey: ["campaign-queue", id] });
    await queryClient.invalidateQueries({ queryKey: ["campaigns"] });
  };

  const start = useMutation({
    mutationFn: () => api<{ planned: number; blocked: number }>(`/campaigns/${id}/start`, { method: "POST" }),
    onSuccess: async (r) => {
      setProblems([]);
      toast.success(`Campaign running. ${r.planned} emails are in the review queue${r.blocked ? `, ${r.blocked} need fixing` : ""}.`);
      setTab("Review");
      await refresh();
    },
    onError: (err) => setProblems(err instanceof ApiError && err.problems.length > 0 ? err.problems : [msg(err)]),
  });
  const pause = useMutation({ mutationFn: () => api(`/campaigns/${id}/pause`, { method: "POST" }), onSuccess: refresh, onError: (err) => toast.error(msg(err)) });
  const navigate = useNavigate();
  const duplicate = useMutation({
    mutationFn: () => api<{ id: string }>(`/campaigns/${id}/duplicate`, { method: "POST" }),
    onSuccess: async (r) => {
      toast.success("Copied as a new draft, without leads.");
      await queryClient.invalidateQueries({ queryKey: ["campaigns"] });
      await navigate({ to: "/campaigns/$id", params: { id: r.id } });
    },
    onError: (err) => toast.error(msg(err)),
  });
  const archive = useMutation({
    mutationFn: () => api<{ cancelled: number; stopped: number }>(`/campaigns/${id}/archive`, { method: "POST" }),
    onSuccess: async (r) => {
      toast.success(`Archived. ${r.cancelled} queued emails cancelled, ${r.stopped} leads stopped.`);
      await refresh();
    },
    onError: (err) => toast.error(msg(err)),
  });

  if (detail.isError) return <Notice>Could not load this campaign.</Notice>;
  if (!detail.data) return <Loading />;
  const { campaign, stats } = detail.data;
  const leadTotal = Object.values(stats.leads).reduce((a, b) => a + b, 0);
  const waiting = (stats.jobs.needs_approval ?? 0) + (stats.jobs.blocked ?? 0) + (stats.jobs.unknown ?? 0);

  return (
    <>
      <Link to="/campaigns" className="-ml-2 mb-1 inline-flex min-h-11 items-center gap-0.5 rounded-lg pr-3 pl-1 text-[15px] font-medium text-brand active:bg-accent md:hidden">
        <ChevronLeft className="size-5" aria-hidden />
        Campaigns
      </Link>
      <nav aria-label="Breadcrumb" className="mb-3 hidden items-center gap-1 text-sm text-muted-foreground md:flex">
        <Link to="/campaigns" className="hover:text-foreground">
          Campaigns
        </Link>
        <ChevronRight className="size-3.5" aria-hidden />
        <span className="truncate text-foreground">{campaign.name}</span>
      </nav>
      <header className="mb-4 flex animate-fade-up flex-wrap items-start justify-between gap-3 md:mb-6 md:gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-[22px] leading-tight font-extrabold tracking-tight md:text-[26px]">{campaign.name}</h1>
            <Badge tone={CAMPAIGN_TONE[campaign.status]} live={campaign.status === "active"}>
              {CAMPAIGN_LABEL[campaign.status]}
            </Badge>
          </div>
          {campaign.statusReason && campaign.status !== "active" ? <p className="mt-1.5 text-sm text-muted-foreground">{campaign.statusReason}</p> : null}
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 md:w-auto">
          <Button variant="ghost" className="max-md:hidden" onClick={() => duplicate.mutate()} disabled={duplicate.isPending}>
            <Copy aria-hidden />
            Duplicate
          </Button>
          {campaign.status !== "active" && campaign.status !== "archived" ? (
            <Button
              variant="ghost"
              className="max-md:hidden"
              onClick={() => {
                if (window.confirm("Archive this campaign? Its queued emails are cancelled and its leads stopped. This cannot be undone.")) archive.mutate();
              }}
              disabled={archive.isPending}
            >
              <Archive aria-hidden />
              Archive
            </Button>
          ) : null}
          {campaign.status === "active" ? (
            <Button variant="outline" className="max-md:flex-1" onClick={() => pause.mutate()} disabled={pause.isPending}>
              <Pause aria-hidden />
              Pause
            </Button>
          ) : campaign.status === "draft" || campaign.status === "paused" ? (
            <Button className="max-md:flex-1" onClick={() => start.mutate()} disabled={start.isPending}>
              <Play aria-hidden />
              {campaign.status === "paused" ? "Resume" : "Start campaign"}
            </Button>
          ) : null}
          <Menu
            label="More campaign actions"
            className="md:hidden"
            triggerClassName={cn(buttonClass("outline"), "w-11 px-0")}
            trigger={<Ellipsis aria-hidden />}
            items={[
              { label: "Duplicate", icon: <Copy />, onSelect: () => duplicate.mutate(), disabled: duplicate.isPending },
              ...(campaign.status !== "active" && campaign.status !== "archived"
                ? [
                    {
                      label: "Archive",
                      icon: <Archive />,
                      tone: "danger" as const,
                      disabled: archive.isPending,
                      onSelect: () => {
                        if (window.confirm("Archive this campaign? Its queued emails are cancelled and its leads stopped. This cannot be undone.")) archive.mutate();
                      },
                    },
                  ]
                : []),
            ]}
          />
        </div>
      </header>
      <StatStrip
        label="Totals"
        className={cn("mb-5", tab !== "Review" && "hidden")}
        items={[
          { label: "Leads", value: leadTotal.toLocaleString() },
          { label: "Sent", value: (stats.jobs.sent ?? 0).toLocaleString() },
          { label: "Replied", value: (stats.leads.replied ?? 0).toLocaleString(), tone: (stats.leads.replied ?? 0) > 0 ? "good" : undefined },
          { label: "Bounced", value: (stats.leads.bounced ?? 0).toLocaleString(), tone: (stats.leads.bounced ?? 0) > 0 ? "warn" : undefined },
          { label: "Opted out", value: (stats.leads.unsubscribed ?? 0).toLocaleString() },
        ]}
      />
      <section aria-label="Totals" className="stagger mb-6 hidden gap-3 md:grid md:grid-cols-3 lg:grid-cols-5">
        <Stat label="Leads" value={leadTotal.toLocaleString()} icon={<Users />} iconTone="brand" />
        <Stat label="Sent" value={(stats.jobs.sent ?? 0).toLocaleString()} icon={<Send />} iconTone="violet" />
        <Stat label="Replied" value={(stats.leads.replied ?? 0).toLocaleString()} tone={(stats.leads.replied ?? 0) > 0 ? "good" : undefined} icon={<Reply />} iconTone="good" />
        <Stat label="Bounced" value={(stats.leads.bounced ?? 0).toLocaleString()} tone={(stats.leads.bounced ?? 0) > 0 ? "warn" : undefined} icon={<MailX />} iconTone="warn" />
        <Stat label="Opted out" value={(stats.leads.unsubscribed ?? 0).toLocaleString()} icon={<UserMinus />} iconTone="pink" />
      </section>
      {problems.length > 0 ? (
        <div role="alert" className="mb-4 rounded-lg border border-destructive/25 bg-destructive/6 px-3.5 py-2.5 text-destructive text-sm">
          <p className="font-medium text-destructive">Not ready to start:</p>
          <ul className="mt-1 list-disc pl-5">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* On a phone the tab row stays under the top bar while the page scrolls. */}
      <div className="mb-5 max-md:sticky max-md:top-[calc(3.5rem+env(safe-area-inset-top))] max-md:z-20 max-md:-mx-4 max-md:bg-background/95 max-md:px-4 max-md:py-2 max-md:backdrop-blur md:mb-6">
      <Tabs
        label="Campaign sections"
        items={TABS}
        value={tab}
        onChange={(t) => {
          // Sequence and Setup show an unsaved-changes bar; switching tabs would throw those edits away.
          if (t !== tab && document.querySelector("[data-unsaved]") && !window.confirm("You have unsaved changes. Leave this tab without saving them?")) return;
          setTab(t);
        }}
        extra={(t) =>
          t === "Review" && waiting > 0 ? <span className="animate-pop rounded-full bg-brand px-1.5 text-[11px] leading-5 font-bold text-brand-foreground tabular-nums">{waiting}</span> : null
        }
        className="mb-0 w-fit max-w-full md:mb-0"
      />
      </div>

      <div key={tab} className="animate-fade-up">
      {tab === "Review" ? <ReviewTab id={id} campaign={campaign} onChange={refresh} /> : null}
      {tab === "Sequence" ? <SequenceTab id={id} steps={detail.data.steps} tags={detail.data.tags} onSaved={refresh} /> : null}
      {tab === "Leads" ? <LeadsTab id={id} stats={stats.leads} onChange={refresh} /> : null}
      {tab === "Results" ? <ReportView campaignId={id} /> : null}
      {tab === "Setup" ? <SetupTab id={id} campaign={campaign} mailboxIds={detail.data.mailboxIds} onSaved={refresh} /> : null}
      </div>
    </>
  );
}

// --- Review ------------------------------------------------------------------

function ReviewTab({ id, campaign, onChange }: { id: string; campaign: Campaign; onChange: () => Promise<void> }) {
  // Waiting emails and already-approved ones load apart, so a long approved list can never push waiting ones off the page.
  const queue = useQuery({ queryKey: ["campaign-queue", id], queryFn: () => api<Job[]>(`/campaigns/${id}/queue?states=needs_approval,blocked,unknown&limit=500`) });
  const scheduledQ = useQuery({ queryKey: ["campaign-queue", id, "scheduled"], queryFn: () => api<Job[]>(`/campaigns/${id}/queue?states=scheduled&limit=100`) });
  const approve = useMutation({
    // Only the emails on screen, as they were when this list was loaded: seenAt is the newest change the
    // server reported for them (its clock, not this browser's), and ids go 90 at a time.
    mutationFn: async (jobs: Job[]) => {
      const seenAt = Math.max(...jobs.map((j) => Date.parse(j.updatedAt)));
      let approved = 0;
      for (let i = 0; i < jobs.length; i += 90) {
        const r = await api<{ approved: number }>(`/campaigns/${id}/approve`, { method: "POST", body: { jobIds: jobs.slice(i, i + 90).map((j) => j.id), seenAt } });
        approved += r.approved;
      }
      return { approved };
    },
    onSuccess: async (r) => {
      toast.success(`${r.approved} email${r.approved === 1 ? "" : "s"} approved. They go out at their scheduled times.`);
      await onChange();
    },
    onError: (err) => toast.error(msg(err)),
  });
  const plan = useMutation({
    mutationFn: () => api<{ planned: number; blocked: number; note: string | null }>(`/campaigns/${id}/plan`, { method: "POST" }),
    onSuccess: async (r) => {
      if (r.planned + r.blocked > 0) toast.success(`${r.planned + r.blocked} email${r.planned + r.blocked === 1 ? "" : "s"} prepared.`);
      else toast.info(r.note ?? "Nothing new to prepare right now.");
      await onChange();
    },
    onError: (err) => toast.error(msg(err)),
  });

  if (!queue.data) return <Loading />;
  const by = (state: string) => (state === "scheduled" ? (scheduledQ.data ?? []) : queue.data).filter((j) => j.state === state);
  const waiting = by("needs_approval");
  const waves = [...new Set(waiting.map((j) => j.waveDate))].sort();

  return (
    <div className="grid gap-6">
      {campaign.status !== "active" ? <Notice tone="info">This campaign is not running, so no new emails are being prepared.</Notice> : null}
      {by("unknown").length > 0 ? (
        <Card title="Did these arrive?" description="The mail provider gave no clear answer for these sends, so the app did not try again. Check your Sent folder or the provider's log, then say what happened.">
          {by("unknown").map((job) => (
            <JobRow key={job.id} job={job} onChange={onChange} mode="unknown" />
          ))}
        </Card>
      ) : null}
      {by("blocked").length > 0 ? (
        <Card title="Needs fixing" description="The content check stopped these. Fix the lead or the email, and they move to the approval list.">
          {by("blocked").map((job) => (
            <JobRow key={job.id} job={job} onChange={onChange} mode="blocked" />
          ))}
        </Card>
      ) : null}
      <Card
        title={`Waiting for your approval (${waiting.length})`}
        description={campaign.approvalMode === "once" ? "This campaign is set to send without a per-day approval." : "Read them, then approve. Nothing here is sent until you do."}
      >
        {waiting.length === 0 ? <p className="text-sm text-muted-foreground">Nothing is waiting. New emails appear here about a day before they are due.</p> : null}
        {queue.data.length >= 500 ? <Notice tone="info">Showing the first 500. Approve these, and the rest load next.</Notice> : null}
        {waves.map((wave) => {
          const jobs = waiting.filter((j) => j.waveDate === wave);
          return (
            <section key={wave} className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">
                  {new Date(`${wave}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })} · {jobs.length} email{jobs.length === 1 ? "" : "s"}
                </h3>
                <Button onClick={() => approve.mutate(jobs)} disabled={approve.isPending}>
                  Approve these {jobs.length}
                </Button>
              </div>
              {jobs.map((job) => (
                <JobRow key={job.id} job={job} onChange={onChange} mode="waiting" />
              ))}
            </section>
          );
        })}
        <div>
          <Button variant="outline" onClick={() => plan.mutate()} disabled={plan.isPending || campaign.status !== "active"}>
            {plan.isPending ? "Preparing…" : "Prepare upcoming emails now"}
          </Button>
        </div>
      </Card>
      {by("scheduled").length > 0 ? (
        <Card title={`Approved and scheduled (${by("scheduled").length})`}>
          {by("scheduled").map((job) => (
            <JobRow key={job.id} job={job} onChange={onChange} mode="scheduled" />
          ))}
        </Card>
      ) : null}
    </div>
  );
}

function JobRow({ job, onChange, mode }: { job: Job; onChange: () => Promise<void>; mode: "waiting" | "blocked" | "unknown" | "scheduled" }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [subject, setSubject] = useState(job.subject);
  const [body, setBody] = useState(job.bodyText);
  // A rebuild or another tab can change the email; show the new text unless it is being edited.
  useEffect(() => {
    if (editing) return;
    setSubject(job.subject);
    setBody(job.bodyText);
  }, [job.subject, job.bodyText, editing]);
  const act = useMutation({
    mutationFn: (req: { path: string; method?: string; body?: unknown }) => api(`/jobs/${job.id}${req.path}`, { method: req.method ?? "POST", body: req.body }),
    onSuccess: async () => {
      setEditing(false);
      setOpen(false);
      await onChange();
    },
    onError: (err) => toast.error(msg(err)),
  });
  const issues = [...(job.guard?.blocks ?? []).map((i) => ({ ...i, block: true })), ...(job.guard?.warnings ?? []).map((i) => ({ ...i, block: false }))];
  const when = new Date(job.scheduledAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const close = () => {
    setOpen(false);
    setEditing(false);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="group flex w-full items-center gap-3 rounded-xl border bg-card p-3 text-left text-sm transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-px hover:border-brand/30 hover:shadow-md"
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-gradient-to-br from-brand-soft to-violet/15 text-[13px] font-bold text-brand uppercase" aria-hidden>
          {job.toAddress.slice(0, 1)}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-semibold">{job.toAddress}</span>
          <span className="block truncate text-muted-foreground">{job.subject || "(no subject)"}</span>
          {issues.length > 0 ? (
            <span className={cn("mt-1 block truncate text-[13px] font-medium", issues.some((i) => i.block) ? "text-destructive" : "text-warning")}>
              {issues.some((i) => i.block) ? "Blocked: " : "Check: "}
              {issues[0]!.message}
            </span>
          ) : null}
        </span>
        <span className="hidden shrink-0 text-right text-[13px] text-muted-foreground sm:block">
          <span className="block font-semibold text-foreground">Email {job.stepIndex + 1}</span>
          <span className="block">{when}</span>
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-0.5 group-hover:text-brand" aria-hidden />
      </button>
      <Drawer
        open={open}
        onClose={close}
        title={job.toAddress}
        subtitle={`Email ${job.stepIndex + 1} · ${when} · from ${job.mailbox}`}
        footer={
          editing ? (
            <>
              <Button onClick={() => act.mutate({ path: "", method: "PATCH", body: { subject, bodyText: body } })} disabled={act.isPending}>
                Save this email
              </Button>
              <Button variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </>
          ) : mode === "unknown" ? (
            <>
              <Button variant="outline" onClick={() => act.mutate({ path: "/resolve", body: { outcome: "sent" } })} disabled={act.isPending}>
                It arrived
              </Button>
              <Button variant="outline" onClick={() => act.mutate({ path: "/resolve", body: { outcome: "not_sent" } })} disabled={act.isPending}>
                It did not arrive (queue it again)
              </Button>
            </>
          ) : (
            <>
              {mode !== "scheduled" ? (
                <Button variant="outline" onClick={() => setEditing(true)}>
                  Edit this email
                </Button>
              ) : null}
              {mode === "blocked" ? (
                <Button variant="outline" onClick={() => act.mutate({ path: "/rerender" })} disabled={act.isPending}>
                  Build it again from the template
                </Button>
              ) : null}
              <Button variant="ghost" className="ml-auto" onClick={() => act.mutate({ path: "/cancel" })} disabled={act.isPending}>
                <Trash2 aria-hidden />
                Don't send this one
              </Button>
            </>
          )
        }
      >
        <div className="grid gap-4 text-sm">
          {issues.length > 0 ? (
            <ul className="grid gap-1.5">
              {issues.map((i) => (
                <li key={i.code} className={cn("rounded-xl px-3 py-2", i.block ? "bg-destructive/8 text-destructive" : "bg-warning/10 text-warning")}>
                  <span className="font-semibold">{i.block ? "Blocked: " : "Check: "}</span>
                  {i.message}
                </li>
              ))}
            </ul>
          ) : null}
          {job.error && mode === "unknown" ? <Notice tone="warn">{job.error}</Notice> : null}
          {editing ? (
            <div className="grid animate-fade-in gap-3">
              <Field label="Subject" value={subject} onChange={(e) => setSubject(e.target.value)} />
              <label className="grid gap-1.5">
                <span className="text-[13px] font-semibold">Email</span>
                <textarea className="min-h-80 border px-3 py-2 text-sm" value={body} onChange={(e) => setBody(e.target.value)} />
              </label>
            </div>
          ) : (
            <EmailPreview from={job.mailbox} to={job.toAddress} subject={job.subject} body={job.bodyText} />
          )}
        </div>
      </Drawer>
    </>
  );
}

/** An email laid out the way the person will see it in their inbox. */
function EmailPreview({ from, to, subject, body }: { from: string; to: string; subject: string; body: string }) {
  return (
    <article className="animate-fade-in overflow-hidden rounded-2xl border bg-card shadow-sm">
      <div className="grid gap-1 border-b bg-background/70 px-4 py-3 text-[13px]">
        <p className="text-muted-foreground">
          <span className="inline-block w-12 font-semibold text-foreground">From</span>
          {from}
        </p>
        <p className="text-muted-foreground">
          <span className="inline-block w-12 font-semibold text-foreground">To</span>
          {to}
        </p>
        <p className="mt-1 text-[15px] font-bold text-foreground">{subject || "(no subject)"}</p>
      </div>
      <pre className="px-4 py-4 font-sans text-sm leading-relaxed break-words whitespace-pre-wrap"><LinkedText text={body} /></pre>
    </article>
  );
}

// --- Sequence ----------------------------------------------------------------

const COMMON_TAGS = ["first_name", "company", "sender_name"];

function SequenceTab({ id, steps: saved, tags, onSaved }: { id: string; steps: Step[]; tags: string[]; onSaved: () => Promise<void> }) {
  const [steps, setSteps] = useState<Step[]>(saved);
  const [selected, setSelected] = useState(0);
  const [variantIndex, setVariantIndex] = useState(0);
  const [previewOffset, setPreviewOffset] = useState(0);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const subjectRef = useRef<HTMLInputElement>(null);
  const lastFocus = useRef<"subject" | "body">("body");
  const touched = useRef(new Set<"subject" | "body">());
  const dirty = JSON.stringify(steps.map(clean)) !== JSON.stringify(saved.map(clean));
  useUnsavedGuard(dirty);
  const stepIndex = Math.min(selected, steps.length - 1);
  const step = steps[stepIndex]!;
  const vIndex = Math.min(variantIndex, step.variants.length - 1);
  const variant = step.variants[vIndex]!;
  // The preview shows what is saved; past the saved steps there is nothing to preview yet.
  const previewStep = Math.min(stepIndex, saved.length - 1);

  const save = useMutation({
    mutationFn: () => api(`/campaigns/${id}/sequence`, { method: "PUT", body: { steps: steps.map(clean) } }),
    onSuccess: async () => {
      toast.success("Sequence saved");
      await onSaved();
      await preview.refetch();
    },
    onError: (err) => toast.error(msg(err)),
  });
  const preview = useQuery({
    queryKey: ["campaign-preview", id, previewStep, previewOffset],
    queryFn: () => api<{ lead: { id: string; email: string }; from: string; subject: string; body: string; guard: { blocks: Issue[]; warnings: Issue[] } }>(`/campaigns/${id}/preview?step=${previewStep}&offset=${previewOffset}`),
    retry: false,
  });

  const [testTo, setTestTo] = useState(() => {
    try {
      return localStorage.getItem("test-send-to") ?? "";
    } catch {
      return "";
    }
  });
  const testSend = useMutation({
    mutationFn: () => api<{ dryRun: boolean; from: string }>(`/campaigns/${id}/test-send`, { method: "POST", body: { to: testTo, step: previewStep, leadId: preview.data?.lead.id } }),
    onSuccess: (r) => {
      try {
        localStorage.setItem("test-send-to", testTo);
      } catch {
        /* private mode */
      }
      toast.success(r.dryRun ? `Dry run from ${r.from}: recorded, nothing was sent.` : `Test sent from ${r.from}.`);
    },
    onError: (err) => toast.error(msg(err)),
  });

  const patchStep = (i: number, patch: Partial<Step>) => setSteps(steps.map((s, n) => (n === i ? { ...s, ...patch } : s)));
  const patchVariant = (v: number, patch: Partial<Variant>) => patchStep(stepIndex, { variants: step.variants.map((x, n) => (n === v ? { ...x, ...patch } : x)) });
  const choose = (i: number) => {
    setSelected(i);
    pickVariant(0);
  };
  function pickVariant(n: number) {
    setVariantIndex(n);
    touched.current.clear();
  }
  /** Puts a merge tag where the cursor was, in the subject or the email. */
  const insertTag = (tag: string) => {
    const text = `{{${tag}}}`;
    const target = lastFocus.current === "subject" && subjectRef.current ? subjectRef.current : bodyRef.current;
    const field = lastFocus.current === "subject" && subjectRef.current ? "subject" : "body";
    const current = variant[field];
    // Before the box has been clicked, the cursor sits at the start; add the tag at the end instead.
    const placed = target && touched.current.has(field);
    const at = placed ? target.selectionStart ?? current.length : current.length;
    const end = placed ? target.selectionEnd ?? at : at;
    patchVariant(vIndex, { [field]: current.slice(0, at) + text + current.slice(end) });
    requestAnimationFrame(() => {
      target?.focus();
      target?.setSelectionRange(at + text.length, at + text.length);
    });
  };
  // Day each email goes out, counting the first as day 1.
  const dayOf = (i: number) => 1 + steps.slice(1, i + 1).reduce((a, s) => a + s.delayDays, 0);
  const allTags = [...new Set([...COMMON_TAGS, ...tags])];

  return (
    <div className="grid gap-6 lg:grid-cols-[17rem_1fr] lg:items-start">
      {/* The steps, as a timeline. */}
      <aside className="min-w-0 lg:sticky lg:top-6">
        <ScoreChip steps={steps} />
        <ol className="grid">
          {steps.map((s, i) => {
            const first = s.variants[0];
            const line = i === 0 || s.threadMode === "new" ? first?.subject || "No subject yet" : "Reply in the same thread";
            return (
              <li key={i} className="grid min-w-0 animate-fade-up" style={{ animationDelay: `${i * 50}ms` }}>
                {i > 0 ? (
                  <div className="flex items-center gap-2 py-1.5 pl-[1.35rem]">
                    <span className="h-7 border-l-2 border-dashed border-input" aria-hidden />
                    <span className="inline-flex items-center gap-1 rounded-full border bg-card px-2.5 py-0.5 text-xs font-semibold text-muted-foreground shadow-xs">
                      <Clock className="size-3" aria-hidden />
                      Wait {s.delayDays} day{s.delayDays === 1 ? "" : "s"}
                    </span>
                  </div>
                ) : null}
                <button
                  type="button"
                  onClick={() => choose(i)}
                  aria-current={i === stepIndex ? "step" : undefined}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-3 rounded-2xl border bg-card p-3 text-left shadow-xs transition-[border-color,box-shadow,transform] duration-200",
                    i === stepIndex ? "border-brand shadow-[0_0_0_4px_rgb(59_99_246/0.12)]" : "hover:-translate-y-px hover:border-brand/30 hover:shadow-md",
                  )}
                >
                  <IconTile tone={i === 0 ? "brand" : "violet"}>{i === 0 ? <Mail /> : <Reply />}</IconTile>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="text-sm font-bold">{i === 0 ? "Email 1" : `Follow-up ${i}`}</span>
                      {s.variants.length > 1 ? <span className="rounded-full bg-pink/12 px-1.5 text-[10px] leading-4 font-bold text-pink">A/B</span> : null}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      Day {dayOf(i)} · {line}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        {steps.length < 12 ? (
          <button
            type="button"
            onClick={() => {
              setSteps([...steps, { delayDays: 3, threadMode: "reply", noLink: false, variants: [{ label: "A", subject: "", body: "", weight: 1, active: true }] }]);
              choose(steps.length);
            }}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-input py-3 text-sm font-semibold text-muted-foreground transition-colors duration-200 hover:border-brand/50 hover:bg-brand-soft/50 hover:text-brand"
          >
            <Plus className="size-4" aria-hidden />
            Add a follow-up
          </button>
        ) : null}
        <div className="hidden lg:block">
          <SequenceTips steps={steps} />
        </div>
      </aside>

      {/* The chosen step. */}
      <div key={stepIndex} className="grid min-w-0 animate-fade-up gap-5 md:gap-6">
        <section className="rounded-2xl border bg-card shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3.5 md:px-5 md:py-4">
            <div className="flex items-center gap-3">
              <IconTile tone={stepIndex === 0 ? "brand" : "violet"}>{stepIndex === 0 ? <Mail /> : <Reply />}</IconTile>
              <div>
                <h2 className="text-[15px] font-bold">{stepIndex === 0 ? "Email 1" : `Follow-up ${stepIndex}`}</h2>
                <p className="text-[13px] text-muted-foreground">
                  {stepIndex === 0 ? "Starts a new thread." : `Goes out ${step.delayDays} day${step.delayDays === 1 ? "" : "s"} after the email before, on day ${dayOf(stepIndex)}.`}
                </p>
              </div>
            </div>
            {stepIndex > 0 && stepIndex === steps.length - 1 ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSteps(steps.slice(0, -1));
                  choose(stepIndex - 1);
                }}
              >
                <Trash2 aria-hidden />
                Remove
              </Button>
            ) : null}
          </div>

          <div className="grid gap-5 p-4 md:p-5">
            {stepIndex > 0 ? (
              <div className="grid gap-4 rounded-xl bg-background p-4 sm:grid-cols-3">
                <Field label="Days after the previous email" type="number" min={1} max={90} value={step.delayDays} onChange={(e) => patchStep(stepIndex, { delayDays: Number(e.target.value) })} />
                <div className="grid content-start gap-1.5">
                  <label htmlFor={`thread-${stepIndex}`} className="text-[13px] font-semibold">
                    Thread
                  </label>
                  <select id={`thread-${stepIndex}`} className="h-11 border px-3 text-sm md:h-10" value={step.threadMode} onChange={(e) => patchStep(stepIndex, { threadMode: e.target.value as Step["threadMode"] })}>
                    <option value="reply">Reply in the same thread</option>
                    <option value="new">Start a new thread</option>
                  </select>
                </div>
                <label className="flex items-center gap-2 self-end pb-2.5 text-sm font-medium">
                  <input type="checkbox" checked={step.noLink} onChange={(e) => patchStep(stepIndex, { noLink: e.target.checked })} />
                  No links in this email
                </label>
              </div>
            ) : (
              <label className="flex w-fit items-center gap-2 text-sm font-medium">
                <input type="checkbox" checked={step.noLink} onChange={(e) => patchStep(stepIndex, { noLink: e.target.checked })} />
                No links in this email
              </label>
            )}

            {/* Versions of this email, for A/B tests. */}
            <div className="flex flex-wrap items-center gap-2">
              {step.variants.map((v, n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => pickVariant(n)}
                  className={cn(
                    "inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 py-1 text-[13px] font-semibold transition-colors duration-200 md:min-h-0",
                    n === vIndex ? "border-brand bg-brand text-brand-foreground shadow-brand" : "bg-card text-muted-foreground hover:border-brand/40 hover:text-brand",
                    !v.active && n !== vIndex && "line-through opacity-60",
                  )}
                >
                  Version {v.label}
                </button>
              ))}
              {step.variants.length < 5 ? (
                <button
                  type="button"
                  onClick={() => {
                    patchStep(stepIndex, { variants: [...step.variants, { label: "ABCDE"[step.variants.length]!, subject: "", body: "", weight: 1, active: true }] });
                    pickVariant(step.variants.length);
                  }}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-dashed border-pink/50 px-3 py-1 md:min-h-0 text-[13px] font-semibold text-pink transition-colors duration-200 hover:bg-pink/8"
                >
                  <FlaskConical className="size-3.5" aria-hidden />
                  A/B test a version
                </button>
              ) : null}
              {step.variants.length > 1 ? (
                <span className="ml-auto flex items-center gap-3 text-[13px]">
                  <label className="flex items-center gap-1.5 font-medium">
                    <input type="checkbox" checked={variant.active} onChange={(e) => patchVariant(vIndex, { active: e.target.checked })} />
                    In use
                  </label>
                  <button
                    type="button"
                    className="font-semibold text-muted-foreground hover:text-destructive"
                    onClick={() => {
                      patchStep(stepIndex, { variants: step.variants.filter((_, n) => n !== vIndex) });
                      pickVariant(Math.max(0, vIndex - 1));
                    }}
                  >
                    Remove version {variant.label}
                  </button>
                </span>
              ) : null}
            </div>

            <div key={vIndex} className="grid animate-fade-in gap-4">
              {stepIndex === 0 || step.threadMode === "new" ? (
                <div className="grid gap-1.5">
                  <label htmlFor="seq-subject" className="text-[13px] font-semibold">
                    Subject
                  </label>
                  <input
                    id="seq-subject"
                    ref={subjectRef}
                    className="h-11 w-full border px-3 text-sm md:h-10"
                    value={variant.subject}
                    onFocus={() => {
                      lastFocus.current = "subject";
                      touched.current.add("subject");
                    }}
                    onChange={(e) => patchVariant(vIndex, { subject: e.target.value })}
                    placeholder="{{company}} — website concept"
                  />
                </div>
              ) : (
                <p className="rounded-xl bg-background px-3 py-2 text-[13px] text-muted-foreground">Subject: "Re:" plus the first email's subject.</p>
              )}
              <div className="grid gap-1.5">
                <label htmlFor="seq-body" className="text-[13px] font-semibold">
                  Email
                </label>
                <textarea
                  id="seq-body"
                  ref={bodyRef}
                  className="min-h-60 w-full border px-3.5 py-3 text-sm md:min-h-72"
                  value={variant.body}
                  onFocus={() => {
                    lastFocus.current = "body";
                    touched.current.add("body");
                  }}
                  onChange={(e) => patchVariant(vIndex, { body: e.target.value })}
                  placeholder={"Hey {{first_name|there}},\n\n…\n\nAlex"}
                />
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-xs font-semibold text-muted-foreground">Insert</span>
                {allTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => insertTag(tag)}
                    className="min-h-9 rounded-lg border bg-card px-2.5 py-1 font-mono text-[13px] text-brand-strong md:min-h-0 md:px-2 md:py-0.5 md:text-xs transition-[background-color,transform] duration-150 hover:-translate-y-px hover:bg-brand-soft active:scale-95"
                  >
                    {tag}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>

        <section className="rounded-2xl border bg-card shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3.5 md:px-5 md:py-4">
            <div>
              <h2 className="text-[15px] font-bold">Preview with a real lead</h2>
              <p className="text-[13px] text-muted-foreground">
                {stepIndex >= saved.length ? "Save the sequence to preview this email." : dirty ? "Shows the saved version. Save to see your changes." : "Exactly what this lead would get, with the content check."}
              </p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => setPreviewOffset(Math.max(0, previewOffset - 1))} disabled={previewOffset === 0}>
                Previous lead
              </Button>
              <Button variant="outline" size="sm" onClick={() => setPreviewOffset(previewOffset + 1)} disabled={preview.isError}>
                Next lead
              </Button>
            </div>
          </div>
          <div className="grid gap-3 p-4 text-sm md:p-5">
            {preview.isError ? <p className="text-muted-foreground">{msg(preview.error)}</p> : null}
            {preview.isPending ? <div className="skeleton h-48 w-full rounded-2xl" /> : null}
            {preview.data ? (
              <>
                {/* On a phone the email runs edge to edge instead of a box inside the card. */}
                <div className="-mx-4 md:mx-0 max-md:[&>article]:rounded-none max-md:[&>article]:border-x-0 max-md:[&>article]:shadow-none">
                  <EmailPreview key={`${preview.data.lead.id}-${previewStep}`} from={preview.data.from} to={preview.data.lead.email} subject={preview.data.subject} body={preview.data.body} />
                </div>
                {preview.data.guard.blocks.map((i) => (
                  <p key={i.code} className="rounded-xl bg-destructive/8 px-3 py-2 text-destructive">
                    <span className="font-semibold">Blocked: </span>
                    {i.message}
                  </p>
                ))}
                {preview.data.guard.warnings.map((i) => (
                  <p key={i.code} className="rounded-xl bg-warning/10 px-3 py-2 text-warning">
                    <span className="font-semibold">Check: </span>
                    {i.message}
                  </p>
                ))}
                {preview.data.guard.blocks.length + preview.data.guard.warnings.length === 0 ? (
                  <p className="rounded-xl bg-success/10 px-3 py-2 font-medium text-success">The content check found nothing to fix.</p>
                ) : null}
                <form
                  className="mt-1 flex flex-wrap items-end gap-2 border-t pt-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    testSend.mutate();
                  }}
                >
                  <div className="min-w-60 flex-1">
                    <Field label="Send this email to yourself" type="email" placeholder="you@gmail.com" value={testTo} onChange={(e) => setTestTo(e.target.value)} />
                  </div>
                  <Button type="submit" variant="soft" disabled={testSend.isPending || !testTo.trim()}>
                    <Send aria-hidden />
                    {testSend.isPending ? "Sending…" : "Send test"}
                  </Button>
                  <p className="basis-full text-[13px] text-muted-foreground">The subject starts with [Test]. Sent from the campaign's inbox as plain text, without tracking. The lead is not emailed.</p>
                </form>
              </>
            ) : null}
          </div>
        </section>
        <div id="sequence-score-phone" className="lg:hidden">
          <SequenceTips steps={steps} />
        </div>
      </div>

      {/* Unsaved changes: a bar slides up from the bottom. */}
      {dirty || save.isPending ? (
        <div data-unsaved className="fixed inset-x-0 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 flex justify-center px-3 md:bottom-5 md:px-4 md:pl-64">
          <div className="flex animate-fade-up items-center gap-4 rounded-2xl border bg-card py-2.5 pr-2.5 pl-5 shadow-lg">
            <span className="text-sm font-semibold"><span className="max-md:hidden">You have </span>Unsaved changes</span>
            <Button variant="ghost" size="sm" onClick={() => setSteps(saved)} disabled={save.isPending}>
              Discard
            </Button>
            <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save sequence"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** A one-line score above the steps on a phone; it jumps to the full score card under the editor. */
function ScoreChip({ steps }: { steps: Step[] }) {
  const s = scoreSequence(steps);
  const tips = s.checks.filter((x) => x.tip).length;
  return (
    <button
      type="button"
      onClick={() => document.getElementById("sequence-score-phone")?.scrollIntoView({ behavior: "smooth", block: "center" })}
      className="mb-3 flex min-h-11 w-full items-center gap-2 rounded-xl bg-brand-soft/60 px-3 text-left text-sm lg:hidden"
    >
      <span className={cn("font-extrabold tabular-nums", s.score >= 85 ? "text-success" : s.score >= 70 ? "text-brand" : s.score >= 50 ? "text-warning" : "text-destructive")}>{s.score}</span>
      <span className="flex-1 font-medium">Sequence score</span>
      <span className="text-[13px] text-muted-foreground">{tips ? `${tips} tip${tips === 1 ? "" : "s"}` : "All good"}</span>
    </button>
  );
}

/** The score and the writing tips: beside the steps on wide screens, under the editor on a phone. */
function SequenceTips({ steps }: { steps: Step[] }) {
  return (
    <>
      <ScoreCard steps={steps} />
      <p className="mt-4 rounded-xl bg-brand-soft/60 p-3 text-xs leading-relaxed text-muted-foreground">
        Add a fallback like <code>{"{{first_name|there}}"}</code>, and vary wording with <code>{"{Hi|Hello|Hey}"}</code>. The opt-out line and your address are added at the bottom automatically.
      </p>
    </>
  );
}

/** YYYY-MM-DD in the browser's own time zone, for a date input. */
/** The sequence score: a ring with the number, then a tip for every check that is not full. */
function ScoreCard({ steps }: { steps: Step[] }) {
  const [all, setAll] = useState(false);
  const s = scoreSequence(steps);
  const tone = s.score >= 85 ? "var(--success)" : s.score >= 70 ? "var(--brand)" : s.score >= 50 ? "var(--warning)" : "var(--destructive)";
  const r = 22;
  const c = 2 * Math.PI * r;
  const shown = all ? s.checks : s.checks.filter((x) => x.tip);
  return (
    <section aria-label="Sequence score" className="mt-4 rounded-2xl border bg-card p-4 shadow-sm">
      <div className="flex items-center gap-3">
        <svg viewBox="0 0 52 52" className="size-14 shrink-0 -rotate-90" aria-hidden>
          <circle cx="26" cy="26" r={r} fill="none" stroke="var(--muted)" strokeWidth="5" />
          <circle cx="26" cy="26" r={r} fill="none" stroke={tone} strokeWidth="5" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - s.score / 100)} className="transition-[stroke-dashoffset] duration-500" />
        </svg>
        <div className="min-w-0">
          <p className="text-[11px] font-bold tracking-wider text-muted-foreground uppercase">Sequence score</p>
          <p className="text-xl font-extrabold tabular-nums">
            {s.score}
            <span className="text-sm font-semibold text-muted-foreground"> / 100 · {s.grade}</span>
          </p>
        </div>
      </div>
      {shown.length > 0 ? (
        <ul className="mt-3 grid gap-2">
          {shown.map((x) => (
            <li key={x.id} className="flex gap-2 text-xs leading-relaxed">
              <span aria-hidden className={cn("mt-1 size-1.5 shrink-0 rounded-full", x.tip ? (x.points === 0 ? "bg-destructive" : "bg-warning") : "bg-success")} />
              <span>
                <span className="font-semibold">{x.label}</span>
                {x.tip ? <span className="text-muted-foreground"> · {x.tip}</span> : <span className="text-muted-foreground"> · done</span>}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-xs text-muted-foreground">Every check passes. Nice.</p>
      )}
      <button type="button" onClick={() => setAll(!all)} className="mt-2 text-xs font-semibold text-brand hover:underline">
        {all ? "Show only what to fix" : `Show all ${s.checks.length} checks`}
      </button>
    </section>
  );
}

function localDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function clean(step: Step): Step {
  return { delayDays: step.delayDays, threadMode: step.threadMode, noLink: step.noLink, variants: step.variants.map((v) => ({ label: v.label, subject: v.subject, body: v.body, weight: v.weight, active: v.active })) };
}

// --- Leads -------------------------------------------------------------------

const LEAD_STATE_LABEL: Record<string, string> = { active: "In progress", paused: "On hold", replied: "Replied", bounced: "Bounced", unsubscribed: "Opted out", finished: "Finished", stopped: "Stopped" };

const PAGE = 50;
type CampaignLeadRow = { id: string; email: string; company: string; state: string; stopReason: string | null; stepsSent: number; resumable: boolean };

function LeadsTab({ id, stats, onChange }: { id: string; stats: Record<string, number>; onChange: () => Promise<void> }) {
  const [listId, setListId] = useState("");
  const [includeAlreadyEmailed, setIncludeAlreadyEmailed] = useState(false);
  const [includeRisky, setIncludeRisky] = useState(false);
  const [state, setState] = useState("");
  const [search, setSearch] = useState("");
  const [needle, setNeedle] = useState("");
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => {
      setNeedle(search.trim());
      setPage(0);
    }, 250);
    return () => clearTimeout(t);
  }, [search]);
  const lists = useQuery({ queryKey: ["lead-lists"], queryFn: () => api<{ id: string; name: string; leads: number }[]>("/leads/lists") });
  const leads = useQuery({
    queryKey: ["campaign-leads", id, state, needle, page],
    queryFn: () =>
      api<{ leads: CampaignLeadRow[]; total: number }>(`/campaigns/${id}/leads?${new URLSearchParams({ limit: String(PAGE), offset: String(page * PAGE), state, search: needle })}`),
    placeholderData: (previous) => previous,
  });
  const lead = useMutation({
    mutationFn: (req: { leadId: string; action: "stop" | "resume" }) => api(`/campaigns/${id}/leads/${req.leadId}/${req.action}`, { method: "POST" }),
    onSuccess: async (_r, req) => {
      toast.success(req.action === "stop" ? "Stopped. Nothing more goes to this lead." : "Back in the sequence. Its next email will wait for your approval.");
      await leads.refetch();
      await onChange();
    },
    onError: (err) => toast.error(msg(err)),
  });
  const add = useMutation({
    mutationFn: () =>
      api<{ added: number; alreadyInCampaign: number; invalid: number; risky: number; suppressed: number; inOtherCampaign: number; alreadyEmailed: number }>(`/campaigns/${id}/leads`, {
        method: "POST",
        body: { listId, includeAlreadyEmailed, includeRisky },
      }),
    onSuccess: async (r) => {
      const skipped = [
        r.alreadyInCampaign ? `${r.alreadyInCampaign} already in this campaign` : "",
        r.invalid ? `${r.invalid} with an address that failed or was never checked` : "",
        r.risky ? `${r.risky} with a risky address (catch-all or role address)` : "",
        r.suppressed ? `${r.suppressed} on the do-not-contact list` : "",
        r.inOtherCampaign ? `${r.inOtherCampaign} still in another campaign` : "",
        r.alreadyEmailed ? `${r.alreadyEmailed} already emailed before` : "",
      ].filter(Boolean);
      setResult(`Added ${r.added}.${skipped.length ? ` Left out: ${skipped.join(", ")}.` : ""}`);
      await leads.refetch();
      await onChange();
    },
    onError: (err) => toast.error(msg(err)),
  });

  return (
    <div className="grid gap-6">
      <Card title="Add leads from a list" description="Addresses that failed the check, anyone on the do-not-contact list and anyone still in another campaign are always left out.">
        <div className="flex flex-wrap items-end gap-3">
          <div className="grid w-full gap-1.5 md:w-auto">
            <label htmlFor="add-list" className="text-sm font-medium">
              List
            </label>
            <select id="add-list" className="h-11 w-full max-w-full border md:h-9 md:w-auto md:min-w-56 px-3 text-sm" value={listId} onChange={(e) => setListId(e.target.value)}>
              <option value="">Choose a list</option>
              {lists.data?.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name} ({l.leads})
                </option>
              ))}
            </select>
          </div>
          <Button onClick={() => add.mutate()} disabled={!listId || add.isPending}>
            Add to campaign
          </Button>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={includeAlreadyEmailed} onChange={(e) => setIncludeAlreadyEmailed(e.target.checked)} />
          Include people who have been emailed before (off = only fresh leads)
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={includeRisky} onChange={(e) => setIncludeRisky(e.target.checked)} />
          Include risky addresses, such as catch-all domains (they bounce more)
        </label>
        {result ? <Notice tone="info">{result}</Notice> : null}
      </Card>
      <Card
        title="Leads in this campaign"
        actions={
          <LinkButton size="sm" href={`/api/campaigns/${id}/leads.csv`}>
            <Download />
            Download CSV
          </LinkButton>
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-1.5">
            {([["", "All", null], ...Object.entries(stats).map(([key, n]) => [key, LEAD_STATE_LABEL[key] ?? key, n])] as [string, string, number | null][]).map(([key, label, n]) => (
              <button
                key={key || "all"}
                type="button"
                onClick={() => {
                  setState(key);
                  setPage(0);
                }}
                aria-pressed={state === key}
                className={cn(
                  "inline-flex h-10 items-center gap-1.5 rounded-full border px-3.5 text-[13px] font-semibold transition-colors duration-150 md:h-7 md:px-2.5 md:text-xs",
                  state === key ? "border-brand bg-brand text-brand-foreground" : "bg-card text-muted-foreground hover:border-brand/40",
                )}
              >
                {label}
                {n !== null ? <span className="tabular-nums opacity-80">{n}</span> : null}
              </button>
            ))}
          </div>
          <input type="search" className="h-11 w-full border px-3 text-sm sm:w-64 md:h-9" placeholder="Search email, company or name" aria-label="Search leads" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        {leads.data && leads.data.total === 0 ? <p className="text-sm text-muted-foreground">{needle || state ? "No leads match." : "No leads here yet."}</p> : null}
        <ul className="divide-y text-sm">
          {leads.data?.leads.map((l) => {
            const busy = lead.isPending && lead.variables?.leadId === l.id;
            return (
              <li key={l.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5">
                <span className="min-w-0">
                  <span className="block break-all font-medium">{l.email}</span>
                  <span className="block text-muted-foreground">{[l.company, l.stopReason].filter(Boolean).join(" · ")}</span>
                </span>
                <span className="flex items-center gap-3">
                  <span className="text-muted-foreground">
                    {LEAD_STATE_LABEL[l.state] ?? l.state} · {l.stepsSent} sent
                  </span>
                  {l.state === "active" || l.state === "paused" ? (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
                        if (window.confirm(`Stop ${l.email} in this campaign? No more emails from it go to them.`)) lead.mutate({ leadId: l.id, action: "stop" });
                      }}>
                      Stop
                    </Button>
                  ) : l.resumable ? (
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => lead.mutate({ leadId: l.id, action: "resume" })}>
                      Resume
                    </Button>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ul>
        {leads.data && leads.data.total > PAGE ? (
          <div className="flex items-center justify-between gap-3 text-sm text-muted-foreground">
            <span>
              {(page * PAGE + 1).toLocaleString()}–{Math.min((page + 1) * PAGE, leads.data.total).toLocaleString()} of {leads.data.total.toLocaleString()}
            </span>
            <span className="flex gap-2">
              <Button size="sm" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>
                Previous
              </Button>
              <Button size="sm" variant="outline" disabled={(page + 1) * PAGE >= leads.data.total} onClick={() => setPage(page + 1)}>
                Next
              </Button>
            </span>
          </div>
        ) : null}
      </Card>
    </div>
  );
}

// --- Setup -------------------------------------------------------------------

function SetupTab({ id, campaign, mailboxIds, onSaved }: { id: string; campaign: Campaign; mailboxIds: string[]; onSaved: () => Promise<void> }) {
  const [form, setForm] = useState(campaign);
  const [chosen, setChosen] = useState(mailboxIds);
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => setForm(campaign), [campaign]);
  const inboxes = useQuery({ queryKey: ["mailboxes"], queryFn: () => api<{ mailboxes: Inbox[] }>("/mailboxes") });
  const save = useMutation({
    mutationFn: async () => {
      await api(`/campaigns/${id}`, {
        method: "PATCH",
        body: {
          name: form.name,
          schedule: form.schedule,
          approvalMode: form.approvalMode,
          dailyNewLeads: form.dailyNewLeads,
          stopOnReply: form.stopOnReply,
          trackOpens: form.trackOpens,
          trackClicks: form.trackClicks,
          startAt: form.startAt ? new Date(form.startAt).getTime() : null,
        },
      });
      await api(`/campaigns/${id}/mailboxes`, { method: "PUT", body: { mailboxIds: chosen } });
    },
    onSuccess: async () => {
      setErrors({});
      toast.success("Campaign saved");
      await onSaved();
    },
    onError: (err) => {
      setErrors(err instanceof ApiError ? Object.fromEntries(err.fields.map((f) => [f.path, f.message])) : {});
      toast.error(msg(err));
    },
  });
  const sched = (patch: Partial<Schedule>) => setForm({ ...form, schedule: { ...form.schedule, ...patch } });
  const dirty = JSON.stringify(form) !== JSON.stringify(campaign) || [...chosen].sort().join() !== [...mailboxIds].sort().join();
  useUnsavedGuard(dirty);

  return (
    <div className="grid gap-5 md:gap-6">
      <Card title="Basics">
        <Field label="Campaign name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} error={errors.name} />
        <fieldset className="grid gap-2 text-sm">
          <legend className="font-medium">Send from these inboxes</legend>
          {inboxes.data?.mailboxes.filter((m) => m.status !== "retired").length === 0 ? <p className="text-muted-foreground">Add an inbox on the Inboxes page first.</p> : null}
          {inboxes.data?.mailboxes
            .filter((m) => m.status !== "retired")
            .map((m) => (
              <label key={m.id} className="flex items-center gap-2">
                <input type="checkbox" checked={chosen.includes(m.id)} onChange={(e) => setChosen(e.target.checked ? [...chosen, m.id] : chosen.filter((x) => x !== m.id))} />
                {m.address}
                {m.status !== "active" ? <span className="text-muted-foreground">(switched off)</span> : null}
              </label>
            ))}
          <p className="text-muted-foreground">New leads are spread across them. A lead's follow-ups always come from the inbox that sent the first email.</p>
        </fieldset>
      </Card>

      <Card title="When to send">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Window opens" type="time" value={form.schedule.start} onChange={(e) => sched({ start: e.target.value })} error={errors["schedule.start"]} />
          <Field label="Window closes" type="time" value={form.schedule.end} onChange={(e) => sched({ end: e.target.value })} error={errors["schedule.end"]} />
          <Field label="New leads per day" type="number" min={1} max={2000} value={form.dailyNewLeads} onChange={(e) => setForm({ ...form, dailyNewLeads: Number(e.target.value) })} error={errors.dailyNewLeads} />
          <Field
            label="Start on (optional)"
            type="date"
            hint="Nothing is prepared before this day. Leave empty to start as soon as the campaign runs."
            value={form.startAt ? localDate(new Date(form.startAt)) : ""}
            onChange={(e) => setForm({ ...form, startAt: e.target.value ? new Date(`${e.target.value}T00:00`).toISOString() : null })}
            error={errors.startAt}
          />
        </div>
        <fieldset className="grid gap-1.5 text-sm">
          <legend className="mb-1.5 font-medium">Days</legend>
          <div className="grid grid-cols-7 gap-1.5 md:flex md:flex-wrap">
            {DAYS.map((d, i) => {
              const on = form.schedule.days.includes(i);
              return (
                <button
                  key={d}
                  type="button"
                  aria-pressed={on}
                  onClick={() => sched({ days: on ? form.schedule.days.filter((x) => x !== i) : [...form.schedule.days, i].sort() })}
                  className={cn(
                    "h-11 rounded-xl border text-[13px] font-semibold transition-colors duration-150 md:h-9 md:px-3.5",
                    on ? "border-brand bg-brand text-brand-foreground" : "bg-card text-muted-foreground hover:border-brand/40",
                  )}
                >
                  {d}
                </button>
              );
            })}
          </div>
        </fieldset>
        {errors["schedule.days"] ? <p className="text-sm text-destructive">{errors["schedule.days"]}</p> : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid content-start gap-1.5">
            <label htmlFor="tzmode" className="text-sm font-medium">
              Whose clock
            </label>
            <select id="tzmode" className="h-11 w-full max-w-full border md:h-9 md:w-auto px-3 text-sm" value={form.schedule.timezoneMode} onChange={(e) => sched({ timezoneMode: e.target.value as Schedule["timezoneMode"] })}>
              <option value="recipient">Each lead's own time zone</option>
              <option value="fixed">One time zone for everyone</option>
            </select>
          </div>
          {ZONES.length > 0 ? (
            <div className="grid content-start gap-1.5">
              <label htmlFor="campaign-tz" className="text-sm font-medium">
                {form.schedule.timezoneMode === "recipient" ? "Time zone for leads with none on file" : "Time zone"}
              </label>
              <select id="campaign-tz" className="h-11 w-full max-w-full border px-3 text-sm md:h-9" value={form.schedule.timezone} onChange={(e) => sched({ timezone: e.target.value })}>
                {ZONES.includes(form.schedule.timezone) ? null : <option value={form.schedule.timezone}>{form.schedule.timezone}</option>}
                {ZONES.map((z) => (
                  <option key={z} value={z}>
                    {z.replace(/_/g, " ")}
                  </option>
                ))}
              </select>
              {errors["schedule.timezone"] ? <p className="text-sm text-destructive">{errors["schedule.timezone"]}</p> : null}
            </div>
          ) : (
            <Field
              label={form.schedule.timezoneMode === "recipient" ? "Time zone for leads with none on file" : "Time zone"}
              value={form.schedule.timezone}
              onChange={(e) => sched({ timezone: e.target.value })}
              hint="For example America/New_York or Europe/London."
              error={errors["schedule.timezone"]}
            />
          )}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.schedule.skipUsHolidays} onChange={(e) => sched({ skipUsHolidays: e.target.checked })} />
          Skip US holidays
        </label>
      </Card>

      <Card title="Rules">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid content-start gap-1.5">
            <label htmlFor="approval" className="text-sm font-medium">
              Approval
            </label>
            <select id="approval" className="h-11 w-full max-w-full border md:h-9 md:w-auto px-3 text-sm" value={form.approvalMode} onChange={(e) => setForm({ ...form, approvalMode: e.target.value as Campaign["approvalMode"] })}>
              <option value="every_wave">I approve each day's emails</option>
              <option value="once">Approve all when I start it</option>
            </select>
            <p className="text-[13px] text-muted-foreground">{form.approvalMode === "once" ? "Starting the campaign approves the whole sequence." : "Each day's emails wait on the Review tab for your yes."}</p>
          </div>
          <div className="grid content-start gap-1.5">
            <label htmlFor="stop" className="text-sm font-medium">
              When someone replies
            </label>
            <select id="stop" className="h-11 w-full max-w-full border md:h-9 md:w-auto px-3 text-sm" value={form.stopOnReply} onChange={(e) => setForm({ ...form, stopOnReply: e.target.value as Campaign["stopOnReply"] })}>
              <option value="domain">Stop them and their company</option>
              <option value="lead">Stop just that person</option>
            </select>
            <p className="text-[13px] text-muted-foreground">{form.stopOnReply === "domain" ? "Everyone at their company in this campaign stops too (not for Gmail-type addresses)." : "Colleagues at the same company keep getting their emails."}</p>
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.trackClicks} onChange={(e) => setForm({ ...form, trackClicks: e.target.checked })} />
          Track link clicks (needs a tracking address set on the sending inbox)
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.trackOpens} onChange={(e) => setForm({ ...form, trackOpens: e.target.checked })} />
          Track opens with a hidden image (less accurate, and riskier for inbox placement)
        </label>
      </Card>
      <div className="max-md:hidden">
        <Button onClick={() => save.mutate()} disabled={save.isPending || !dirty}>
          {save.isPending ? "Saving…" : "Save campaign"}
        </Button>
      </div>
      <TriggersCard campaignId={id} />
      {dirty || save.isPending ? (
        <div data-unsaved className="fixed inset-x-0 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 flex justify-center px-3 md:bottom-5 md:px-4 md:pl-64">
          <div className="flex animate-fade-up items-center gap-4 rounded-2xl border bg-card py-2.5 pr-2.5 pl-5 shadow-lg">
            <span className="text-sm font-semibold">
              <span className="max-md:hidden">You have </span>Unsaved changes
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setForm(campaign);
                setChosen(mailboxIds);
                setErrors({});
              }}
              disabled={save.isPending}
            >
              Discard
            </Button>
            <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save campaign"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
