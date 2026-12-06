import type { ReactNode } from "react";
import { Ban, ChevronDown, Download, History, Send, Upload, Users, X } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ChangeEvent, type FormEvent } from "react";
import { toast } from "sonner";
import { Badge, Button, buttonClass, Card, Field, Notice, PageHeader, Stat, StatStrip } from "@/components/ui";
import { api } from "@/lib/api";
import { parseCsv } from "../../core/leads/sheet";
import { LeadTable } from "./lead-table";
import { LeadUpload } from "./lead-upload";
import { cn } from "@/lib/utils";

type Counts = { suppressions: number; addressesEmailed: number; byKind: { direction: string; kind: string; n: number }[] };
type Suppression = { id: string; kind: "email" | "domain"; value: string; reason: string; note: string | null; createdAt: number };
type Bundle = { messages?: unknown[]; suppressions?: unknown[] };

const REASON_LABEL: Record<string, string> = {
  opt_out: "Opted out",
  bounce: "Bounced",
  complaint: "Spam complaint",
  replied: "Replied",
  manual: "Added by you",
};
const BATCH = 400;

export function LeadsPage() {
  const counts = useQuery({ queryKey: ["ledger-counts"], queryFn: () => api<Counts>("/messages/counts") });
  const leadCounts = useQuery({ queryKey: ["lead-counts"], queryFn: () => api<{ total: number }>("/leads/counts") });
  const imported = counts.data?.byKind.find((k) => k.direction === "out" && k.kind === "legacy")?.n ?? 0;
  // The upload is the first thing on an empty account; after that it waits behind a button.
  const [uploadOpen, setUploadOpen] = useState<boolean | null>(null);
  const showUpload = uploadOpen ?? leadCounts.data?.total === 0;

  return (
    <>
      <PageHeader
        title="Leads"
        description="Upload spreadsheets, see who has already been emailed, and keep the list of who must never be."
        actions={
          <Button variant={showUpload ? "outline" : "primary"} onClick={() => setUploadOpen(!showUpload)} aria-expanded={showUpload}>
            {showUpload ? <X aria-hidden /> : <Upload aria-hidden />}
            {showUpload ? "Close the upload" : "Upload leads"}
          </Button>
        }
      />
      <div className="grid min-w-0 grid-cols-1 gap-5 md:gap-6">
        <StatStrip
          label="Totals"
          items={[
            { label: "Leads", value: leadCounts.data?.total?.toLocaleString() ?? "–" },
            { label: "Emailed", value: counts.data?.addressesEmailed?.toLocaleString() ?? "–" },
            { label: "Imported", value: counts.data ? imported.toLocaleString() : "–" },
            { label: "Blocked", value: counts.data?.suppressions?.toLocaleString() ?? "–" },
          ]}
        />
        <section className="stagger hidden grid-cols-2 gap-3 md:grid lg:grid-cols-4">
          <Tile label="Leads" value={leadCounts.data?.total} icon={<Users />} tone="brand" />
          <Tile label="Addresses emailed so far" value={counts.data?.addressesEmailed} icon={<Send />} tone="violet" />
          <Tile label="Old sends imported" value={counts.data ? imported : undefined} icon={<History />} tone="teal" />
          <Tile label="On the do-not-contact list" value={counts.data?.suppressions} icon={<Ban />} tone="pink" />
        </section>
        {showUpload ? <LeadUpload /> : null}
        <LeadTable />
        <DoNotContact count={counts.data?.suppressions} />
      </div>
    </>
  );
}

function Tile({ label, value, icon, tone }: { label: string; value: number | undefined; icon: ReactNode; tone: "brand" | "violet" | "teal" | "pink" }) {
  return <Stat label={label} value={value === undefined ? "–" : value.toLocaleString()} icon={icon} iconTone={tone} />;
}

// Not used in the public build.
export function ImportHistory() {
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setResult(null);
    try {
      const bundle = JSON.parse(await file.text()) as Bundle;
      const messages = Array.isArray(bundle.messages) ? bundle.messages : [];
      const suppressions = Array.isArray(bundle.suppressions) ? bundle.suppressions : [];
      if (messages.length === 0 && suppressions.length === 0) {
        throw new Error("This file has no sends or suppressions in it. Use the file written by tools/import-legacy.mjs.");
      }
      let added = 0;
      let suppressed = 0;
      const total = messages.length + suppressions.length;
      for (let i = 0; i < messages.length; i += BATCH) {
        setProgress(`Importing… ${i.toLocaleString()} of ${total.toLocaleString()}`);
        const r = await api<{ messagesAdded: number }>("/import/legacy", { method: "POST", body: { messages: messages.slice(i, i + BATCH) } });
        added += r.messagesAdded;
      }
      for (let i = 0; i < suppressions.length; i += BATCH) {
        setProgress(`Importing… ${(messages.length + i).toLocaleString()} of ${total.toLocaleString()}`);
        const r = await api<{ suppressionsAdded: number }>("/import/legacy", { method: "POST", body: { suppressions: suppressions.slice(i, i + BATCH) } });
        suppressed += r.suppressionsAdded;
      }
      setResult({
        ok: true,
        text: `Done. ${added.toLocaleString()} sends and ${suppressed.toLocaleString()} do-not-contact entries were new. The rest (${(total - added - suppressed).toLocaleString()}) were already here.`,
      });
      await queryClient.invalidateQueries({ queryKey: ["ledger-counts"] });
      await queryClient.invalidateQueries({ queryKey: ["suppressions"] });
    } catch (err) {
      setResult({ ok: false, text: err instanceof Error ? err.message : "Could not read that file." });
    } finally {
      setProgress(null);
    }
  }

  return (
    <Card
      title="Import your old outreach history"
      description="Brings in every email the old scripts sent, plus opt-outs, bounces and repliers, so nobody is emailed twice and old threads can continue. Safe to run again: rows already here are skipped."
    >
      <ol className="list-decimal space-y-1 pl-5 text-sm">
        <li>
          With the external drive plugged in, run <code className="rounded bg-muted px-1">node tools/import-legacy.mjs</code> in this project.
        </li>
        <li>
          Choose the file it writes, <code className="rounded bg-muted px-1">data/legacy-import.json</code>, below.
        </li>
      </ol>
      <div>
        <label htmlFor="legacy-file" className="text-sm font-medium">
          History file
        </label>
        <input id="legacy-file" type="file" accept="application/json,.json" onChange={onFile} disabled={progress !== null} className="mt-1.5 block text-sm" />
      </div>
      {progress ? <Notice tone="info">{progress}</Notice> : null}
      {result ? <Notice tone={result.ok ? "info" : "error"}>{result.text}</Notice> : null}
    </Card>
  );
}

function DoNotContact({ count }: { count?: number }) {
  const queryClient = useQueryClient();
  // On a phone the list stays folded behind one row until it is opened.
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  // The newest ten show; the rest wait behind a button or a search, so the page stays short.
  const [showAll, setShowAll] = useState(false);
  const list = useQuery({
    queryKey: ["suppressions", search],
    queryFn: () => api<Suppression[]>(`/suppressions?limit=100&search=${encodeURIComponent(search)}`),
  });
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["suppressions"] });
    await queryClient.invalidateQueries({ queryKey: ["ledger-counts"] });
  };

  const add = useMutation({
    mutationFn: () => {
      const clean = value.trim();
      return api<{ added: boolean }>("/suppressions", { method: "POST", body: { kind: clean.includes("@") ? "email" : "domain", value: clean, reason: "manual" } });
    },
    onSuccess: async (r) => {
      setError(null);
      setValue("");
      toast.success(r.added ? "Added to the do-not-contact list" : "Already on the list");
      await refresh();
    },
    onError: (err) => setError(err instanceof Error ? err.message : "Could not add it."),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/suppressions/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not remove it."),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    add.mutate();
  }

  const [uploading, setUploading] = useState(false);
  /** Reads a CSV in the browser: the column named email, value, address or domain (else the first column), plus optional reason and note columns. */
  async function upload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    try {
      const sheet = parseCsv(await file.text());
      const headers = sheet.headers.map((h) => h.trim().toLowerCase());
      const find = (...names: string[]) => headers.findIndex((h) => names.includes(h));
      let valueCol = find("email", "value", "address", "email address", "domain");
      const reasonCol = find("reason");
      const noteCol = find("note", "notes");
      // No header row: the first row is data (an address, or a domain such as acme.com).
      const first = sheet.headers[0]?.trim() ?? "";
      const headerless = valueCol === -1 && /^[^\s@]*@?[^\s@]+\.[a-z]{2,}$/i.test(first);
      const rows = headerless ? [sheet.headers, ...sheet.rows] : sheet.rows;
      if (valueCol === -1) valueCol = 0;
      const items = rows.filter((r) => r[valueCol]?.trim()).map((r) => ({ value: r[valueCol]!, reason: reasonCol >= 0 ? r[reasonCol] : undefined, note: noteCol >= 0 ? r[noteCol] || null : null }));
      const total = { added: 0, alreadyListed: 0, skipped: 0 };
      for (let i = 0; i < items.length; i += 1000) {
        const r = await api<typeof total>("/suppressions/bulk", { method: "POST", body: { rows: items.slice(i, i + 1000) } });
        total.added += r.added;
        total.alreadyListed += r.alreadyListed;
        total.skipped += r.skipped;
      }
      toast.success(`${total.added} added, ${total.alreadyListed} already on the list${total.skipped ? `, ${total.skipped} rows skipped (not an address or domain)` : ""}.`);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not read that file.");
    } finally {
      setUploading(false);
    }
  }

  return (
    <>
    <button
      type="button"
      onClick={() => setPhoneOpen(!phoneOpen)}
      aria-expanded={phoneOpen}
      className="flex min-h-14 items-center gap-3 rounded-2xl border bg-card px-4 text-left shadow-sm active:bg-accent md:hidden"
    >
      <Ban className="size-5 shrink-0 text-pink" aria-hidden />
      <span className="flex-1 text-[15px] font-semibold">Do-not-contact list</span>
      {count !== undefined ? <span className="text-sm text-muted-foreground tabular-nums">{count.toLocaleString()}</span> : null}
      <ChevronDown className={cn("size-4 text-muted-foreground transition-transform", phoneOpen && "rotate-180")} aria-hidden />
    </button>
    <div className={cn("min-w-0", !phoneOpen && "max-md:hidden")}>
    <Card title="Do-not-contact list" description="Nothing is ever sent to an address on this list, or to any address at a listed domain.">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <a className={buttonClass("outline", "sm")} href="/api/suppressions/export">
          <Download aria-hidden />
          Download CSV
        </a>
        <label className={cn(buttonClass("outline", "sm"), "cursor-pointer")}>
          <Upload aria-hidden />
          {uploading ? "Uploading…" : "Upload CSV"}
          <input type="file" accept=".csv,text/csv" className="sr-only" onChange={upload} disabled={uploading} />
        </label>
        <span className="basis-full text-[13px] text-muted-foreground">One address or domain per row; optional reason and note columns.</span>
      </div>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 basis-56">
          <Field label="Add an address or a whole domain" placeholder="Address or domain" required value={value} onChange={(e) => setValue(e.target.value)} error={error ?? undefined} />
        </div>
        <Button type="submit" disabled={add.isPending}>
          Add
        </Button>
      </form>
      <Field label="Search the list" type="search" placeholder="Search addresses and domains" value={search} onChange={(e) => setSearch(e.target.value)} />
      {list.isError ? <Notice>Could not load the list.</Notice> : null}
      {list.data && list.data.length === 0 ? <p className="text-sm text-muted-foreground">{search ? "Nothing matches." : "The list is empty."}</p> : null}
      {list.data && list.data.length > 0 ? (
        <ul className={cn("divide-y text-sm", !search && !showAll && "max-md:[&>li:nth-child(n+5)]:hidden")}>
          {(search || showAll ? list.data : list.data.slice(0, 10)).map((row) => (
            <li key={row.id} className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 py-2">
              <span className="min-w-0">
                <span className="break-all font-medium">{row.value}</span>
                {row.note ? <span className="block text-muted-foreground">{row.note}</span> : null}
              </span>
              <span className="flex items-center gap-2">
                <Badge>{row.kind === "domain" ? "Whole domain" : (REASON_LABEL[row.reason] ?? row.reason)}</Badge>
                <Button variant="ghost" onClick={() => {
                    if (window.confirm(`Take ${row.value} off the do-not-contact list? Campaigns could email them again.`)) remove.mutate(row.id);
                  }}
                  disabled={remove.isPending} aria-label={`Remove ${row.value}`}>
                  Remove
                </Button>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {list.data && !search && !showAll && list.data.length > 4 ? (
        <Button variant="outline" className={cn("w-full", list.data.length <= 10 && "md:hidden")} onClick={() => setShowAll(true)}>
          Show {list.data.length === 100 ? "the newest 100" : `all ${list.data.length}`}
        </Button>
      ) : null}
      {list.data && (search || showAll) && list.data.length === 100 ? <p className="text-sm text-muted-foreground">Showing the newest 100. Search to find others.</p> : null}
    </Card>
    </div>
    </>
  );
}
