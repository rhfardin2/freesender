import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ChangeEvent, type DragEvent, type FormEvent } from "react";
import { toast } from "sonner";
import { Ellipsis, FileSpreadsheet, Inbox as InboxIcon, Plus, SlidersHorizontal } from "lucide-react";
import { Badge, Button, buttonClass, Card, Drawer, EmptyState, Field, Menu, Notice, PageHeader, Progress, type MenuItem } from "@/components/ui";
import { cn } from "@/lib/utils";
import { api, ApiError } from "@/lib/api";
import type { DnsReport } from "../../core/deliverability/dns";
import { readInboxSheet, type SheetInbox } from "../../core/connectors/inbox-sheet";
import { parseCsv, parseXlsx } from "../../core/leads/sheet";

type Inbox = {
  id: string;
  address: string;
  fromName: string;
  connector: string;
  status: "active" | "paused" | "retired" | "error";
  statusReason: string | null;
  replyTo: string | null;
  signature: string;
  forwardTo: string | null;
  dailyCap: number;
  capToday: number;
  minGapSeconds: number;
  maxGapSeconds: number;
  lastError: string | null;
  hasCredentials: boolean;
  isSeed: boolean;
  sentLast24h: number;
  domain: { id: string; name: string; dkimSelector: string | null; trackingHost: string | null; dnsReport: DnsReport | null };
};

type InboxList = { mailboxes: Inbox[]; connectors: string[]; smtp2go: { sent: number; quota: number; since: number } | null };

const CONNECTOR_LABEL: Record<string, string> = {
  smtp2go: "SMTP2GO + Cloudflare Email Routing",
  smtp_imap: "Other mail host (SMTP + IMAP)",
  gmail: "Google (Gmail / Workspace)",
  graph: "Microsoft (Outlook / 365)",
  dryrun: "Dry run (sends nothing)",
};

const STATUS_TONE = { active: "good", paused: "neutral", retired: "bad", error: "bad" } as const;
const STATUS_LABEL = { active: "On", paused: "Off", retired: "Retired", error: "Needs attention" } as const;
const CHECK_TONE = { pass: "good", warn: "warn", fail: "bad" } as const;
const CHECK_LABEL = { pass: "Pass", warn: "Check", fail: "Fail" } as const;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "Something went wrong.";
}

export function InboxesPage() {
  const query = useQuery({ queryKey: ["mailboxes"], queryFn: () => api<InboxList>("/mailboxes") });
  const [adding, setAdding] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [bulk, setBulk] = useState(false);
  const editable = (query.data?.mailboxes ?? []).filter((m) => m.status !== "retired");

  const toForm = () => requestAnimationFrame(() => document.getElementById("add-inbox")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  const openAdd = () => {
    setUploading(false);
    setAdding(true);
    toForm();
  };
  const openUpload = () => {
    setAdding(false);
    setUploading(true);
    toForm();
  };

  return (
    <>
      <PageHeader
        title="Inboxes"
        description="The addresses you send from. Each one starts switched off and can only be switched on after its DNS check passes."
        actions={
          <>
            {/* Phone: one button, with every way to add an inbox (and the bulk change) behind it. */}
            <Menu
              label="Add or change inboxes"
              align="start"
              className="w-full md:hidden"
              triggerClassName={cn(buttonClass("primary"), "w-full")}
              trigger={
                <>
                  <Plus aria-hidden />
                  Add inbox
                </>
              }
              items={[
                { label: "Add one inbox", icon: <Plus />, onSelect: () => openAdd() },
                ...(query.data?.connectors.includes("smtp_imap")
                  ? [{ label: "Upload Google inboxes", icon: <FileSpreadsheet />, onSelect: () => openUpload() } as MenuItem]
                  : []),
                { label: "Connect Google", icon: <GoogleMark />, onSelect: () => window.location.assign("/api/oauth/google/start") },
                { label: "Connect Microsoft", icon: <MicrosoftMark />, onSelect: () => window.location.assign("/api/oauth/microsoft/start") },
                ...(editable.length > 1 ? (["separator", { label: "Change several at once", icon: <SlidersHorizontal />, onSelect: () => setBulk(true) }] as MenuItem[]) : []),
              ]}
            />
            {editable.length > 1 ? (
              <Button variant="outline" className="max-md:hidden" onClick={() => setBulk(true)}>
                <SlidersHorizontal aria-hidden />
                Change several at once
              </Button>
            ) : null}
            {!adding && !uploading ? (
              <Button className="max-md:hidden" onClick={openAdd}>
                <Plus aria-hidden />
                Add inbox
              </Button>
            ) : null}
          </>
        }
      />
      <BulkEdit open={bulk} onClose={() => setBulk(false)} inboxes={editable} />
      {query.isError ? <Notice>Could not load inboxes. Reload the page to try again.</Notice> : null}
      {query.data?.smtp2go ? <Smtp2goMeter usage={query.data.smtp2go} /> : null}
      {query.data && query.data.mailboxes.some((m) => !m.isSeed && m.status !== "retired") ? <ScheduleCard inboxes={query.data.mailboxes.filter((m) => !m.isSeed && m.status !== "retired")} /> : null}
      <div className="grid gap-4">
        {query.data?.mailboxes.map((inbox) => <InboxCard key={inbox.id} inbox={inbox} />)}
        {query.data && query.data.mailboxes.length === 0 && !adding && !uploading ? (
          <EmptyState icon={<InboxIcon />} title="No inboxes yet">
            Add the first address you send from. It starts switched off until its DNS check passes.
          </EmptyState>
        ) : null}
        <span id="add-inbox" className="block scroll-mt-20" aria-hidden />
        {adding && query.data ? (
          <AddInboxForm connectors={query.data.connectors} onDone={() => setAdding(false)} />
        ) : uploading && query.data ? (
          <GoogleSheetUpload
            existing={query.data.mailboxes.map((m) => m.address.toLowerCase())}
            defaultForward={query.data.mailboxes.find((m) => m.forwardTo)?.forwardTo ?? ""}
            onDone={() => setUploading(false)}
          />
        ) : (
          <div className="flex flex-wrap gap-2 max-md:hidden">
            <Button onClick={() => setAdding(true)}>
              <Plus aria-hidden />
              Add inbox
            </Button>
            {query.data?.connectors.includes("smtp_imap") ? (
              <Button variant="outline" onClick={() => setUploading(true)}>
                <FileSpreadsheet aria-hidden />
                Upload Google inboxes
              </Button>
            ) : null}
            <a className="inline-flex h-9 items-center gap-2 rounded-lg border border-input bg-card px-3.5 text-sm font-medium shadow-xs hover:bg-accent" href="/api/oauth/google/start">
              <GoogleMark />
              Connect Google
            </a>
            <a className="inline-flex h-9 items-center gap-2 rounded-lg border border-input bg-card px-3.5 text-sm font-medium shadow-xs hover:bg-accent" href="/api/oauth/microsoft/start">
              <MicrosoftMark />
              Connect Microsoft
            </a>
          </div>
        )}
        <OAuthResult />
      </div>
    </>
  );
}

/** One change applied to many inboxes: each field left empty stays as it is on every inbox. */
function BulkEdit({ open, onClose, inboxes }: { open: boolean; onClose: () => void; inboxes: Inbox[] }) {
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<string[]>([]);
  const [values, setValues] = useState({ dailyCap: "", minGapSeconds: "", maxGapSeconds: "", forwardTo: "", replyTo: "", signature: "", status: "" });
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, string>>({});
  const setValue = (k: keyof typeof values) => (e: { target: { value: string } }) => setValues({ ...values, [k]: e.target.value });

  const body: Record<string, unknown> = {};
  for (const k of ["dailyCap", "minGapSeconds", "maxGapSeconds"] as const) if (values[k].trim() !== "") body[k] = Number(values[k]);
  for (const k of ["forwardTo", "replyTo", "signature"] as const) if (values[k].trim() !== "") body[k] = values[k].trim();
  if (values.status) body.status = values.status;
  const changes = Object.keys(body).length;

  async function apply() {
    setBusy(true);
    const next: Record<string, string> = {};
    for (const id of picked) {
      try {
        await api(`/mailboxes/${id}`, { method: "PATCH", body });
        next[id] = "Changed";
      } catch (err) {
        next[id] = err instanceof ApiError && err.fields.length > 0 ? err.fields.map((f) => f.message).join("; ") : errorText(err);
      }
      setResults({ ...next });
    }
    setBusy(false);
    await queryClient.invalidateQueries({ queryKey: ["mailboxes"] });
    const failed = Object.values(next).filter((r) => r !== "Changed").length;
    if (failed === 0) toast.success(`${picked.length} inbox${picked.length === 1 ? "" : "es"} changed`);
    else toast.error(`${failed} could not be changed. See the list.`);
  }

  return (
    <Drawer
      open={open}
      onClose={() => {
        onClose();
        setResults({});
      }}
      title="Change several inboxes"
      subtitle="Leave a box empty to keep each inbox's own value."
      footer={
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">
            {picked.length} picked · {changes} change{changes === 1 ? "" : "s"}
          </span>
          <Button onClick={() => void apply()} disabled={busy || picked.length === 0 || changes === 0}>
            {busy ? "Changing…" : `Apply to ${picked.length || ""} inbox${picked.length === 1 ? "" : "es"}`.replace("  ", " ")}
          </Button>
        </div>
      }
    >
      <div className="grid gap-6">
        <fieldset className="grid gap-2">
          <legend className="mb-2 flex w-full items-center justify-between text-[13px] font-semibold">
            Inboxes
            <button type="button" className="text-xs font-semibold text-brand hover:underline" onClick={() => setPicked(picked.length === inboxes.length ? [] : inboxes.map((m) => m.id))}>
              {picked.length === inboxes.length ? "Pick none" : "Pick all"}
            </button>
          </legend>
          <ul className="grid max-h-64 gap-1 overflow-auto rounded-xl border p-1.5">
            {inboxes.map((m) => (
              <li key={m.id}>
                <label className="flex cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-sm hover:bg-accent">
                  <input type="checkbox" checked={picked.includes(m.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, m.id] : picked.filter((x) => x !== m.id))} />
                  <span className="min-w-0 flex-1 truncate">{m.address}</span>
                  {results[m.id] ? (
                    <span className={cn("shrink-0 text-xs", results[m.id] === "Changed" ? "text-success" : "text-destructive")}>{results[m.id]}</span>
                  ) : (
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{m.dailyCap}/day</span>
                  )}
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Emails per day" type="number" min={1} max={500} placeholder="Keep" value={values.dailyCap} onChange={setValue("dailyCap")} />
          <Field label="Shortest gap (s)" type="number" min={20} placeholder="Keep" value={values.minGapSeconds} onChange={setValue("minGapSeconds")} />
          <Field label="Longest gap (s)" type="number" min={20} placeholder="Keep" value={values.maxGapSeconds} onChange={setValue("maxGapSeconds")} />
        </div>
        <Field label="Forward replies to" type="email" placeholder="Keep" value={values.forwardTo} onChange={setValue("forwardTo")} />
        <Field label="Reply-to address" type="email" placeholder="Keep" value={values.replyTo} onChange={setValue("replyTo")} />
        <label className="grid gap-1.5">
          <span className="text-[13px] font-semibold">Signature</span>
          <textarea rows={3} className="w-full border px-3 py-2 text-sm" placeholder="Keep each inbox's own" value={values.signature} onChange={setValue("signature")} />
        </label>
        <label className="grid gap-1.5">
          <span className="text-[13px] font-semibold">Switch</span>
          <select className="h-10 w-full border px-3 text-sm" value={values.status} onChange={setValue("status")}>
            <option value="">Keep as it is</option>
            <option value="active">On (each inbox still needs a passing DNS check)</option>
            <option value="paused">Off</option>
          </select>
        </label>
      </div>
    </Drawer>
  );
}

type Schedule = { timezone: string; dates: string[]; mailboxes: Record<string, Record<string, { sent: number; scheduled: number; waiting: number }>> };

/** Each inbox's booked emails per day in the owner's time zone: sent, approved, and waiting for approval. */
function ScheduleCard({ inboxes }: { inboxes: Inbox[] }) {
  const schedule = useQuery({ queryKey: ["mailbox-schedule"], queryFn: () => api<Schedule>("/mailboxes/schedule?days=7"), refetchInterval: 60_000 });
  const data = schedule.data;
  if (!data) return null;
  const dates = data.dates.slice(0, 7);
  const day = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", timeZone: "UTC" });
  const totals = dates.map((d) => inboxes.reduce((sum, m) => sum + Object.values(data.mailboxes[m.id]?.[d] ?? {}).reduce((a, b) => a + b, 0), 0));
  const booked = (m: Inbox, d: string | undefined) => (d ? Object.values(data.mailboxes[m.id]?.[d] ?? {}).reduce((a, b) => a + b, 0) : 0);
  const idleOff = (m: Inbox) => m.status !== "active" && booked(m, dates[0]) + booked(m, dates[1]) === 0;

  return (
    <Card title="Next 7 days" description={`Emails each inbox has sent or has booked, by day (${data.timezone.replace(/_/g, " ")}). Waiting ones still need your approval.`}>
      {/* On a phone: today and tomorrow per inbox. The full week is the table below, from tablet width up. */}
      {/* Phone: one row per inbox; switched-off inboxes with nothing booked fold into one line. */}
      <ul className="divide-y text-sm md:hidden">
        {inboxes.filter((m) => !idleOff(m)).map((m) => {
          const at = (d: string | undefined) => (d ? (data.mailboxes[m.id]?.[d] ?? { sent: 0, scheduled: 0, waiting: 0 }) : { sent: 0, scheduled: 0, waiting: 0 });
          const today = at(dates[0]);
          const next = at(dates[1]);
          const cap = m.capToday || m.dailyCap;
          return (
            <li key={m.id} className="grid gap-1.5 py-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="min-w-0 truncate font-medium">
                  {m.address}
                  {m.status !== "active" ? <span className="ml-1.5 font-normal text-muted-foreground">(off)</span> : null}
                </span>
                <span className="shrink-0 tabular-nums">
                  {today.sent + today.scheduled + today.waiting}
                  <span className="text-muted-foreground"> / {cap} today</span>
                </span>
              </div>
              <span className="flex h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
                <span className="bg-foreground/70" style={{ width: `${Math.min(100, (today.sent / Math.max(cap, 1)) * 100)}%` }} />
                <span className="bg-brand" style={{ width: `${Math.min(100, (today.scheduled / Math.max(cap, 1)) * 100)}%` }} />
                <span className="bg-warning" style={{ width: `${Math.min(100, (today.waiting / Math.max(cap, 1)) * 100)}%` }} />
              </span>
              <span className="text-[13px] text-muted-foreground">
                {today.sent} sent, {today.scheduled} booked{today.waiting ? `, ${today.waiting} waiting` : ""} · Tomorrow: {next.sent + next.scheduled + next.waiting}
              </span>
            </li>
          );
        })}
        {inboxes.some(idleOff) ? (
          <li className="py-2.5 text-[13px] text-muted-foreground">
            {inboxes.filter(idleOff).length} switched off with nothing booked: {inboxes.filter(idleOff).map((m) => m.address.split("@")[0]).join(", ")}
          </li>
        ) : null}
        {inboxes.length > 1 ? (
          <li className="flex justify-between py-2.5 font-semibold">
            <span>All inboxes today</span>
            <span className="tabular-nums">{totals[0]}</span>
          </li>
        ) : null}
      </ul>
      <div className="-mx-1 hidden overflow-x-auto px-1 md:block">
        <table className="w-full min-w-[640px] text-sm">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th className="py-2 pr-3 font-medium">Inbox</th>
              {dates.map((d, i) => (
                <th key={d} className={cn("px-2 py-2 text-right font-medium tabular-nums", i === 0 && "text-foreground")}>
                  {i === 0 ? "Today" : day(d)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {inboxes.map((m) => (
              <tr key={m.id}>
                <td className="max-w-56 truncate py-2 pr-3" title={m.address}>
                  {m.address}
                  {m.status !== "active" ? <span className="ml-1.5 text-muted-foreground">(off)</span> : null}
                </td>
                {dates.map((d, i) => {
                  const cell = data.mailboxes[m.id]?.[d] ?? { sent: 0, scheduled: 0, waiting: 0 };
                  const total = cell.sent + cell.scheduled + cell.waiting;
                  const cap = i === 0 ? m.capToday : m.dailyCap;
                  const label = `${cell.sent} sent, ${cell.scheduled} approved, ${cell.waiting} waiting for approval${cap ? ` (limit about ${cap})` : ""}`;
                  return (
                    <td key={d} className="px-2 py-2 text-right" title={label}>
                      <span className={cn("tabular-nums", total === 0 && "text-muted-foreground/60")}>{total}</span>
                      <span className="sr-only"> ({label})</span>
                      <span className="mt-1 ml-auto flex h-1 w-12 overflow-hidden rounded-full bg-muted" aria-hidden>
                        <span className="bg-foreground/70" style={{ width: `${Math.min(100, (cell.sent / Math.max(cap, 1)) * 100)}%` }} />
                        <span className="bg-brand" style={{ width: `${Math.min(100, (cell.scheduled / Math.max(cap, 1)) * 100)}%` }} />
                        <span className="bg-warning" style={{ width: `${Math.min(100, (cell.waiting / Math.max(cap, 1)) * 100)}%` }} />
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          {inboxes.length > 1 ? (
            <tfoot>
              <tr className="border-t font-medium">
                <td className="py-2 pr-3">All inboxes</td>
                {totals.map((t, i) => (
                  <td key={dates[i]} className="px-2 py-2 text-right tabular-nums">
                    {t}
                  </td>
                ))}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
      <div className="flex flex-wrap gap-4 text-xs text-muted-foreground" aria-hidden>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-foreground/70" /> Sent
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-brand" /> Approved
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-warning" /> Waiting for you
        </span>
      </div>
    </Card>
  );
}

/** Adds Google Workspace / Gmail inboxes from a sheet of addresses and app passwords, one request per inbox. */
function GoogleSheetUpload({ existing, defaultForward, onDone }: { existing: string[]; defaultForward: string; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [found, setFound] = useState<{ fileName: string; inboxes: SheetInbox[]; problems: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, string>>({});
  const [forwardTo, setForwardTo] = useState(defaultForward);
  const fresh = found?.inboxes.filter((i) => !existing.includes(i.address)) ?? [];

  async function readFile(file: File) {
    setError(null);
    setResults({});
    try {
      if (/\.xls$/i.test(file.name)) throw new Error("Old .xls files are not supported. Save the sheet as .xlsx or .csv first.");
      const sheet = /\.xlsx$/i.test(file.name) ? parseXlsx(new Uint8Array(await file.arrayBuffer())) : parseCsv(await file.text());
      setFound({ fileName: file.name, ...readInboxSheet(sheet) });
    } catch (err) {
      setFound(null);
      setError(err instanceof Error ? err.message : "Could not read that file.");
    }
  }

  async function addAll() {
    setBusy(true);
    const outcome: Record<string, string> = {};
    for (const inbox of fresh) {
      try {
        await api("/mailboxes", {
          method: "POST",
          body: {
            address: inbox.address,
            fromName: inbox.fromName,
            connector: "smtp_imap",
            smtpImap: { ...GOOGLE_SERVERS, username: inbox.address, password: inbox.appPassword },
            dkimSelector: "google",
            forwardTo: forwardTo.trim() || undefined,
          },
        });
        outcome[inbox.address] = "Added";
      } catch (err) {
        outcome[inbox.address] = errorText(err);
      }
      setResults({ ...outcome });
    }
    setBusy(false);
    await queryClient.invalidateQueries({ queryKey: ["mailboxes"] });
    const added = Object.values(outcome).filter((r) => r === "Added").length;
    if (added === fresh.length) {
      toast.success(`${added} ${added === 1 ? "inbox" : "inboxes"} added. Run each one's DNS check next.`);
      onDone();
    } else toast.error(`${added} of ${fresh.length} added. The others say why below.`);
  }

  return (
    <Card title="Upload Google inboxes">
      <div className="grid gap-4">
        <p className="text-sm text-muted-foreground">
          A sheet with each inbox's email address and its 16-letter Google app password. A name column is optional; without one, the name is taken from the address. A
          column with the normal Google password is ignored. The file is read in your browser and each app password is stored encrypted.
        </p>
        {found === null ? (
          <label
            htmlFor="inbox-file"
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={async (e: DragEvent<HTMLLabelElement>) => {
              e.preventDefault();
              setDragging(false);
              const file = e.dataTransfer.files?.[0];
              if (file) await readFile(file);
            }}
            className={cn("grid cursor-pointer place-items-center gap-2 rounded-xl border border-dashed px-6 py-10 text-center transition-colors hover:bg-accent/50", dragging ? "border-brand bg-brand/5" : "bg-muted/30")}
          >
            <span className="grid size-10 place-items-center rounded-full bg-card text-muted-foreground shadow-xs ring-1 ring-border">
              <FileSpreadsheet className="size-5" aria-hidden />
            </span>
            <span className="text-sm font-medium">Drop the sheet here, or tap to choose it</span>
            <span className="text-xs text-muted-foreground">.xlsx or .csv, one inbox per row</span>
            <input
              id="inbox-file"
              type="file"
              accept=".xlsx,.csv,text/csv"
              className="sr-only"
              onChange={async (e: ChangeEvent<HTMLInputElement>) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) await readFile(file);
              }}
            />
          </label>
        ) : (
          <>
            <p className="text-sm">
              <span className="font-medium">{found.fileName}</span>: {found.inboxes.length} {found.inboxes.length === 1 ? "inbox" : "inboxes"} found
              {found.inboxes.length - fresh.length > 0 ? `, ${found.inboxes.length - fresh.length} already added` : ""}.
            </p>
            {found.inboxes.length > 0 ? (
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">Address</th>
                      <th className="px-3 py-2 font-medium">Name shown</th>
                      <th className="px-3 py-2 font-medium">App password</th>
                      <th className="px-3 py-2 font-medium">Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {found.inboxes.map((inbox) => (
                      <tr key={inbox.address} className="border-t">
                        <td className="px-3 py-2">{inbox.address}</td>
                        <td className="px-3 py-2">{inbox.fromName}</td>
                        <td className="px-3 py-2 text-muted-foreground">Found</td>
                        <td className="px-3 py-2">{existing.includes(inbox.address) ? <span className="text-muted-foreground">Already added</span> : (results[inbox.address] ?? "")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {found.problems.length > 0 ? (
              <Notice tone="warn">
                {found.problems.map((p) => (
                  <span key={p} className="block">
                    {p}
                  </span>
                ))}
              </Notice>
            ) : null}
          </>
        )}
        {error ? <Notice>{error}</Notice> : null}
        {found && fresh.length > 0 ? (
          <Field
            label="Forward replies to"
            type="email"
            placeholder="you@yourdomain.com"
            hint="Every reply these inboxes get is also sent here, from the inbox itself. Reply to the copy and it goes to the person who wrote."
            value={forwardTo}
            onChange={(e) => setForwardTo(e.target.value)}
          />
        ) : null}
        <div className="flex gap-2">
          {found && fresh.length > 0 ? (
            <Button onClick={addAll} disabled={busy}>
              {busy ? "Adding…" : `Add ${fresh.length} ${fresh.length === 1 ? "inbox" : "inboxes"}`}
            </Button>
          ) : null}
          {found && !busy ? (
            <Button variant="ghost" onClick={() => setFound(null)}>
              Choose another file
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onDone} disabled={busy}>
            Cancel
          </Button>
        </div>
      </div>
    </Card>
  );
}

const GOOGLE_APP_PASSWORD = "google_app_password";
const GOOGLE_SERVERS = { smtpHost: "smtp.gmail.com", smtpPort: 465, smtpSecure: "tls", imapHost: "imap.gmail.com", imapPort: 993 } as const;

function AddInboxForm({ connectors, onDone }: { connectors: string[]; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    address: "",
    fromName: "",
    connector: connectors[0] ?? "smtp2go",
    apiKey: "",
    forwardTo: "",
    dkimSelector: "",
    smtpHost: "",
    smtpPort: "465",
    imapHost: "",
    username: "",
    password: "",
  });
  const [isSeed, setIsSeed] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const isSmtp2go = form.connector === "smtp2go";
  // "google" is a form-only choice: an SMTP + IMAP inbox with Google's servers filled in.
  const isGoogle = form.connector === GOOGLE_APP_PASSWORD;
  const isSmtpImap = form.connector === "smtp_imap" || isGoogle;

  const create = useMutation({
    mutationFn: () =>
      api<{ id: string }>("/mailboxes", {
        method: "POST",
        body: {
          address: form.address,
          fromName: form.fromName,
          connector: isGoogle ? "smtp_imap" : form.connector,
          apiKey: isSmtp2go ? form.apiKey || undefined : undefined,
          smtpImap: isGoogle
            ? { ...GOOGLE_SERVERS, username: form.address.trim(), password: form.password.replace(/\s+/g, "") }
            : isSmtpImap
            ? { smtpHost: form.smtpHost, smtpPort: Number(form.smtpPort), smtpSecure: form.smtpPort === "465" ? "tls" : "starttls", imapHost: form.imapHost, imapPort: 993, username: form.username || form.address, password: form.password }
            : undefined,
          forwardTo: form.forwardTo || undefined,
          dkimSelector: isGoogle ? form.dkimSelector || "google" : form.dkimSelector,
          isSeed,
        },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["mailboxes"] });
      toast.success("Inbox added. Run its DNS check next.");
      onDone();
    },
    onError: (err) => {
      setErrors(err instanceof ApiError ? Object.fromEntries(err.fields.map((f) => [f.path, f.message])) : {});
      toast.error(errorText(err));
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    create.mutate();
  }

  return (
    <Card title="Add an inbox">
      <form onSubmit={submit} className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Sending address" type="email" placeholder="hello@yourdomain.com" required autoFocus value={form.address} onChange={set("address")} error={errors.address} />
          <Field label="Name shown to recipients" placeholder="Alex" value={form.fromName} onChange={set("fromName")} error={errors.fromName} />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor="connector" className="text-sm font-medium">
            How it sends
          </label>
          <select id="connector" className="h-9 border px-3 text-sm" value={form.connector} onChange={set("connector")}>
            {connectors.map((c) => (
              <option key={c} value={c}>
                {CONNECTOR_LABEL[c] ?? c}
              </option>
            ))}
            {connectors.includes("smtp_imap") ? <option value={GOOGLE_APP_PASSWORD}>Google Workspace or Gmail (app password)</option> : null}
          </select>
          <p className="text-sm text-muted-foreground">
            {isGoogle
              ? "Google's servers are filled in for you. You only need the inbox's app password."
              : "For Gmail or Google Workspace, pick \"Google Workspace or Gmail (app password)\". For Outlook or Microsoft 365, use the sign-in buttons at the bottom of this page."}
          </p>
        </div>
        {isGoogle ? (
          <Field
            label="App password"
            type="password"
            autoComplete="off"
            placeholder="16 letters from Google"
            hint="Create it at myaccount.google.com/apppasswords while signed in as this inbox (2-Step Verification must be on). Stored encrypted. Never shown again."
            required
            value={form.password}
            onChange={set("password")}
            error={errors["smtpImap.password"]}
          />
        ) : isSmtpImap ? (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Outgoing server (SMTP)" placeholder="smtp.zoho.com" required value={form.smtpHost} onChange={set("smtpHost")} error={errors["smtpImap.smtpHost"]} />
              <div className="grid content-start gap-1.5">
                <label htmlFor="smtp-port" className="text-sm font-medium">
                  SMTP port
                </label>
                <select id="smtp-port" className="h-9 border px-3 text-sm" value={form.smtpPort} onChange={set("smtpPort")}>
                  <option value="465">465 (TLS)</option>
                  <option value="587">587 (STARTTLS)</option>
                </select>
              </div>
              <Field label="Incoming server (IMAP, port 993)" placeholder="imap.zoho.com" required value={form.imapHost} onChange={set("imapHost")} error={errors["smtpImap.imapHost"]} />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Username" placeholder="Usually the full email address" value={form.username} onChange={set("username")} error={errors["smtpImap.username"]} />
              <Field label="Password or app password" type="password" autoComplete="off" hint="Stored encrypted. Never shown again." required value={form.password} onChange={set("password")} error={errors["smtpImap.password"]} />
            </div>
            <Field label="DKIM selector" hint="From your mail host's DNS settings. Needed for the DNS check." value={form.dkimSelector} onChange={set("dkimSelector")} error={errors.dkimSelector} />
          </>
        ) : null}
        {isSmtpImap ? (
          <Field
            label="Forward replies to"
            type="email"
            placeholder="you@yourdomain.com"
            hint="Optional. Every reply this inbox gets is also sent here, from the inbox itself."
            value={form.forwardTo}
            onChange={set("forwardTo")}
            error={errors.forwardTo}
          />
        ) : null}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={isSeed} onChange={(e) => setIsSeed(e.target.checked)} />
          Seed inbox: only receives placement tests and warm-up, never sends campaign email
        </label>
        {isSmtp2go ? (
          <>
            <Field
              label="SMTP2GO API key"
              type="password"
              autoComplete="off"
              hint="Stored encrypted. It is never shown again after saving."
              required
              value={form.apiKey}
              onChange={set("apiKey")}
              error={errors.apiKey}
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Forward replies to"
                type="email"
                placeholder="you@gmail.com"
                hint="The app reads each reply, then passes it on here."
                required
                value={form.forwardTo}
                onChange={set("forwardTo")}
                error={errors.forwardTo}
              />
              <Field
                label="DKIM selector"
                placeholder="s1234567"
                hint="From SMTP2GO's Verified Senders page. Needed for the DNS check."
                value={form.dkimSelector}
                onChange={set("dkimSelector")}
                error={errors.dkimSelector}
              />
            </div>
          </>
        ) : null}
        <div className="flex gap-2">
          <Button type="submit" disabled={create.isPending}>
            {create.isPending ? "Adding…" : "Add inbox"}
          </Button>
          <Button variant="ghost" onClick={onDone}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

function InboxCard({ inbox }: { inbox: Inbox }) {
  const queryClient = useQueryClient();
  const [panel, setPanel] = useState<"none" | "test" | "edit">("none");
  const [confirmRetire, setConfirmRetire] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["mailboxes"] });
  const report = inbox.domain.dnsReport;

  const checkDns = useMutation({
    mutationFn: () => api<DnsReport>(`/mailboxes/${inbox.id}/check-dns`, { method: "POST" }),
    onSuccess: async (r) => {
      await refresh();
      if (r.overall === "pass") toast.success("DNS check passed");
      else toast.message(r.overall === "fail" ? "DNS check found problems" : "DNS check finished with warnings");
    },
    onError: (err) => toast.error(errorText(err)),
  });

  const health = useMutation({
    mutationFn: () => api<{ ok: boolean; error?: string }>(`/mailboxes/${inbox.id}/health`, { method: "POST" }),
    onSuccess: async (r) => {
      await refresh();
      if (r.ok) toast.success("Connection works");
      else toast.error(r.error ?? "Connection failed");
    },
    onError: (err) => toast.error(errorText(err)),
  });

  const setStatus = useMutation({
    mutationFn: (status: Inbox["status"]) => api(`/mailboxes/${inbox.id}`, { method: "PATCH", body: { status } }),
    onSuccess: async () => {
      setConfirmRetire(false);
      await refresh();
    },
    onError: (err) => toast.error(errorText(err)),
  });

  return (
    <section className="lift animate-fade-up rounded-2xl border bg-card p-5 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-full bg-gradient-to-br from-brand to-violet text-sm font-bold text-white uppercase shadow-brand" aria-hidden>
            {(inbox.fromName || inbox.address).slice(0, 1)}
          </span>
          <div className="min-w-0">
          <h2 className="truncate text-[15px] font-bold">{inbox.address}</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {inbox.fromName ? `${inbox.fromName} · ` : ""}
            {CONNECTOR_LABEL[inbox.connector] ?? inbox.connector}
          </p>
          </div>
        </div>
        <span className="flex gap-1.5">
          {inbox.isSeed ? <Badge>Seed</Badge> : null}
          <Badge tone={STATUS_TONE[inbox.status]} live={inbox.status === "active"}>
            {STATUS_LABEL[inbox.status]}
          </Badge>
        </span>
      </div>

      {inbox.statusReason && inbox.status !== "active" ? <p className="mt-3 text-sm">{inbox.statusReason}</p> : null}
      {inbox.lastError ? <p className="mt-3 text-sm text-destructive">Last error: {inbox.lastError}</p> : null}

      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-4">
        <Stat label="Sent, last 24 h" value={`${inbox.sentLast24h} of ${inbox.capToday}${inbox.capToday < inbox.dailyCap * 0.8 ? ` (ramping up to ${inbox.dailyCap})` : ""}`} />
        <Stat label="Gap between sends" value={`${inbox.minGapSeconds}–${inbox.maxGapSeconds} s`} />
        <Stat label="Replies forwarded to" value={inbox.forwardTo ?? "Nowhere"} />
        <Stat label="DNS" value={report ? CHECK_LABEL[report.overall] : "Not checked"} />
      </dl>

      {report ? (
        <details className="group mt-4 rounded-lg border bg-muted/40 text-sm" open={report.overall === "fail" ? true : undefined}>
          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1.5 px-3.5 py-2.5 select-none [&::-webkit-details-marker]:hidden">
            <span className="font-medium">DNS checks</span>
            {Object.entries(report.checks).map(([key, check]) => (
              <Badge key={key} tone={CHECK_TONE[check.status]}>
                {check.title}
              </Badge>
            ))}
            <span className="ml-auto text-xs text-muted-foreground">
              {new Date(report.checkedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
              <span className="group-open:hidden"> · Details</span>
              <span className="hidden group-open:inline"> · Hide</span>
            </span>
          </summary>
          <ul className="grid gap-3 border-t px-3.5 py-3">
            {Object.entries(report.checks).map(([key, check]) => (
              <li key={key} className="grid gap-1 sm:grid-cols-[11rem_1fr]">
                <span className="flex items-center gap-2 font-medium">{check.title}</span>
                <span>
                  {check.detail}
                  {check.fix ? <span className="block text-muted-foreground">Fix: {check.fix}</span> : null}
                </span>
              </li>
            ))}
            <li className="text-xs text-muted-foreground">Checked {new Date(report.checkedAt).toLocaleString()}</li>
          </ul>
        </details>
      ) : null}

      {/* Phone: on/off and Edit up front, the rest in a menu; Retire still asks first. */}
      <div className="mt-4 flex gap-2 md:hidden">
        {inbox.status === "active" ? (
          <Button
            variant="outline"
            className="flex-1"
            onClick={() => {
              if (window.confirm(`Switch ${inbox.address} off? It stops sending until you switch it back on.`)) setStatus.mutate("paused");
            }}
            disabled={setStatus.isPending}
          >
            Switch off
          </Button>
        ) : inbox.status === "retired" ? (
          <Button variant="outline" className="flex-1" onClick={() => setStatus.mutate("paused")} disabled={setStatus.isPending}>
            Un-retire (stays off)
          </Button>
        ) : !report || report.overall === "fail" || Date.now() - report.checkedAt > 7 * 24 * 3600_000 ? (
          // It can only switch on with a recent, passing DNS report, so that check comes first.
          <Button className="flex-1" onClick={() => checkDns.mutate()} disabled={checkDns.isPending}>
            {checkDns.isPending ? "Checking DNS…" : "Check DNS"}
          </Button>
        ) : (
          <Button className="flex-1" onClick={() => setStatus.mutate("active")} disabled={setStatus.isPending}>
            Switch on
          </Button>
        )}
        <Button variant="outline" className="flex-1" onClick={() => setPanel(panel === "edit" ? "none" : "edit")}>
          Edit
        </Button>
        <Menu
          label="More inbox actions"
          triggerClassName={buttonClass("outline", "md", "w-11 px-0")}
          trigger={<Ellipsis aria-hidden />}
          items={[
            { label: checkDns.isPending ? "Checking DNS…" : "Check DNS", onSelect: () => checkDns.mutate(), disabled: checkDns.isPending },
            { label: health.isPending ? "Checking…" : "Check connection", onSelect: () => health.mutate(), disabled: health.isPending },
            ...(inbox.status !== "retired" ? ([{ label: "Send a test", onSelect: () => setPanel(panel === "test" ? "none" : "test") }, "separator", { label: "Retire…", tone: "danger", onSelect: () => setConfirmRetire(true) }] as MenuItem[]) : []),
          ]}
        />
      </div>
      {confirmRetire ? (
        <div className="mt-2 flex gap-2 md:hidden">
          <Button variant="danger" className="flex-1" onClick={() => setStatus.mutate("retired")} disabled={setStatus.isPending}>
            Yes, retire it
          </Button>
          <Button variant="ghost" className="flex-1" onClick={() => setConfirmRetire(false)}>
            Keep it
          </Button>
        </div>
      ) : null}
      <div className="mt-4 hidden flex-wrap gap-2 md:flex">
        <Button size="sm" variant="outline" onClick={() => checkDns.mutate()} disabled={checkDns.isPending}>
          {checkDns.isPending ? "Checking DNS…" : "Check DNS"}
        </Button>
        <Button size="sm" variant="outline" onClick={() => health.mutate()} disabled={health.isPending}>
          {health.isPending ? "Checking…" : "Check connection"}
        </Button>
        {inbox.status !== "retired" ? (
          <Button size="sm" variant="outline" onClick={() => setPanel(panel === "test" ? "none" : "test")}>
            Send a test
          </Button>
        ) : null}
        <Button size="sm" variant="outline" onClick={() => setPanel(panel === "edit" ? "none" : "edit")}>
          Edit
        </Button>
        {inbox.status === "active" ? (
          <Button size="sm" variant="outline" onClick={() => setStatus.mutate("paused")} disabled={setStatus.isPending}>
            Switch off
          </Button>
        ) : inbox.status === "retired" ? (
          <Button size="sm" variant="outline" onClick={() => setStatus.mutate("paused")} disabled={setStatus.isPending}>
            Un-retire (stays off)
          </Button>
        ) : (
          <Button size="sm" onClick={() => setStatus.mutate("active")} disabled={setStatus.isPending}>
            Switch on
          </Button>
        )}
        {inbox.status !== "retired" ? (
          confirmRetire ? (
            <>
              <Button size="sm" variant="danger" onClick={() => setStatus.mutate("retired")} disabled={setStatus.isPending}>
                Yes, retire it
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmRetire(false)}>
                Keep it
              </Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => setConfirmRetire(true)}>
              Retire
            </Button>
          )
        ) : null}
      </div>

      {panel === "test" ? <TestSend inbox={inbox} onDone={refresh} /> : null}
      {panel === "edit" ? <EditInbox inbox={inbox} onDone={() => setPanel("none")} /> : null}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="truncate font-medium">{value}</dd>
    </div>
  );
}

function TestSend({ inbox, onDone }: { inbox: Inbox; onDone: () => void }) {
  const [to, setTo] = useState(inbox.forwardTo ?? "");
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const send = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; error?: string; kind?: string; dryRun: boolean }>(`/mailboxes/${inbox.id}/test-send`, { method: "POST", body: { to } }),
    onSuccess: (r) => {
      setResult(
        r.ok
          ? { ok: true, text: r.dryRun ? "Dry run: recorded, nothing was sent." : `Sent to ${to}. Check that inbox, and its spam folder.` }
          : {
              ok: false,
              text:
                r.kind === "unknown"
                  ? `No clear answer from the provider (${r.error}). The email may or may not have gone out, so it was not retried.`
                  : `Not sent: ${r.error}`,
            },
      );
      onDone();
    },
    onError: (err) => setResult({ ok: false, text: errorText(err) }),
  });

  return (
    <form
      className="mt-4 grid gap-3 border-t pt-4"
      onSubmit={(e) => {
        e.preventDefault();
        setResult(null);
        send.mutate();
      }}
    >
      <Field
        label="Send one test email to"
        type="email"
        hint={inbox.connector === "dryrun" ? "This inbox is a dry run, so nothing leaves the app." : "This sends one real email from this inbox."}
        required
        value={to}
        onChange={(e) => setTo(e.target.value)}
      />
      {result ? <Notice tone={result.ok ? "info" : "error"}>{result.text}</Notice> : null}
      <div>
        <Button type="submit" disabled={send.isPending}>
          {send.isPending ? "Sending…" : "Send test email"}
        </Button>
      </div>
    </form>
  );
}

function EditInbox({ inbox, onDone }: { inbox: Inbox; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    fromName: inbox.fromName,
    forwardTo: inbox.forwardTo ?? "",
    replyTo: inbox.replyTo ?? "",
    signature: inbox.signature ?? "",
    dkimSelector: inbox.domain.dkimSelector ?? "",
    trackingHost: inbox.domain.trackingHost ?? "",
    dailyCap: String(inbox.dailyCap),
    minGapSeconds: String(inbox.minGapSeconds),
    maxGapSeconds: String(inbox.maxGapSeconds),
    apiKey: "",
    smtpHost: "",
    smtpPort: "465",
    imapHost: "",
    username: "",
    password: "",
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  // The server login is replaced whole, and only when a new password is typed: the saved one is never sent back.
  const newLogin = inbox.connector === "smtp_imap" && form.password !== "";

  const save = useMutation({
    mutationFn: () =>
      api(`/mailboxes/${inbox.id}`, {
        method: "PATCH",
        body: {
          fromName: form.fromName,
          forwardTo: form.forwardTo,
          replyTo: form.replyTo,
          signature: form.signature,
          dkimSelector: form.dkimSelector,
          trackingHost: form.trackingHost,
          dailyCap: Number(form.dailyCap),
          minGapSeconds: Number(form.minGapSeconds),
          maxGapSeconds: Number(form.maxGapSeconds),
          apiKey: form.apiKey || undefined,
          smtpImap: newLogin
            ? {
                smtpHost: form.smtpHost,
                smtpPort: Number(form.smtpPort),
                smtpSecure: form.smtpPort === "465" ? "tls" : "starttls",
                imapHost: form.imapHost,
                imapPort: 993,
                username: form.username || inbox.address,
                password: form.password,
              }
            : undefined,
        },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["mailboxes"] });
      toast.success("Inbox saved");
      onDone();
    },
    onError: (err) => {
      setErrors(err instanceof ApiError ? Object.fromEntries(err.fields.map((f) => [f.path, f.message])) : {});
      toast.error(errorText(err));
    },
  });

  return (
    <form
      className="mt-4 grid gap-4 border-t pt-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Name shown to recipients" value={form.fromName} onChange={set("fromName")} error={errors.fromName} />
        <Field label="Forward replies to" type="email" value={form.forwardTo} onChange={set("forwardTo")} error={errors.forwardTo} />
        <Field label="DKIM selector" value={form.dkimSelector} onChange={set("dkimSelector")} error={errors.dkimSelector} />
        <Field label="Emails per day" type="number" min={1} max={500} value={form.dailyCap} onChange={set("dailyCap")} error={errors.dailyCap} />
        <Field label="Shortest gap (seconds)" type="number" min={20} value={form.minGapSeconds} onChange={set("minGapSeconds")} error={errors.minGapSeconds} />
        <Field label="Longest gap (seconds)" type="number" min={20} value={form.maxGapSeconds} onChange={set("maxGapSeconds")} error={errors.maxGapSeconds} />
      </div>
      <Field
        label="Reply-to address (optional)"
        type="email"
        hint="Replies go here instead of to this inbox. Leave empty to keep replies in this inbox, which is what the reply tracking expects."
        value={form.replyTo}
        onChange={set("replyTo")}
        error={errors.replyTo}
      />
      <div className="grid gap-1.5">
        <label htmlFor={`signature-${inbox.id}`} className="text-sm font-medium">
          Signature (optional)
        </label>
        <textarea
          id={`signature-${inbox.id}`}
          className="min-h-20 border px-3 py-2 text-sm"
          maxLength={1000}
          placeholder={"Alex\nyourcompany.com"}
          value={form.signature}
          onChange={set("signature")}
          aria-describedby={`signature-${inbox.id}-hint`}
        />
        <p id={`signature-${inbox.id}-hint`} className="text-sm text-muted-foreground">
          Added under every campaign email from this inbox, above the opt-out line, unless the email already ends with it. Merge tags such as {"{{sender_name}}"} work here.
        </p>
        {errors.signature ? <p className="text-sm text-destructive">{errors.signature}</p> : null}
      </div>
      <Field
        label="Tracking address (optional)"
        placeholder={`go.${inbox.domain.name}`}
        hint="A name on this same domain that points at the app. Needed for click tracking through a redirect and for the one-click unsubscribe link. Leave empty to send plain links."
        value={form.trackingHost}
        onChange={set("trackingHost")}
        error={errors.trackingHost}
      />
      {inbox.connector === "smtp2go" ? (
        <Field
          label="Replace the API key"
          type="password"
          autoComplete="off"
          hint={inbox.hasCredentials ? "A key is saved. Leave this empty to keep it." : "No key saved yet."}
          value={form.apiKey}
          onChange={set("apiKey")}
          error={errors.apiKey}
        />
      ) : null}
      {inbox.connector === "smtp_imap" ? (
        <fieldset className="grid gap-3 rounded-lg border p-3">
          <legend className="px-1 text-sm font-medium">Replace the server login</legend>
          <p className="text-sm text-muted-foreground">
            {inbox.hasCredentials ? "A login is saved. Leave the password empty to keep it." : "No login saved yet."} To change it, fill in every field: the saved one is never shown.
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Outgoing server (SMTP)" placeholder="smtp.zoho.com" required={newLogin} value={form.smtpHost} onChange={set("smtpHost")} error={errors["smtpImap.smtpHost"]} />
            <div className="grid content-start gap-1.5">
              <label htmlFor={`smtp-port-${inbox.id}`} className="text-sm font-medium">
                SMTP port
              </label>
              <select id={`smtp-port-${inbox.id}`} className="h-9 border px-3 text-sm" value={form.smtpPort} onChange={set("smtpPort")}>
                <option value="465">465 (TLS)</option>
                <option value="587">587 (STARTTLS)</option>
              </select>
            </div>
            <Field label="Incoming server (IMAP, port 993)" placeholder="imap.zoho.com" required={newLogin} value={form.imapHost} onChange={set("imapHost")} error={errors["smtpImap.imapHost"]} />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Username" placeholder={inbox.address} value={form.username} onChange={set("username")} error={errors["smtpImap.username"]} />
            <Field label="New password or app password" type="password" autoComplete="new-password" value={form.password} onChange={set("password")} error={errors["smtpImap.password"]} />
          </div>
        </fieldset>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** After a Google or Microsoft sign-in the app returns here with ?connected= or ?oauth_error=. */
function OAuthResult() {
  const params = new URLSearchParams(window.location.search);
  const connected = params.get("connected");
  const error = params.get("oauth_error");
  if (connected) return <Notice tone="info">{connected} is connected. Run its DNS check, then switch it on.</Notice>;
  if (error) return <Notice>Sign-in did not finish: {error}</Notice>;
  return null;
}

function Smtp2goMeter({ usage }: { usage: { sent: number; quota: number; since: number } }) {
  const pct = usage.sent / usage.quota;
  const month = new Date(usage.since).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" });
  return (
    <div className="mb-4 animate-fade-up rounded-2xl border bg-card px-5 py-4 shadow-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="font-medium">SMTP2GO in {month}</span>
        <span className="text-muted-foreground tabular-nums">
          {usage.sent.toLocaleString()} of {usage.quota.toLocaleString()} sent by this app
        </span>
      </div>
      <Progress value={usage.sent} max={usage.quota} className={cn("mt-2.5", pct >= 0.9 && "[&>div]:bg-none [&>div]:bg-destructive", pct >= 0.75 && pct < 0.9 && "[&>div]:bg-none [&>div]:bg-warning")} />
      {pct >= 0.9 ? <p className="mt-2 text-xs text-destructive">Nearly out. SMTP2GO stops sending at the limit; slow down or raise the plan before the month ends.</p> : null}
    </div>
  );
}

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden>
      <path fill="#4285F4" d="M22.6 12.2c0-.8-.1-1.5-.2-2.2H12v4.2h5.9a5 5 0 0 1-2.2 3.3v2.7h3.6c2.1-1.9 3.3-4.8 3.3-8Z" />
      <path fill="#34A853" d="M12 23c3 0 5.5-1 7.3-2.7l-3.6-2.7c-1 .7-2.2 1-3.7 1-2.9 0-5.3-1.9-6.2-4.5H2.1v2.8A11 11 0 0 0 12 23Z" />
      <path fill="#FBBC05" d="M5.8 14.1a6.6 6.6 0 0 1 0-4.2V7.1H2.1a11 11 0 0 0 0 9.8l3.7-2.8Z" />
      <path fill="#EA4335" d="M12 5.4c1.6 0 3.1.6 4.2 1.7l3.2-3.2A11 11 0 0 0 2.1 7.1l3.7 2.8C6.7 7.3 9.1 5.4 12 5.4Z" />
    </svg>
  );
}

function MicrosoftMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden>
      <path fill="#F25022" d="M2 2h9.5v9.5H2z" />
      <path fill="#7FBA00" d="M12.5 2H22v9.5h-9.5z" />
      <path fill="#00A4EF" d="M2 12.5h9.5V22H2z" />
      <path fill="#FFB900" d="M12.5 12.5H22V22h-9.5z" />
    </svg>
  );
}
