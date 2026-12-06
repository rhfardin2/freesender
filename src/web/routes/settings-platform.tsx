import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Badge, Button, Card, Field, Notice } from "@/components/ui";
import { api } from "@/lib/api";

const msg = (err: unknown) => (err instanceof Error ? err.message : "Something went wrong.");
type ApiKey = { id: string; name: string; prefix: string; createdAt: number; lastUsedAt: number | null; revokedAt: number | null };
type Webhook = { id: string; url: string; events: string[]; active: boolean };
type Backup = { date: string; files: number; rows: number; finishedAt: string };

const EVENT_LABEL: Record<string, string> = { reply: "Reply", opt_out: "Opt-out", bounce: "Bounce", complaint: "Spam complaint", sent: "Email sent", click: "Click or site visit", paused: "Automatic pause" };

export function ApiKeysCard() {
  const queryClient = useQueryClient();
  const keys = useQuery({ queryKey: ["api-keys"], queryFn: () => api<ApiKey[]>("/keys") });
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => api<{ key: string }>("/keys", { method: "POST", body: { name } }),
    onSuccess: async (r) => {
      setFresh(r.key);
      setName("");
      await queryClient.invalidateQueries({ queryKey: ["api-keys"] });
    },
    onError: (err) => toast.error(msg(err)),
  });
  const revoke = useMutation({ mutationFn: (id: string) => api(`/keys/${id}`, { method: "DELETE" }), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["api-keys"] }), onError: (err) => toast.error(msg(err)) });

  function submit(e: FormEvent) {
    e.preventDefault();
    create.mutate();
  }

  return (
    <Card
      title="API keys"
      description="For scripts and AI agents. A key can add leads, build campaigns, fill the review queue and read results. It can never approve or start sending, and cannot touch inboxes, settings or other keys."
    >
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <div className="min-w-48 flex-1">
          <Field label="Name for a new key" placeholder="Research agent" required value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <Button type="submit" disabled={create.isPending}>
          Create key
        </Button>
      </form>
      {fresh ? (
        <div className="grid gap-2 text-sm">
          <Notice tone="info">Copy this key now. It is not shown again.</Notice>
          <code className="break-all rounded-md bg-muted px-3 py-2">{fresh}</code>
          <p className="text-muted-foreground">
            Send it as a header: <code>Authorization: Bearer {"<key>"}</code>
          </p>
        </div>
      ) : null}
      <ul className="divide-y text-sm">
        {keys.data?.map((k) => (
          <li key={k.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span>
              <span className="font-medium">{k.name}</span> <span className="text-muted-foreground">{k.prefix}… · {k.lastUsedAt ? `last used ${new Date(k.lastUsedAt).toLocaleString()}` : "never used"}</span>
            </span>
            {k.revokedAt ? (
              <Badge>Revoked</Badge>
            ) : (
              <Button variant="ghost" onClick={() => revoke.mutate(k.id)} disabled={revoke.isPending}>
                Revoke
              </Button>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function WebhooksCard() {
  const queryClient = useQueryClient();
  const data = useQuery({ queryKey: ["webhooks"], queryFn: () => api<{ webhooks: Webhook[]; events: string[] }>("/webhooks") });
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["reply"]);
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["webhooks"] });
  const create = useMutation({
    mutationFn: () => api<{ secret: string }>("/webhooks", { method: "POST", body: { url, events } }),
    onSuccess: async (r) => {
      setSecret(r.secret);
      setUrl("");
      setError(null);
      await refresh();
    },
    onError: (err) => setError(msg(err)),
  });
  const toggle = useMutation({ mutationFn: (h: Webhook) => api(`/webhooks/${h.id}`, { method: "PATCH", body: { active: !h.active } }), onSuccess: refresh, onError: (err) => toast.error(msg(err)) });

  function submit(e: FormEvent) {
    e.preventDefault();
    create.mutate();
  }

  return (
    <Card title="Webhooks" description="The app posts a signed JSON message to your address when these things happen. Failed deliveries are retried for about 14 hours.">
      <form onSubmit={submit} className="grid gap-3">
        <Field label="Address" type="url" placeholder="https://example.com/hooks/sequencer" required value={url} onChange={(e) => setUrl(e.target.value)} error={error ?? undefined} />
        <fieldset className="flex flex-wrap gap-3 text-sm">
          <legend className="mb-1 font-medium">Send when</legend>
          {(data.data?.events ?? []).map((ev) => (
            <label key={ev} className="flex items-center gap-1.5">
              <input type="checkbox" checked={events.includes(ev)} onChange={(e) => setEvents(e.target.checked ? [...events, ev] : events.filter((x) => x !== ev))} />
              {EVENT_LABEL[ev] ?? ev}
            </label>
          ))}
        </fieldset>
        <div>
          <Button type="submit" disabled={create.isPending || events.length === 0}>
            Add webhook
          </Button>
        </div>
      </form>
      {secret ? (
        <div className="grid gap-2 text-sm">
          <Notice tone="info">Copy the signing secret now. It is not shown again.</Notice>
          <code className="break-all rounded-md bg-muted px-3 py-2">{secret}</code>
          <p className="text-muted-foreground">
            Each delivery carries <code>X-Seq-Signature: sha256=…</code>, the HMAC-SHA256 of the body with this secret (base64url).
          </p>
        </div>
      ) : null}
      <ul className="divide-y text-sm">
        {data.data?.webhooks.map((h) => (
          <li key={h.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="min-w-0">
              <span className="block break-all font-medium">{h.url}</span>
              <span className="text-muted-foreground">{h.events.map((e) => EVENT_LABEL[e] ?? e).join(", ")}</span>
            </span>
            <Button variant="ghost" onClick={() => toggle.mutate(h)} disabled={toggle.isPending}>
              {h.active ? "Switch off" : "Switch on"}
            </Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function BackupCard() {
  const queryClient = useQueryClient();
  const backups = useQuery({ queryKey: ["backups"], queryFn: () => api<Backup[]>("/backup") });
  const ai = useQuery({ queryKey: ["ai-status"], queryFn: () => api<{ enabled: boolean }>("/ai/status") });
  const run = useMutation({
    mutationFn: () => api<Backup>("/backup", { method: "POST" }),
    onSuccess: async (r) => {
      toast.success(`Backup saved: ${r.rows.toLocaleString()} rows in ${r.files} files.`);
      await queryClient.invalidateQueries({ queryKey: ["backups"] });
    },
    onError: (err) => toast.error(msg(err)),
  });
  return (
    <Card title="Backups and AI" description="Every table is copied to the app's storage bucket once a day (18:13 UTC). Saved inbox passwords and tokens stay encrypted in the copy.">
      {backups.data && backups.data.length === 0 ? <p className="text-sm text-muted-foreground">No backup yet.</p> : null}
      <ul className="divide-y text-sm">
        {backups.data?.slice(0, 7).map((b) => (
          <li key={b.date} className="flex justify-between gap-2 py-1.5">
            <span>{b.date}</span>
            <span className="text-muted-foreground">
              {b.rows.toLocaleString()} rows · {b.files} files
            </span>
          </li>
        ))}
      </ul>
      <div>
        <Button variant="outline" onClick={() => run.mutate()} disabled={run.isPending}>
          {run.isPending ? "Backing up…" : "Back up now"}
        </Button>
      </div>
      <p className="text-sm">
        AI reply sorting and drafts: <strong>{ai.data?.enabled ? "on" : "off"}</strong>.{" "}
        <span className="text-muted-foreground">
          {ai.data?.enabled
            ? "Replies the built-in rules cannot place are sorted by the model, and the Replies page can draft an answer for you to edit. Nothing is sent by the AI."
            : "Set the ANTHROPIC_API_KEY secret on the app to switch it on. Without it, replies are sorted by the built-in rules only."}
        </span>
      </p>
    </Card>
  );
}

const TRIGGER_EVENTS: [string, string][] = [
  ["click", "Clicks a link or visits the site"],
  ["reply:interested", "Reply marked interested"],
  ["reply:not_interested", "Reply marked not interested"],
  ["reply:wrong_person", "Reply marked wrong person"],
  ["reply:meeting_booked", "Reply marked meeting booked"],
];

export function TriggersCard({ campaignId }: { campaignId: string }) {
  const queryClient = useQueryClient();
  const saved = useQuery({ queryKey: ["triggers", campaignId], queryFn: () => api<{ event: string; targetCampaignId: string }[]>(`/campaigns/${campaignId}/triggers`) });
  const campaigns = useQuery({ queryKey: ["campaigns"], queryFn: () => api<{ id: string; name: string }[]>("/campaigns") });
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const current = draft ?? Object.fromEntries((saved.data ?? []).map((t) => [t.event, t.targetCampaignId]));
  const save = useMutation({
    mutationFn: (next: Record<string, string>) => api(`/campaigns/${campaignId}/triggers`, { method: "PUT", body: { triggers: Object.entries(next).filter(([, target]) => target).map(([event, targetCampaignId]) => ({ event, targetCampaignId })) } }),
    onSuccess: async () => {
      toast.success("Follow-up path saved");
      setDraft(null);
      await queryClient.invalidateQueries({ queryKey: ["triggers", campaignId] });
    },
    onError: (err) => {
      setDraft(null);
      toast.error(msg(err));
    },
  });
  const others = campaigns.data?.filter((c) => c.id !== campaignId) ?? [];

  return (
    <Card
      title="Follow-up paths"
      description="Move a lead into a different campaign when something happens. The other campaign still follows its own approval setting, so nothing extra is sent without your yes. Each choice saves at once."
    >
      {TRIGGER_EVENTS.map(([event, label]) => (
        <div key={event} className="grid gap-1.5 sm:grid-cols-[1fr_1fr] sm:items-center">
          <label htmlFor={`trigger-${event}`} className="text-sm">
            {label}
          </label>
          <select
            id={`trigger-${event}`}
            className="h-11 w-full max-w-full border px-3 text-sm md:h-9"
            value={current[event] ?? ""}
            disabled={save.isPending}
            onChange={(e) => {
              const next = { ...current, [event]: e.target.value };
              setDraft(next);
              save.mutate(next);
            }}
          >
            <option value="">Do nothing extra</option>
            {others.map((c) => (
              <option key={c.id} value={c.id}>
                Move to: {c.name}
              </option>
            ))}
          </select>
        </div>
      ))}
    </Card>
  );
}
