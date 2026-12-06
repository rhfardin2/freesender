import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { Badge, Button, buttonClass, Card, Field, Notice, PageHeader, Loading, Switch } from "@/components/ui";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api";

type InboxHealth = {
  id: string;
  address: string;
  status: string;
  statusReason: string | null;
  isSeed: boolean;
  dailyCap: number;
  capToday: number;
  warmupEnabled: boolean;
  warmupDailyTarget: number;
  warmup: { sent: number; landed_spam: number; replied: number } | null;
  stats: { sent: number; bounced: number; complained: number; replied: number };
  inboxPlacement: number | null;
  dns: "pass" | "warn" | "fail" | "unknown";
  health: { score: number; grade: "good" | "watch" | "poor"; reasons: string[] };
};
type Overview = { inboxes: InboxHealth[]; domains: { domain: string; sent: number; bounced: number; complained: number }[]; autoPauses: { at: number; action: string; detail: { reason?: string; domain?: string } | null }[] };
type Result = { id: string; sender: string; seed: string; state: string; folder: string | null; spf: string | null; dkim: string | null; dmarc: string | null; error: string | null };
type Test = { id: string; subject: string; createdAt: number; results: Result[] };

const GRADE_TONE = { good: "good", watch: "warn", poor: "bad" } as const;
const FOLDER_LABEL: Record<string, string> = { inbox: "Inbox", promotions: "Promotions", social: "Social", updates: "Updates", spam: "Spam", other: "Other folder" };
const FOLDER_TONE: Record<string, "good" | "warn" | "bad" | "neutral"> = { inbox: "good", promotions: "warn", social: "warn", updates: "warn", spam: "bad", other: "neutral" };
const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : "–");
const msg = (err: unknown) => (err instanceof Error ? err.message : "Something went wrong.");

export function DeliverabilityPage() {
  const queryClient = useQueryClient();
  const overview = useQuery({ queryKey: ["deliverability"], queryFn: () => api<Overview>("/deliverability") });
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["deliverability"] });
    await queryClient.invalidateQueries({ queryKey: ["mailboxes"] });
  };
  const check = useMutation({
    mutationFn: () => api<{ paused: string[] }>("/deliverability/check", { method: "POST" }),
    onSuccess: async (r) => {
      toast.message(r.paused.length ? `Paused: ${r.paused.join(", ")}` : "Checked. Nothing needed pausing.");
      await refresh();
    },
    onError: (err) => toast.error(msg(err)),
  });
  const patch = useMutation({
    mutationFn: (req: { id: string; body: Record<string, unknown> }) => api(`/mailboxes/${req.id}`, { method: "PATCH", body: req.body }),
    onSuccess: refresh,
    onError: (err) => toast.error(msg(err)),
  });

  if (overview.isError) return <Notice>Could not load deliverability data.</Notice>;
  if (!overview.data) return <Loading />;
  const senders = overview.data.inboxes.filter((i) => !i.isSeed);
  const seeds = overview.data.inboxes.filter((i) => i.isSeed);

  return (
    <>
      <PageHeader
        title="Deliverability"
        description="No tool can guarantee the inbox. This page shows the signals mail providers judge you on, tests where your email really lands, and pauses sending when something goes wrong."
      />
      <div className="grid min-w-0 grid-cols-1 gap-5 md:gap-6">
        <Card title="Inbox health" description="Scores use the last 30 days of real outreach. Each lost point is explained.">
          {senders.length === 0 ? <p className="text-sm text-muted-foreground">No sending inboxes yet.</p> : null}
          <ul className="divide-y text-sm">
            {senders.map((inbox) => (
              <li key={inbox.id} className={cn("grid gap-2 py-3", inbox.status !== "active" && "max-md:hidden")}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="break-all font-medium">{inbox.address}</span>
                  <span className="flex flex-wrap gap-1.5">
                    {inbox.status !== "active" ? <Badge tone={inbox.status === "paused" ? "warn" : "bad"}>{inbox.status === "paused" ? "Off" : inbox.status}</Badge> : null}
                    <Badge tone={GRADE_TONE[inbox.health.grade]}>Health {inbox.health.score}</Badge>
                  </span>
                </div>
                <p className="text-muted-foreground">
                  {inbox.stats.sent.toLocaleString()} sent · {pct(inbox.stats.bounced, inbox.stats.sent)} bounced · {pct(inbox.stats.complained, inbox.stats.sent)} complaints · {pct(inbox.stats.replied, inbox.stats.sent)} replied ·
                  today's limit {inbox.capToday} of {inbox.dailyCap}
                  {inbox.capToday < inbox.dailyCap * 0.8 ? " (still ramping up)" : ""}
                  {inbox.inboxPlacement !== null ? ` · ${Math.round(inbox.inboxPlacement * 100)}% inbox in the last test` : ""}
                </p>
                {inbox.statusReason && inbox.status !== "active" ? <p>{inbox.statusReason}</p> : null}
                {inbox.health.reasons.length > 0 ? (
                  <ul className="list-disc pl-5">
                    {inbox.health.reasons.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                ) : null}
                <div className="flex items-center justify-between gap-3 rounded-xl bg-muted/50 px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="font-medium">Warm-up</p>
                    <p className="text-muted-foreground">
                      Up to {inbox.warmupDailyTarget} ordinary emails a day with your other inboxes
                      {inbox.warmup ? ` · ${inbox.warmup.sent} sent in 14 days, ${inbox.warmup.landed_spam} pulled out of spam, ${inbox.warmup.replied} answered` : ""}
                    </p>
                  </div>
                  <Switch label={`Warm-up for ${inbox.address}`} checked={inbox.warmupEnabled} onChange={(next) => patch.mutate({ id: inbox.id, body: { warmupEnabled: next } })} disabled={patch.isPending} />
                </div>
              </li>
            ))}
          </ul>
          {senders.some((i) => i.status !== "active") ? (
            <p className="text-[13px] text-muted-foreground md:hidden">
              {senders.filter((i) => i.status !== "active").length} switched off, not shown: {senders.filter((i) => i.status !== "active").map((i) => i.address.split("@")[0]).join(", ")}
            </p>
          ) : null}
          <details className="group text-sm text-muted-foreground">
            <summary className="inline-flex min-h-11 cursor-pointer items-center font-medium text-brand marker:hidden md:min-h-0 [&::-webkit-details-marker]:hidden">
              <span className="group-open:hidden">How good is warm-up between my own inboxes?</span>
              <span className="hidden group-open:inline">Hide</span>
            </summary>
            <p className="mt-1">
            Warm-up between your own inboxes is a weaker signal than the large warm-up networks, because the pool is small. Its main value is steady low volume and rescuing mail from spam. It can run next to an outside warm-up service.
            </p>
          </details>
          <div>
            <Button variant="outline" onClick={() => check.mutate()} disabled={check.isPending}>
              {check.isPending ? "Checking…" : "Run the pause rules now"}
            </Button>
          </div>
        </Card>

        <PlacementCard senders={senders} seeds={seeds} />

        <Card title="Sending domains, last 7 days" description="Gmail expects spam complaints under 0.1% and starts blocking at 0.3%. A domain that reaches 0.3% is paused here.">
          {overview.data.domains.length === 0 ? <p className="text-sm text-muted-foreground">Nothing sent in the last 7 days.</p> : null}
          <ul className="divide-y text-sm">
            {overview.data.domains.map((d) => (
              <li key={d.domain} className="flex flex-wrap justify-between gap-2 py-2">
                <span className="font-medium">{d.domain}</span>
                <span className="text-muted-foreground">
                  {d.sent.toLocaleString()} sent · {pct(d.bounced, d.sent)} bounced · {pct(d.complained, d.sent)} complaints
                </span>
              </li>
            ))}
          </ul>
        </Card>

        <Card title="Automatic pauses" description="Each time the app stopped a campaign, an inbox or a domain on its own, and why.">
          {overview.data.autoPauses.length === 0 ? <p className="text-sm text-muted-foreground">None so far.</p> : null}
          <ul className="divide-y text-sm">
            {overview.data.autoPauses.map((p, i) => (
              <li key={i} className="grid gap-0.5 py-2">
                <span>
                  {p.action.replace("auto_pause.", "Paused ")}
                  {p.detail?.domain ? ` ${p.detail.domain}` : ""}: {p.detail?.reason ?? ""}
                </span>
                <time className="text-muted-foreground" dateTime={new Date(p.at).toISOString()}>
                  {new Date(p.at).toLocaleString()}
                </time>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  );
}

function PlacementCard({ senders, seeds }: { senders: InboxHealth[]; seeds: InboxHealth[] }) {
  const queryClient = useQueryClient();
  const tests = useQuery({ queryKey: ["placement"], queryFn: () => api<Test[]>("/deliverability/placement"), refetchInterval: 30_000 });
  const [chosen, setChosen] = useState<string[]>([]);
  const [subject, setSubject] = useState("");
  const [bodyText, setBodyText] = useState("");
  const start = useMutation({
    mutationFn: () => api<{ sent: number; failed: number }>("/deliverability/placement", { method: "POST", body: { senderIds: chosen, subject, bodyText } }),
    onSuccess: async (r) => {
      toast.success(`Test started: ${r.sent} emails sent${r.failed ? `, ${r.failed} failed` : ""}. Results appear as the seed inboxes are read.`);
      await queryClient.invalidateQueries({ queryKey: ["placement"] });
    },
    onError: (err) => toast.error(msg(err)),
  });
  const usable = senders.filter((s) => s.status !== "retired");

  return (
    <Card
      title="Placement test"
      description="Sends your real email from each inbox to your own seed inboxes, then reads back whether it landed in the inbox, in Promotions or in spam, and whether SPF, DKIM and DMARC passed. An inbox that mostly lands in spam is paused."
    >
      {seeds.length === 0 ? (
        <Notice tone="info">
          No seed inboxes yet. Connect a few inboxes of your own at Gmail and Outlook on the Inboxes page and tick "Seed inbox". They must be connected with Google sign-in, Microsoft sign-in or IMAP, because the app has to see which folder the test landed in.
        </Notice>
      ) : (
        <p className="text-sm">Seeds: {seeds.map((s) => s.address).join(", ")}</p>
      )}
      {seeds.length === 0 ? (
        <div>
          <Link to="/inboxes" className={buttonClass("outline")}>
            Go to Inboxes
          </Link>
        </div>
      ) : (
      <>
      <fieldset className="grid gap-2 text-sm">
        <legend className="font-medium">Inboxes to test</legend>
        {usable.map((s) => (
          <label key={s.id} className="flex items-center gap-2">
            <input type="checkbox" checked={chosen.includes(s.id)} onChange={(e) => setChosen(e.target.checked ? [...chosen, s.id] : chosen.filter((x) => x !== s.id))} />
            {s.address}
          </label>
        ))}
      </fieldset>
      <Field label="Subject" value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="The subject you plan to send" />
      <label className="grid gap-1.5 text-sm">
        <span className="font-medium">Email</span>
        <textarea className="min-h-32 border px-3 py-2" value={bodyText} onChange={(e) => setBodyText(e.target.value)} placeholder="Paste the email exactly as a lead would get it." />
      </label>
      <div>
        <Button onClick={() => start.mutate()} disabled={start.isPending || chosen.length === 0 || !subject.trim() || !bodyText.trim() || seeds.length === 0}>
          {start.isPending ? "Sending…" : `Send ${chosen.length * seeds.length || ""} test emails`}
        </Button>
      </div>
      </>
      )}
      {tests.data?.map((test) => (
        <section key={test.id} className="grid gap-2 border-t pt-4 text-sm">
          <h3 className="font-semibold">
            {test.subject} <span className="font-normal text-muted-foreground">· {new Date(test.createdAt).toLocaleString()}</span>
          </h3>
          <ul className="divide-y">
            {test.results.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                <span className="min-w-0 break-all">
                  {r.sender} → {r.seed}
                </span>
                <span className="flex flex-wrap items-center gap-1.5">
                  {r.state === "arrived" ? (
                    <>
                      <Badge tone={r.folder ? (FOLDER_TONE[r.folder] ?? "neutral") : "neutral"}>{r.folder ? (FOLDER_LABEL[r.folder] ?? r.folder) : "Arrived, folder unknown"}</Badge>
                      {(["spf", "dkim", "dmarc"] as const).map((k) => (r[k] ? <Badge key={k} tone={r[k] === "pass" ? "good" : "bad"}>{`${k.toUpperCase()} ${r[k]}`}</Badge> : null))}
                    </>
                  ) : r.state === "failed" ? (
                    <Badge tone="bad">Not sent: {r.error}</Badge>
                  ) : (
                    <Badge>Waiting to be read</Badge>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </Card>
  );
}
