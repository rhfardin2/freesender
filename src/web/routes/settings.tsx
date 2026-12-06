import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, ChevronLeft, ChevronRight, DatabaseBackup, KeyRound, MailCheck, MessageSquareText, Send, ShieldCheck, UserRound, Webhook, type LucideIcon } from "lucide-react";
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Badge, Button, Card, Field, IconTile, Notice, PageHeader, Loading, Switch } from "@/components/ui";
import { ZONES } from "@/lib/days";
import { useUnsavedGuard } from "@/lib/unsaved";
import { api, ApiError } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { useMe } from "@/lib/session";
import { cn } from "@/lib/utils";
import type { Settings } from "../../core/settings";
import { ApiKeysCard, BackupCard, WebhooksCard } from "./settings-platform";

type SectionId = "profile" | "sending" | "safety" | "check" | "alerts" | "replies" | "security" | "developers" | "backup";
type Tone = "brand" | "good" | "warn" | "bad" | "violet" | "pink" | "teal";

const SECTIONS: { id: SectionId; label: string; blurb: string; icon: LucideIcon; tone: Tone; group: string }[] = [
  { id: "profile", label: "Profile", blurb: "Your name, address and opt-out line", icon: UserRound, tone: "brand", group: "Emails" },
  { id: "sending", label: "Sending", blurb: "Daily limits, gaps and hours", icon: Send, tone: "teal", group: "Emails" },
  { id: "safety", label: "Safety and content", blurb: "Auto-pause and the content check", icon: ShieldCheck, tone: "good", group: "Emails" },
  { id: "check", label: "Address check", blurb: "The hello email before a first email", icon: MailCheck, tone: "violet", group: "Emails" },
  { id: "replies", label: "Saved replies", blurb: "Answers you send often", icon: MessageSquareText, tone: "pink", group: "Replies" },
  { id: "alerts", label: "Tracking and alerts", blurb: "Your sites, Slack and Telegram", icon: Bell, tone: "warn", group: "Replies" },
  { id: "security", label: "Security", blurb: "Two-step sign-in", icon: KeyRound, tone: "bad", group: "Account" },
  { id: "developers", label: "API and webhooks", blurb: "Keys and outgoing messages", icon: Webhook, tone: "brand", group: "Account" },
  { id: "backup", label: "Backups and AI", blurb: "Nightly copy and AI replies", icon: DatabaseBackup, tone: "teal", group: "Account" },
];

/** Which section holds each form field, so a save error can open the right one. */
const FIELD_SECTION: Partial<Record<keyof Settings, SectionId>> = {
  senderName: "profile",
  postalAddress: "profile",
  optOutLine: "profile",
  timezone: "sending",
  defaultDailyCap: "sending",
  defaultMinGapSeconds: "sending",
  defaultMaxGapSeconds: "sending",
  domainDailyCap: "sending",
  companyDailyCap: "sending",
  smtp2goMonthlyQuota: "sending",
  sendWindowStart: "sending",
  sendWindowEnd: "sending",
  bouncePauseCampaignPct: "safety",
  bouncePauseInboxPct: "safety",
  guardMaxLinks: "safety",
  guardBannedPhrases: "safety",
  probeMailboxId: "check",
  probeDailyCap: "check",
  probeWaitHours: "check",
  probeSubject: "check",
  probeBody: "check",
  alertWebhookUrl: "alerts",
  telegramChatId: "alerts",
  ownSiteDomains: "alerts",
};

const FORM_SECTIONS: SectionId[] = ["profile", "sending", "safety", "check", "alerts"];

function sectionFromHash(): SectionId {
  const id = window.location.hash.replace("#", "") as SectionId;
  return SECTIONS.some((s) => s.id === id) ? id : "profile";
}


export function SettingsPage() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["settings"], queryFn: () => api<Settings>("/settings") });
  const [form, setForm] = useState<Settings | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [section, setSection] = useState<SectionId>(sectionFromHash);
  // Below the lg width the sections are a list first (as in iOS Settings), and one opens with a back arrow.
  const [listFirst, setListFirst] = useState(() => !SECTIONS.some((s) => `#${s.id}` === window.location.hash));

  useEffect(() => {
    if (query.data && !form) setForm(query.data);
  }, [query.data, form]);
  useEffect(() => {
    const onHash = () => {
      setSection(sectionFromHash());
      setListFirst(false);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const open = (id: SectionId) => {
    setSection(id);
    setListFirst(false);
    window.history.replaceState(null, "", `#${id}`);
    window.scrollTo({ top: 0 });
  };
  const backToList = () => {
    setListFirst(true);
    window.history.replaceState(null, "", window.location.pathname);
    window.scrollTo({ top: 0 });
  };

  // Saved replies are saved on their own route; leave them out of the "unsaved changes" check.
  const dirty = useMemo(() => {
    if (!form || !query.data) return false;
    const strip = (s: Settings) => JSON.stringify({ ...s, replyTemplates: [], starred: [] });
    return strip(form) !== strip(query.data);
  }, [form, query.data]);
  useUnsavedGuard(dirty);

  const save = useMutation({
    mutationFn: (next: Settings) => api<Settings>("/settings", { method: "PUT", body: next }),
    onSuccess: (saved) => {
      queryClient.setQueryData(["settings"], saved);
      void queryClient.invalidateQueries({ queryKey: ["audit"] });
      setForm(saved);
      setFieldErrors({});
      toast.success("Settings saved");
    },
    onError: (err) => {
      if (err instanceof ApiError && err.fields.length > 0) {
        const errors = Object.fromEntries(err.fields.map((f) => [f.path, f.message]));
        setFieldErrors(errors);
        const first = Object.keys(errors).map((k) => FIELD_SECTION[k as keyof Settings]).find(Boolean);
        if (first && first !== section) open(first);
      }
      toast.error(err instanceof Error ? err.message : "Could not save settings");
    },
  });

  if (query.isError) return <Notice>Could not load settings. Reload the page to try again.</Notice>;
  if (!form) return <Loading />;

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => setForm({ ...form, [key]: value });
  const num = (key: keyof Settings) => (e: { target: { value: string } }) => set(key, (e.target.value === "" ? 0 : Number(e.target.value)) as never);
  const errorsIn = (id: SectionId) => Object.keys(fieldErrors).filter((k) => FIELD_SECTION[k as keyof Settings] === id).length;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (form) save.mutate(form);
  }

  const current = SECTIONS.find((s) => s.id === section)!;
  const groups = [...new Set(SECTIONS.map((s) => s.group))];
  const p = { form, set, num, fieldErrors };

  return (
    <>
      <PageHeader title="Settings" description="Defaults for every inbox and campaign. Each inbox and campaign can still change its own sending numbers." />
      <div className="grid gap-6 lg:grid-cols-[16rem_minmax(0,1fr)] lg:gap-10">
        <nav aria-label="Settings sections" className={cn("min-w-0 lg:sticky lg:top-6 lg:self-start", !listFirst && "max-lg:hidden")}>
          <ul className="grid gap-0.5">
            {groups.map((g) => (
              <li key={g}>
                <p className="px-3 pt-4 pb-1.5 text-xs font-bold tracking-wider text-muted-foreground uppercase lg:text-[11px]">{g}</p>
                <ul className="grid gap-1 max-lg:overflow-hidden max-lg:rounded-2xl max-lg:border max-lg:bg-card max-lg:gap-0 max-lg:divide-y lg:gap-0.5">
                  {SECTIONS.filter((s) => s.group === g).map((s) => {
                    const Icon = s.icon;
                    const active = s.id === section;
                    const errors = errorsIn(s.id);
                    return (
                      <li key={s.id}>
                        <button
                          type="button"
                          onClick={() => open(s.id)}
                          aria-current={active ? "page" : undefined}
                          className={cn(
                            "flex w-full items-center gap-3 px-3 text-left transition-colors duration-150 max-lg:min-h-15 max-lg:py-2.5 max-lg:active:bg-accent lg:rounded-xl lg:py-2",
                            active ? "lg:bg-card lg:shadow-sm lg:ring-1 lg:ring-border" : "lg:hover:bg-card/70",
                          )}
                        >
                          <span className={cn("grid size-8 shrink-0 place-items-center rounded-lg [&_svg]:size-4", active ? "lg:bg-brand lg:text-white max-lg:bg-brand-soft max-lg:text-brand" : "bg-muted text-muted-foreground max-lg:bg-brand-soft max-lg:text-brand")}>
                            <Icon aria-hidden />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className={cn("block font-semibold whitespace-nowrap max-lg:text-[15px] lg:text-sm", active ? "text-foreground" : "text-foreground/80 max-lg:text-foreground")}>{s.label}</span>
                            <span className="block truncate text-[13px] text-muted-foreground lg:text-xs">{s.blurb}</span>
                          </span>
                          {errors > 0 ? (
                            <span className="ml-auto grid size-5 shrink-0 place-items-center rounded-full bg-destructive text-[11px] font-bold text-white" title={`${errors} to fix`}>
                              {errors}
                            </span>
                          ) : null}
                          <ChevronRight className="size-4 shrink-0 text-muted-foreground lg:hidden" aria-hidden />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
        </nav>

        <div key={section} className={cn("grid min-w-0 max-w-[62rem] animate-fade-up content-start gap-5 pb-24 md:gap-6", listFirst && "max-lg:hidden")}>
          <button type="button" onClick={backToList} className="-mb-2 -ml-2 inline-flex min-h-11 w-fit items-center gap-0.5 rounded-lg pr-3 pl-1 text-[15px] font-medium text-brand active:bg-accent lg:hidden">
            <ChevronLeft className="size-5" aria-hidden />
            Settings
          </button>
          <div className="flex items-start gap-3">
            <IconTile tone={current.tone}>
              <current.icon aria-hidden />
            </IconTile>
            <div>
              <h2 className="text-lg font-bold">{current.label}</h2>
              <p className="text-sm text-muted-foreground">{current.blurb}.</p>
            </div>
          </div>

          {FORM_SECTIONS.includes(section) ? (
            <form id="settings-form" onSubmit={submit} className="grid gap-6">
              {section === "profile" ? <ProfileSection {...p} /> : null}
              {section === "sending" ? <SendingSection {...p} /> : null}
              {section === "safety" ? <SafetySection {...p} /> : null}
              {section === "check" ? <ProbeSection {...p} /> : null}
              {section === "alerts" ? <AlertsSection {...p} /> : null}
            </form>
          ) : null}
          {section === "replies" ? <SavedRepliesCard saved={query.data?.replyTemplates ?? []} /> : null}
          {section === "security" ? <TwoFactorCard /> : null}
          {section === "developers" ? (
            <>
              <ApiKeysCard />
              <WebhooksCard />
            </>
          ) : null}
          {section === "backup" ? <BackupCard /> : null}
        </div>
      </div>

      {dirty ? (
        <div className="fixed inset-x-0 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 flex justify-center px-3 md:bottom-5 md:px-4 md:left-64">
          <div role="status" className="flex animate-fade-up items-center gap-3 rounded-2xl border bg-card py-2.5 pr-2.5 pl-5 shadow-xl">
            <span className="size-2 animate-pulse rounded-full bg-warning" aria-hidden />
            <span className="text-sm font-medium"><span className="max-md:hidden">You have </span>Unsaved changes</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setForm(query.data ?? form);
                setFieldErrors({});
              }}
            >
              Discard
            </Button>
            <Button size="sm" onClick={() => save.mutate(form)} disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save changes"}
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );
}

type SectionProps = {
  form: Settings;
  set: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
  num: (key: keyof Settings) => (e: { target: { value: string } }) => void;
  fieldErrors: Record<string, string>;
};

/** A white panel of setting rows. */
function Group({ title, description, actions, children }: { title?: string; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border bg-card shadow-sm">
      {title ? (
        <header className="flex flex-wrap items-start justify-between gap-3 border-b px-5 py-4 sm:px-6">
          <div>
            <h3 className="text-[15px] font-bold">{title}</h3>
            {description ? <p className="mt-0.5 text-[13px] text-muted-foreground">{description}</p> : null}
          </div>
          {actions}
        </header>
      ) : null}
      <div className="divide-y px-5 sm:px-6">{children}</div>
    </section>
  );
}

/** One setting: what it is on the left, the control on the right. */
function Row({ label, hint, error, wide, children }: { label: string; hint?: ReactNode; error?: string; wide?: boolean; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className={cn("grid gap-3 py-4 md:gap-8", wide ? "" : "md:grid-cols-[minmax(0,1fr)_minmax(0,21rem)] md:items-center")}>
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm font-semibold">
          {label}
        </label>
        {hint ? <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{hint}</p> : null}
      </div>
      <div className="min-w-0">
        {children(id)}
        {error ? <p className="mt-1.5 animate-fade-in text-[13px] text-destructive">{error}</p> : null}
      </div>
    </div>
  );
}

/** A yes/no setting with a switch on the right. */
function ToggleRow({ label, hint, checked, onChange }: { label: string; hint?: ReactNode; checked: boolean; onChange: (v: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-6 py-4">
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm font-semibold">
          {label}
        </label>
        {hint ? <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{hint}</p> : null}
      </div>
      <Switch id={id} checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

const input = "h-10 w-full border px-3 text-sm placeholder:text-muted-foreground/70";

/** A number box with its unit beside it. */
function NumberBox({ id, value, onChange, unit, ...rest }: { id: string; value: number; onChange: (e: { target: { value: string } }) => void; unit?: string; min?: number; max?: number; step?: number | string }) {
  return (
    <div className="flex items-center gap-2">
      <input id={id} type="number" inputMode="decimal" className={cn(input, "max-w-32 tabular-nums")} value={value} onChange={onChange} {...rest} />
      {unit ? <span className="text-sm text-muted-foreground">{unit}</span> : null}
    </div>
  );
}

function ProfileSection({ form, set, fieldErrors }: SectionProps) {
  return (
    <>
      <Group title="Who the emails come from" description="Shown to the people you email.">
        <Row label="Sender name" hint="Used where an inbox has no name of its own." error={fieldErrors.senderName}>
          {(id) => <input id={id} className={input} value={form.senderName} onChange={(e) => set("senderName", e.target.value)} />}
        </Row>
        <Row label="Postal address" hint="One line at the bottom of every email. US law (CAN-SPAM) requires it, and no campaign starts without it." error={fieldErrors.postalAddress}>
          {(id) => <input id={id} className={input} placeholder="123 Main St, City, Country" value={form.postalAddress} onChange={(e) => set("postalAddress", e.target.value)} />}
        </Row>
        <Row label="Opt-out line" hint="The last line of every campaign email." error={fieldErrors.optOutLine}>
          {(id) => <input id={id} className={input} value={form.optOutLine} onChange={(e) => set("optOutLine", e.target.value)} />}
        </Row>
      </Group>
      <EmailFooterPreview form={form} />
    </>
  );
}

/** How the bottom of an email looks with these settings. */
function EmailFooterPreview({ form }: { form: Settings }) {
  return (
    <section className="rounded-2xl border border-dashed bg-background/60 p-5 sm:p-6" aria-label="Preview of an email's last lines">
      <p className="mb-3 text-[11px] font-bold tracking-wider text-muted-foreground uppercase">Preview: the end of an email</p>
      <div className="max-w-xl rounded-xl bg-card p-4 text-sm leading-relaxed shadow-sm">
        <p className="text-muted-foreground">… want me to send you the link?</p>
        <p className="mt-3">{form.senderName || "Your name"}</p>
        <p className="mt-3 text-[13px] text-muted-foreground">{form.optOutLine || "Reply “stop” and I won't email again"}</p>
        {form.postalAddress ? <p className="text-[13px] text-muted-foreground">{form.postalAddress}</p> : <p className="text-[13px] text-destructive">No postal address yet</p>}
      </div>
    </section>
  );
}

function SendingSection({ form, set, num, fieldErrors }: SectionProps) {
  const perDay = form.defaultDailyCap;
  const avgGap = (form.defaultMinGapSeconds + form.defaultMaxGapSeconds) / 2;
  return (
    <>
      <Group title="Daily limits" description="Small numbers keep inboxes out of spam. New inboxes ramp up to these over a few weeks.">
        <Row label="Emails per inbox per day" hint="Each inbox can change its own number on the Inboxes page." error={fieldErrors.defaultDailyCap}>
          {(id) => <NumberBox id={id} min={1} max={500} value={form.defaultDailyCap} onChange={num("defaultDailyCap")} unit="a day" />}
        </Row>
        <Row label="Emails per sending domain per day" hint="Across all inboxes on one domain. 0 means only each inbox's own limit." error={fieldErrors.domainDailyCap}>
          {(id) => <NumberBox id={id} min={0} max={5000} value={form.domainDailyCap} onChange={num("domainDailyCap")} unit={form.domainDailyCap === 0 ? "no limit" : "a day"} />}
        </Row>
        <Row label="Emails per company per day" hint="To one recipient domain such as acme.com. Gmail and other webmail are not counted. 0 means no limit." error={fieldErrors.companyDailyCap}>
          {(id) => <NumberBox id={id} min={0} max={50} value={form.companyDailyCap} onChange={num("companyDailyCap")} unit={form.companyDailyCap === 0 ? "no limit" : "a day"} />}
        </Row>
        <Row label="SMTP2GO emails per month" hint="Your SMTP2GO plan's allowance, for the meter on the Inboxes page. 0 hides it." error={fieldErrors.smtp2goMonthlyQuota}>
          {(id) => <NumberBox id={id} min={0} value={form.smtp2goMonthlyQuota} onChange={num("smtp2goMonthlyQuota")} unit="a month" />}
        </Row>
      </Group>

      <Group title="Pace" description="An uneven gap between two emails from one inbox looks like a person writing.">
        <Row label="Shortest gap" error={fieldErrors.defaultMinGapSeconds}>
          {(id) => <NumberBox id={id} min={20} value={form.defaultMinGapSeconds} onChange={num("defaultMinGapSeconds")} unit="seconds" />}
        </Row>
        <Row label="Longest gap" error={fieldErrors.defaultMaxGapSeconds}>
          {(id) => <NumberBox id={id} min={20} value={form.defaultMaxGapSeconds} onChange={num("defaultMaxGapSeconds")} unit="seconds" />}
        </Row>
        {perDay > 0 && avgGap > 0 ? (
          <p className="py-3 text-[13px] text-muted-foreground">
            At these numbers one inbox sends its {perDay} emails in about {Math.max(1, Math.round((perDay * avgGap) / 60))} minutes of a sending window.
          </p>
        ) : null}
      </Group>

      <Group title="Hours and days" description="Emails go out in each lead's own time zone.">
        <Row label="Window opens" hint="In the recipient's local time." error={fieldErrors.sendWindowStart}>
          {(id) => <input id={id} type="time" className={cn(input, "max-w-40")} value={form.sendWindowStart} onChange={(e) => set("sendWindowStart", e.target.value)} />}
        </Row>
        <Row label="Window closes" error={fieldErrors.sendWindowEnd}>
          {(id) => <input id={id} type="time" className={cn(input, "max-w-40")} value={form.sendWindowEnd} onChange={(e) => set("sendWindowEnd", e.target.value)} />}
        </Row>
        <ToggleRow label="Weekdays only" hint="New campaigns skip Saturday and Sunday. Each campaign can pick its own days." checked={form.weekdaysOnly} onChange={(v) => set("weekdaysOnly", v)} />
        <Row label="Your time zone" hint="Reports, Today and the day charts follow it." error={fieldErrors.timezone}>
          {(id) =>
            ZONES.length > 0 ? (
              <select id={id} className={input} value={form.timezone} onChange={(e) => set("timezone", e.target.value)}>
                {ZONES.includes(form.timezone) ? null : <option value={form.timezone}>{form.timezone}</option>}
                {ZONES.map((z) => (
                  <option key={z} value={z}>
                    {z.replace(/_/g, " ")}
                  </option>
                ))}
              </select>
            ) : (
              <input id={id} className={input} value={form.timezone} onChange={(e) => set("timezone", e.target.value)} />
            )
          }
        </Row>
      </Group>
    </>
  );
}

function SafetySection({ form, set, num, fieldErrors }: SectionProps) {
  return (
    <>
      <Group title="Auto-pause" description="Sending stops by itself when bounces pass these numbers, before your domains get hurt.">
        <Row label="Pause a campaign at" hint="Share of its emails that bounced since you last started it." error={fieldErrors.bouncePauseCampaignPct}>
          {(id) => <NumberBox id={id} step="0.5" min={0.5} max={20} value={form.bouncePauseCampaignPct} onChange={num("bouncePauseCampaignPct")} unit="% bounced" />}
        </Row>
        <Row label="Pause an inbox at" hint="Share of the inbox's emails that bounced in the last 24 hours." error={fieldErrors.bouncePauseInboxPct}>
          {(id) => <NumberBox id={id} step="0.5" min={0.5} max={20} value={form.bouncePauseInboxPct} onChange={num("bouncePauseInboxPct")} unit="% bounced" />}
        </Row>
        <ToggleRow label="Track opens in new campaigns" hint="Off is safer: the hidden image can push email to spam, and Apple Mail opens everything anyway." checked={form.openTrackingDefault} onChange={(v) => set("openTrackingDefault", v)} />
      </Group>
      <Group title="Content check" description="Runs on every email before it can be queued. A blocked email waits until you fix it.">
        <Row label="Most links in one email" hint="First emails never carry a link when their step says so." error={fieldErrors.guardMaxLinks}>
          {(id) => <NumberBox id={id} min={0} max={5} value={form.guardMaxLinks} onChange={num("guardMaxLinks")} unit={form.guardMaxLinks === 1 ? "link" : "links"} />}
        </Row>
        <ToggleRow label="Block emails that mention a price" hint="Off while a campaign offers a price, such as $9 a month." checked={form.guardBlockPrices} onChange={(v) => set("guardBlockPrices", v)} />
        <Row label="Banned phrases" hint="One per line. An email with any of them is blocked." error={fieldErrors.guardBannedPhrases} wide>
          {(id) => <textarea id={id} rows={4} className="w-full border px-3 py-2 text-sm" value={form.guardBannedPhrases} onChange={(e) => set("guardBannedPhrases", e.target.value)} />}
        </Row>
      </Group>
    </>
  );
}

function AlertsSection({ form, set, fieldErrors }: SectionProps) {
  return (
    <>
      <Group title="Alerts" description="A short message when someone replies, complains, an inbox stops working or something is paused.">
        <Row label="Telegram chat id" hint="Set the bot token once with: pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN. Then message your bot and put your chat id here." error={fieldErrors.telegramChatId}>
          {(id) => <input id={id} className={input} placeholder="123456789" value={form.telegramChatId} onChange={(e) => set("telegramChatId", e.target.value)} />}
        </Row>
        <Row label="Slack-style webhook" hint="An incoming webhook address, such as Slack's." error={fieldErrors.alertWebhookUrl}>
          {(id) => <input id={id} type="url" className={input} placeholder="https://hooks.slack.com/services/…" value={form.alertWebhookUrl} onChange={(e) => set("alertWebhookUrl", e.target.value)} />}
        </Row>
      </Group>
      <Group title="Your own sites" description="Links to these stay direct and get a short code (…/?r=abc123) instead of a redirect.">
        <Row
          label="Domains, one per line"
          wide
          error={fieldErrors.ownSiteDomains}
          hint={
            <>
              To record the visit, add this line to those sites, using an inbox's tracking address:{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 text-[12px]">{'<script async src="https://go.yourdomain.com/t/s.js"></script>'}</code>
            </>
          }
        >
          {(id) => <textarea id={id} rows={3} className="w-full border px-3 py-2 text-sm" placeholder={"yoursite.com\nyourportfolio.com"} value={form.ownSiteDomains} onChange={(e) => set("ownSiteDomains", e.target.value)} />}
        </Row>
      </Group>
    </>
  );
}

type ProbeStats = {
  waiting: number;
  sent: number;
  bounced: number;
  listedOnSite: number;
  smtp2goBounceReports: boolean;
  bouncedList: { address: string; detail: string | null; at: number; company: string | null; website: string | null }[];
};
type InboxOption = { id: string; address: string; status: string; connector: string };

/**
 * Address check: a hello from a throwaway inbox before each first campaign email, so bounces hit
 * that inbox instead of the campaign ones. Saved with the rest of the form.
 */
function ProbeSection({ form, set, num, fieldErrors }: SectionProps) {
  const stats = useQuery({ queryKey: ["probe-stats"], queryFn: () => api<ProbeStats>("/settings/probe"), refetchInterval: 60_000 });
  const inboxes = useQuery({ queryKey: ["mailboxes"], queryFn: () => api<{ mailboxes: InboxOption[] }>("/mailboxes") });
  const s = stats.data;
  const chosen = (inboxes.data?.mailboxes ?? []).find((m) => m.id === form.probeMailboxId);
  return (
    <>
      {s && !s.smtp2goBounceReports && chosen?.connector === "smtp2go" ? (
        <Notice>SMTP2GO's bounce reports are not connected yet, so no hello will go out. Set up the SMTP2GO webhook first.</Notice>
      ) : null}
      {s ? (
        <div className="grid grid-cols-3 gap-3">
          {(
            [
              ["Waiting for a hello", s.waiting, "brand"],
              ["Hellos sent", s.sent, "good"],
              ["Bounced and blocked", s.bounced, "bad"],
            ] as const
          ).map(([label, value, tone]) => (
            <div key={label} className="rounded-2xl border bg-card px-4 py-3.5 shadow-sm">
              <p className="text-xs font-medium text-muted-foreground">{label}</p>
              <p className={cn("mt-0.5 text-2xl font-extrabold tabular-nums", tone === "bad" && value > 0 && "text-destructive", tone === "good" && "text-success")}>{value.toLocaleString()}</p>
            </div>
          ))}
        </div>
      ) : (
        <Loading rows={1} />
      )}
      <Group title="Hello email" description="Before a lead's first campaign email, a short hello goes out from a throwaway inbox. If it bounces, the address is blocked and never reaches your campaign inboxes.">
        <ToggleRow label="Send a hello first" hint="Each lead's first email waits until its hello has gone out without bouncing." checked={form.probeEnabled} onChange={(v) => set("probeEnabled", v)} />
        <Row label="Inbox that sends the hellos" hint="Use a throwaway inbox, not one of your campaign inboxes." error={fieldErrors.probeMailboxId}>
          {(id) => (
            <select id={id} className={input} value={form.probeMailboxId} onChange={(e) => set("probeMailboxId", e.target.value)}>
              <option value="">Choose an inbox…</option>
              {(inboxes.data?.mailboxes ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.address}
                  {m.status !== "active" ? ` (${m.status})` : ""}
                </option>
              ))}
            </select>
          )}
        </Row>
        <Row label="Hellos per day" error={fieldErrors.probeDailyCap}>
          {(id) => <NumberBox id={id} min={1} max={1000} value={form.probeDailyCap} onChange={num("probeDailyCap")} unit="a day" />}
        </Row>
        <Row label="Wait after the hello" hint="Most bounces come back within the first hour." error={fieldErrors.probeWaitHours}>
          {(id) => <NumberBox id={id} min={0.5} max={72} step={0.5} value={form.probeWaitHours} onChange={num("probeWaitHours")} unit="hours" />}
        </Row>
        <ToggleRow label="Fast mode" hint="Send waiting hellos every minute, up to 25 at a time, instead of spreading the day's hellos over 8 hours." checked={form.probeFast} onChange={(v) => set("probeFast", v)} />
      </Group>
      <Group title="What the hello says" description="Merge tags work, such as {{first_name|there}} and {{company|you}}. A reply is kept out of your inbox.">
        <Row label="Subject" error={fieldErrors.probeSubject}>
          {(id) => <input id={id} className={input} value={form.probeSubject} onChange={(e) => set("probeSubject", e.target.value)} />}
        </Row>
        <Row label="Text" error={fieldErrors.probeBody} wide>
          {(id) => <textarea id={id} rows={5} className="w-full border px-3 py-2 text-sm" value={form.probeBody} onChange={(e) => set("probeBody", e.target.value)} />}
        </Row>
      </Group>
      {s && s.bouncedList.length > 0 ? (
        <Group title={`Bounced hellos (${s.bouncedList.length})`} description="Blocked, and never emailed by a campaign. Check them by hand if you like.">
          <ul className="grid max-h-80 overflow-auto">
            {s.bouncedList.map((b) => (
              <li key={`${b.address}-${b.at}`} className="grid gap-0.5 border-t py-2.5 text-sm first:border-t-0">
                <span className="font-medium">
                  {b.address}
                  {b.company ? <span className="font-normal text-muted-foreground"> · {b.company}</span> : null}
                  {b.website ? (
                    <a className="ml-2 text-brand underline" href={/^https?:/i.test(b.website) ? b.website : `https://${b.website}`} target="_blank" rel="noreferrer">
                      site
                    </a>
                  ) : null}
                </span>
                {b.detail ? <span className="text-[12px] text-muted-foreground">{b.detail.slice(0, 160)}</span> : null}
              </li>
            ))}
          </ul>
        </Group>
      ) : null}
    </>
  );
}

type ReplyTemplate = { name: string; body: string };

/** Answers you send often, picked from the Replies page. Saved on their own, so the form above never overwrites them. */
function SavedRepliesCard({ saved }: { saved: ReplyTemplate[] }) {
  const queryClient = useQueryClient();
  const [items, setItems] = useState<ReplyTemplate[]>(saved);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (!dirty) setItems(saved);
  }, [saved, dirty]);
  const edit = (next: ReplyTemplate[]) => {
    setItems(next);
    setDirty(true);
  };
  const save = useMutation({
    mutationFn: () => api<ReplyTemplate[]>("/settings/reply-templates", { method: "PUT", body: { templates: items.map((t) => ({ name: t.name.trim(), body: t.body })) } }),
    onSuccess: (next) => {
      queryClient.setQueryData<Settings>(["settings"], (old) => (old ? { ...old, replyTemplates: next } : old));
      setItems(next);
      setDirty(false);
      toast.success("Saved replies updated");
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not save."),
  });
  const incomplete = items.some((t) => !t.name.trim() || !t.body.trim());

  return (
    <Card
      title="Saved replies"
      description="Answers you send often. Pick one when replying from the Replies page; merge tags such as {{first_name|there}} are filled from the lead."
      actions={
        items.length < 30 ? (
          <Button size="sm" variant="outline" onClick={() => edit([...items, { name: "", body: "" }])}>
            Add a reply
          </Button>
        ) : null
      }
    >
      {items.length === 0 ? <p className="text-sm text-muted-foreground">None yet. Add one here, or save a reply you wrote from the Replies page.</p> : null}
      {items.map((t, i) => (
        <div key={i} className="grid gap-2 rounded-lg border p-3">
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <Field label="Name" maxLength={60} placeholder="Book a call" value={t.name} onChange={(e) => edit(items.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
            </div>
            <Button size="sm" variant="ghost" onClick={() => edit(items.filter((_, j) => j !== i))} aria-label={`Delete ${t.name || "this reply"}`}>
              Delete
            </Button>
          </div>
          <textarea
            className="min-h-24 border px-3 py-2 text-sm"
            maxLength={5000}
            aria-label={`Text of ${t.name || "this reply"}`}
            placeholder={"Hi {{first_name|there}},\n\n…"}
            value={t.body}
            onChange={(e) => edit(items.map((x, j) => (j === i ? { ...x, body: e.target.value } : x)))}
          />
        </div>
      ))}
      {dirty ? (
        <div className="flex items-center gap-3">
          <Button onClick={() => save.mutate()} disabled={save.isPending || incomplete}>
            {save.isPending ? "Saving…" : "Save replies"}
          </Button>
          <Button variant="ghost" onClick={() => { setItems(saved); setDirty(false); }}>
            Undo changes
          </Button>
          {incomplete ? <span className="text-sm text-muted-foreground">Each reply needs a name and some text.</span> : null}
        </div>
      ) : null}
    </Card>
  );
}

function TwoFactorCard() {
  const me = useMe();
  const enabled = Boolean(me.data?.twoFactorEnabled);
  const [password, setPassword] = useState("");
  const [setupUri, setSetupUri] = useState<string | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function start(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { data, error } = await authClient.twoFactor.enable({ password });
    setBusy(false);
    if (error || !data || !("totpURI" in data)) {
      setError(error?.message ?? "Could not start. Check the password.");
      return;
    }
    setSetupUri(data.totpURI);
    setBackupCodes(data.backupCodes);
    setPassword("");
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { error } = await authClient.twoFactor.verifyTotp({ code: code.trim() });
    setBusy(false);
    if (error) {
      setError(error.message ?? "That code did not work.");
      return;
    }
    setSetupUri(null);
    setCode("");
    toast.success("Two-step sign-in is on");
    await me.refetch();
  }

  async function turnOff(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { error } = await authClient.twoFactor.disable({ password });
    setBusy(false);
    if (error) {
      setError(error.message ?? "Could not turn it off. Check the password.");
      return;
    }
    setPassword("");
    toast.success("Two-step sign-in is off");
    await me.refetch();
  }

  const secret = setupUri ? new URL(setupUri).searchParams.get("secret") : null;

  return (
    <Card
      title="Two-step sign-in"
      description="This app will hold the keys to your inboxes. A code from an authenticator app keeps it safe if the password leaks."
    >
      {setupUri ? (
        <form onSubmit={confirm} className="grid gap-4">
          <p className="text-sm">
            In your authenticator app, add an account by setup key and enter this key:
            <code className="mt-2 block break-all rounded-md bg-muted px-3 py-2 text-sm">{secret}</code>
          </p>
          {backupCodes.length > 0 ? (
            <div className="text-sm">
              <p>Save these backup codes somewhere safe. Each works once if you lose your phone.</p>
              <code className="mt-2 block rounded-md bg-muted px-3 py-2 text-sm leading-6">{backupCodes.join("  ")}</code>
            </div>
          ) : null}
          <Field
            label="Code from the app"
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          {error ? <Notice>{error}</Notice> : null}
          <div>
            <Button type="submit" disabled={busy}>
              {busy ? "Checking…" : "Turn on"}
            </Button>
          </div>
        </form>
      ) : (
        <form onSubmit={enabled ? turnOff : start} className="grid gap-4">
          <p className="flex items-center gap-2 text-sm">{enabled ? <Badge tone="good">On</Badge> : <Badge tone="warn">Off</Badge>}{enabled ? "A code from your authenticator app is asked for at every sign-in." : "Only your password protects this app right now."}</p>
          <Field
            label="Confirm your password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {error ? <Notice>{error}</Notice> : null}
          <div>
            <Button type="submit" variant={enabled ? "outline" : "primary"} disabled={busy}>
              {busy ? "Working…" : enabled ? "Turn off two-step sign-in" : "Set up two-step sign-in"}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

