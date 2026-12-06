import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { toast } from "sonner";
import { Download } from "lucide-react";
import { Badge, Button, Card, Field, LinkButton, Notice, Loading } from "@/components/ui";
import { api } from "@/lib/api";

type LeadRow = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  company: string;
  timezone: string | null;
  provider: string;
  verification: "unchecked" | "valid" | "risky" | "invalid";
  verificationDetail: string | null;
  timesEmailed: number;
  suppressed: boolean;
};
type LeadList = { id: string; name: string; leads: number };
type LeadDetail = {
  lead: { id: string; email: string; notes: string; custom: Record<string, string>; website: string; phone: string; city: string; state: string; country: string };
  timeline: { id: string; direction: string; kind: string; subject: string; bodyText: string | null; at: number; deliveryStatus: string | null }[];
  suppression: { reason: string; note: string | null } | null;
};

const PAGE = 50;
const VERIFY_TONE = { valid: "good", risky: "warn", invalid: "bad", unchecked: "neutral" } as const;
const VERIFY_LABEL = { valid: "Valid", risky: "Risky", invalid: "Invalid", unchecked: "Not checked" } as const;
const PROVIDER_LABEL: Record<string, string> = { google: "Google", microsoft: "Microsoft", yahoo: "Yahoo", gateway: "Corporate filter", other: "Other", unknown: "–" };

export function LeadTable() {
  // ⌘K search links here as /leads?q=…&lead=…: start filtered on that person with their details open.
  const linked = useRouterState({ select: (st) => st.location.search as Record<string, unknown> });
  const [search, setSearch] = useState(typeof linked.q === "string" ? linked.q : "");
  const [listId, setListId] = useState("");
  const [verification, setVerification] = useState("");
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(typeof linked.lead === "string" ? linked.lead : null);
  useEffect(() => {
    if (typeof linked.lead !== "string") return;
    setOpen(linked.lead);
    setPage(0);
    setSelected(new Set());
    if (typeof linked.q === "string") setSearch(linked.q);
  }, [linked.lead, linked.q]);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const lists = useQuery({ queryKey: ["lead-lists"], queryFn: () => api<LeadList[]>("/leads/lists") });
  const filters = new URLSearchParams({ search, listId, verification }).toString();
  const query = useQuery({
    queryKey: ["leads", search, listId, verification, page],
    queryFn: () => api<{ leads: LeadRow[]; total: number }>(`/leads?limit=${PAGE}&offset=${page * PAGE}&${filters}`),
    placeholderData: (previous) => previous,
  });
  const total = query.data?.total ?? 0;
  const reset = <T,>(setter: (v: T) => void) => (v: T) => {
    setter(v);
    setPage(0);
    setSelected(new Set());
  };
  const pageIds = query.data?.leads.map((l) => l.id) ?? [];
  const pageAllSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  const toggle = (ids: string[], on: boolean) => {
    const next = new Set(selected);
    for (const id of ids) {
      if (on) next.add(id);
      else next.delete(id);
    }
    setSelected(next);
  };
  const selectAll = useMutation({
    mutationFn: () => api<{ ids: string[]; total: number }>(`/leads/ids?${filters}`),
    onSuccess: (r) => {
      setSelected(new Set(r.ids));
      if (r.total > r.ids.length) toast.info(`Selected the first ${r.ids.length.toLocaleString()} of ${r.total.toLocaleString()}. Bulk actions take up to 5,000 at a time.`);
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not select them."),
  });

  return (
    <Card
      title="Leads"
      description="Everyone uploaded so far. Addresses marked invalid, or on the do-not-contact list, are never sent to."
      actions={
        <LinkButton size="sm" href={`/api/leads/export.csv?${filters}`} aria-label="Download the leads that match as CSV">
          <Download />
          Export CSV
        </LinkButton>
      }
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div className="col-span-2 sm:col-span-1">
          <Field label="Search" type="search" placeholder="Email, name or company" value={search} onChange={(e) => reset(setSearch)(e.target.value)} />
        </div>
        <div className="grid content-start gap-1.5">
          <label htmlFor="lead-list" className="text-sm font-medium">
            List
          </label>
          <select id="lead-list" className="h-11 w-full min-w-0 border px-3 text-sm md:h-9" value={listId} onChange={(e) => reset(setListId)(e.target.value)}>
            <option value="">All lists</option>
            {lists.data?.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name} ({l.leads})
              </option>
            ))}
          </select>
        </div>
        <div className="grid content-start gap-1.5">
          <label htmlFor="lead-verification" className="text-sm font-medium">
            Address check
          </label>
          <select id="lead-verification" className="h-11 w-full min-w-0 border px-3 text-sm md:h-9" value={verification} onChange={(e) => reset(setVerification)(e.target.value)}>
            <option value="">Any</option>
            <option value="valid">Valid</option>
            <option value="risky">Risky</option>
            <option value="invalid">Invalid</option>
            <option value="unchecked">Not checked</option>
          </select>
        </div>
      </div>

      {selected.size > 0 ? <BulkBar ids={[...selected]} lists={lists.data ?? []} onDone={() => setSelected(new Set())} /> : null}

      {query.isError ? <Notice>Could not load leads.</Notice> : null}
      {query.data && total === 0 ? <p className="text-sm text-muted-foreground">{search || listId || verification ? "Nothing matches." : "No leads yet. Upload a spreadsheet above."}</p> : null}
      {query.data && total > 0 ? (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b pb-2 text-sm">
            <label className="flex min-h-11 items-center gap-2 font-medium md:min-h-0">
              <input type="checkbox" checked={pageAllSelected} onChange={(e) => toggle(pageIds, e.target.checked)} />
              Select this page
            </label>
            {pageAllSelected && total > pageIds.length && selected.size < Math.min(total, 5000) ? (
              <button type="button" className="text-brand hover:underline" onClick={() => selectAll.mutate()} disabled={selectAll.isPending}>
                {selectAll.isPending ? "Selecting…" : `Select all ${total.toLocaleString()} that match`}
              </button>
            ) : null}
          </div>
          <ul className="divide-y text-sm">
            {query.data.leads.map((lead) => (
              <li key={lead.id}>
                <div className="flex items-start gap-1 md:gap-3">
                  <label className="-ml-2 grid size-11 shrink-0 cursor-pointer place-items-center md:ml-0 md:size-auto md:pt-3">
                    <input type="checkbox" checked={selected.has(lead.id)} onChange={(e) => toggle([lead.id], e.target.checked)} aria-label={`Select ${lead.email}`} />
                  </label>
                  <button type="button" className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2 py-2 text-left hover:bg-accent" onClick={() => setOpen(open === lead.id ? null : lead.id)} aria-expanded={open === lead.id}>
                    <span className="min-w-0">
                      <span className="block break-all font-medium">{lead.email}</span>
                      <span className="block text-muted-foreground">
                        {[[lead.firstName, lead.lastName].filter(Boolean).join(" "), lead.company, lead.timezone].filter(Boolean).join(" · ") || "No details"}
                      </span>
                    </span>
                    <span className="flex flex-wrap items-center gap-1.5">
                      {lead.suppressed ? <Badge tone="bad">Do not contact</Badge> : null}
                      {lead.timesEmailed > 0 ? <Badge>Emailed {lead.timesEmailed}×</Badge> : null}
                      {lead.provider !== "unknown" ? <Badge>{PROVIDER_LABEL[lead.provider] ?? lead.provider}</Badge> : null}
                      <Badge tone={VERIFY_TONE[lead.verification]}>{VERIFY_LABEL[lead.verification]}</Badge>
                    </span>
                  </button>
                </div>
                {open === lead.id ? (
                  <div className="pl-7">
                    <LeadDetailPanel id={lead.id} note={lead.verificationDetail} />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="text-muted-foreground">
              {(page * PAGE + 1).toLocaleString()}–{Math.min((page + 1) * PAGE, total).toLocaleString()} of {total.toLocaleString()}
            </span>
            <span className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => setPage(page - 1)} disabled={page === 0}>
                Previous
              </Button>
              <Button variant="outline" size="sm" onClick={() => setPage(page + 1)} disabled={(page + 1) * PAGE >= total}>
                Next
              </Button>
            </span>
          </div>
        </>
      ) : null}
    </Card>
  );
}

type AddResult = { added: number; alreadyInCampaign: number; invalid: number; risky: number; suppressed: number; inOtherCampaign: number; alreadyEmailed: number };

/** What to do with the chosen leads: put them in a campaign or a list, or stop all contact. */
function BulkBar({ ids, lists, onDone }: { ids: string[]; lists: LeadList[]; onDone: () => void }) {
  const queryClient = useQueryClient();
  const campaigns = useQuery({ queryKey: ["campaigns"], queryFn: () => api<{ id: string; name: string; status: string }[]>("/campaigns") });
  const open = campaigns.data?.filter((c) => c.status === "draft" || c.status === "active" || c.status === "paused") ?? [];
  const n = ids.length.toLocaleString();
  const done = async (message: string) => {
    toast.success(message);
    onDone();
    await queryClient.invalidateQueries({ queryKey: ["leads"] });
    await queryClient.invalidateQueries({ queryKey: ["lead-lists"] });
  };
  const fail = (err: unknown) => toast.error(err instanceof Error ? err.message : "That did not work.");

  const toCampaign = useMutation({
    mutationFn: (campaignId: string) => api<AddResult>(`/campaigns/${campaignId}/leads`, { method: "POST", body: { leadIds: ids } }),
    onSuccess: (r) => {
      const left = r.alreadyInCampaign + r.invalid + r.risky + r.suppressed + r.inOtherCampaign + r.alreadyEmailed;
      return done(`Added ${r.added} to the campaign.${left ? ` ${left} left out (already in it, emailed before, in another campaign, do-not-contact or a failed address check).` : ""}`);
    },
    onError: fail,
  });
  const toList = useMutation({
    mutationFn: (body: { listId?: string; listName?: string }) => api<{ added: number; alreadyOnList: number }>("/leads/bulk", { method: "POST", body: { action: "add_to_list", leadIds: ids, ...body } }),
    onSuccess: (r) => done(`Added ${r.added} to the list${r.alreadyOnList ? `, ${r.alreadyOnList} were already on it` : ""}.`),
    onError: fail,
  });
  const suppress = useMutation({
    mutationFn: () => api<{ added: number; stopped: number }>("/leads/bulk", { method: "POST", body: { action: "suppress", leadIds: ids } }),
    onSuccess: (r) => done(`${r.added} added to do-not-contact${r.stopped ? `, ${r.stopped} stopped in their campaigns` : ""}.`),
    onError: fail,
  });
  const busy = toCampaign.isPending || toList.isPending || suppress.isPending;

  return (
    // On a phone it floats above the tab bar, where the thumb is; on wider screens it sticks to the top.
    <div
      className="fixed inset-x-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 grid grid-cols-2 items-center gap-2 rounded-2xl border bg-card p-3 text-sm shadow-xl md:sticky md:inset-x-auto md:top-2 md:bottom-auto md:z-10 md:flex md:flex-wrap md:rounded-lg md:px-3 md:py-2 md:shadow-sm"
      role="region"
      aria-label="Bulk actions"
    >
      <span className="col-span-2 mr-1 font-medium">{n} selected</span>
      <select
        className="h-11 w-full min-w-0 border pr-8 pl-2 text-[13px] md:h-8 md:w-auto md:min-w-44"
        aria-label="Add the selected leads to a campaign"
        value=""
        disabled={busy}
        onChange={(e) => {
          const target = open.find((c) => c.id === e.target.value);
          if (target && window.confirm(`Add the ${n} selected to "${target.name}"?`)) toCampaign.mutate(target.id);
        }}
      >
        <option value="">Add to campaign…</option>
        {open.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      <select
        className="h-11 w-full min-w-0 border pr-8 pl-2 text-[13px] md:h-8 md:w-auto md:min-w-44"
        aria-label="Add the selected leads to a list"
        value=""
        disabled={busy}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "__new") {
            const name = window.prompt("Name of the new list")?.trim();
            if (name) toList.mutate({ listName: name });
          } else if (v) toList.mutate({ listId: v });
        }}
      >
        <option value="">Add to list…</option>
        {lists.map((l) => (
          <option key={l.id} value={l.id}>
            {l.name}
          </option>
        ))}
        <option value="__new">New list…</option>
      </select>
      <Button
        size="sm"
        variant="danger"
        disabled={busy}
        onClick={() => {
          if (window.confirm(`Put ${n} leads on the do-not-contact list? Any campaign they are in stops emailing them.`)) suppress.mutate();
        }}
      >
        Do not contact
      </Button>
      <Button size="sm" variant="ghost" className="ml-auto" onClick={onDone} disabled={busy}>
        Clear
      </Button>
    </div>
  );
}

function LeadDetailPanel({ id, note }: { id: string; note: string | null }) {
  const queryClient = useQueryClient();
  const detail = useQuery({ queryKey: ["lead", id], queryFn: () => api<LeadDetail>(`/leads/${id}`) });
  const [notes, setNotes] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => api(`/leads/${id}`, { method: "PATCH", body: { notes: notes ?? "" } }),
    onSuccess: async () => {
      toast.success("Note saved");
      await queryClient.invalidateQueries({ queryKey: ["lead", id] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not save."),
  });
  if (!detail.data) return <Loading rows={1} className="pb-3" />;
  const { lead, timeline, suppression } = detail.data;
  const place = [lead.city, lead.state, lead.country].filter(Boolean).join(", ");
  const customKeys = Object.keys(lead.custom);

  return (
    <div className="grid gap-3 pb-4 text-sm">
      {suppression ? <Notice>On the do-not-contact list ({suppression.reason.replace("_", " ")}){suppression.note ? `: ${suppression.note}` : "."}</Notice> : null}
      {note ? <p className="text-muted-foreground">Address check: {note}</p> : null}
      <p className="text-muted-foreground">{[place, lead.website, lead.phone].filter(Boolean).join(" · ") || "No place, website or phone on file."}</p>
      {customKeys.length > 0 ? (
        <details>
          <summary className="cursor-pointer font-medium">Merge tags ({customKeys.length})</summary>
          <dl className="mt-2 grid gap-2">
            {customKeys.map((key) => (
              <div key={key}>
                <dt className="text-muted-foreground">{`{{${key}}}`}</dt>
                <dd className="whitespace-pre-wrap break-words">{lead.custom[key]}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
      <div>
        <p className="font-medium">History</p>
        {timeline.length === 0 ? (
          <p className="text-muted-foreground">Nothing sent or received yet.</p>
        ) : (
          <ul className="mt-1 grid gap-1">
            {timeline.map((m) => (
              <li key={m.id} className="flex flex-wrap justify-between gap-2">
                <span>
                  {m.direction === "out" ? "Sent" : "Received"}: {m.subject || "(no subject)"}
                  {m.deliveryStatus ? ` (${m.deliveryStatus.replace("_", " ")})` : ""}
                </span>
                <time className="text-muted-foreground" dateTime={new Date(m.at).toISOString()}>
                  {new Date(m.at).toLocaleString()}
                </time>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="grid gap-1.5">
        <label htmlFor={`notes-${id}`} className="font-medium">
          Notes
        </label>
        <textarea id={`notes-${id}`} className="min-h-16 border px-3 py-2" value={notes ?? lead.notes} onChange={(e) => setNotes(e.target.value)} />
        <div>
          <Button variant="outline" onClick={() => save.mutate()} disabled={save.isPending || notes === null}>
            Save note
          </Button>
        </div>
      </div>
    </div>
  );
}
