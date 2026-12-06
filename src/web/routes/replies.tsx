import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  AlarmClock,
  ArrowLeft,
  Ban,
  CalendarCheck,
  Check,
  CheckCheck,
  ChevronDown,
  CircleDot,
  Clock,
  Copy,
  Download,
  Globe,
  Inbox,
  Mail,
  MailOpen,
  MailX,
  MapPin,
  MessagesSquare,
  MoreHorizontal,
  PanelRight,
  Phone,
  Plane,
  Search,
  SendHorizontal,
  Sparkles,
  Star,
  Tag,
  ThumbsDown,
  TriangleAlert,
  UserX,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { Avatar, Badge, Button, buttonClass, Drawer, LinkedText, Loading, Menu, Notice, type MenuItem } from "@/components/ui";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { renderTemplate } from "../../core/content/merge";

export type Conversation = {
  id: string;
  fromAddress: string;
  toAddress: string;
  subject: string;
  kind: string;
  category: string | null;
  at: number;
  snoozedUntil: number | null;
  unread: boolean;
  unreadCount: number;
  messages: number;
  snippet: string;
  campaignId: string | null;
  campaignName: string | null;
  leadId: string | null;
  name: string;
  company: string;
  website?: string;
  last: { direction: "in" | "out"; at: number; snippet: string };
  starred: boolean;
};
type ThreadMessage = {
  id: string;
  direction: "in" | "out";
  kind: string;
  fromAddress: string;
  toAddress: string;
  subject: string;
  bodyText: string | null;
  at: string | number;
  status: string;
  deliveryStatus: string | null;
  deliveryDetail: string | null;
  category: string | null;
  campaignName: string | null;
  stepPosition: number | null;
};
type LeadCampaign = { campaignId: string; name: string; campaignStatus: string; state: string; stopReason: string | null; stepsSent: number; steps: number; nextDueAt: number };
type Detail = {
  message: { id: string; fromAddress: string; toAddress: string; subject: string; kind: string; category: string | null; readAt: string | null; unread: boolean; snoozedUntil: string | null; at: string; hasRaw: boolean };
  conversation: ThreadMessage[];
  lead: {
    id: string;
    firstName: string;
    lastName: string;
    company: string;
    website: string;
    phone: string;
    city: string;
    state: string;
    country: string;
    timezone: string | null;
    notes: string;
    verification: string;
  } | null;
  campaigns: LeadCampaign[];
  inbox: { id: string; address: string; fromName: string; status: string } | null;
  suppression: { reason: string; note: string | null } | null;
  canReply: boolean;
};
type Counts = Record<string, { total: number; unread: number }>;
type Template = { name: string; body: string };

export const CATEGORY_LABEL: Record<string, string> = {
  interested: "Interested",
  meeting_booked: "Meeting booked",
  not_interested: "Not interested",
  out_of_office: "Out of office",
  wrong_person: "Wrong person",
  do_not_contact: "Do not contact",
};
const CATEGORY_TONE: Record<string, "good" | "warn" | "bad" | "neutral" | "brand"> = {
  interested: "good",
  meeting_booked: "brand",
  not_interested: "neutral",
  out_of_office: "neutral",
  wrong_person: "warn",
  do_not_contact: "bad",
};
const CATEGORY_ICON: Record<string, LucideIcon> = {
  interested: Sparkles,
  meeting_booked: CalendarCheck,
  not_interested: ThumbsDown,
  out_of_office: Plane,
  wrong_person: UserX,
  do_not_contact: Ban,
};

type Folder = { key: string; label: string; view: string; category?: string; starred?: boolean; icon: LucideIcon; count?: (c: Counts) => number | undefined; unreadStyle?: boolean };
const FOLDERS: Folder[] = [
  { key: "all", label: "All replies", view: "replies", icon: Inbox, count: (c) => c.reply?.total },
  { key: "unread", label: "Unread", view: "unread", icon: CircleDot, count: (c) => c.reply?.unread, unreadStyle: true },
  { key: "starred", label: "Starred", view: "all", starred: true, icon: Star, count: (c) => c.starred?.total },
  { key: "interested", label: "Interested", view: "replies", category: "interested", icon: Sparkles },
  { key: "meeting_booked", label: "Meeting booked", view: "replies", category: "meeting_booked", icon: CalendarCheck },
  { key: "not_interested", label: "Not interested", view: "replies", category: "not_interested", icon: ThumbsDown },
  { key: "wrong_person", label: "Wrong person", view: "replies", category: "wrong_person", icon: UserX },
  { key: "auto", label: "Out of office", view: "auto", icon: Plane, count: (c) => c.auto_reply?.total },
  { key: "bounces", label: "Bounces", view: "bounces", icon: MailX, count: (c) => c.bounce?.total },
  { key: "other", label: "Other mail", view: "other", icon: Mail, count: (c) => c.other?.total },
  { key: "snoozed", label: "Snoozed", view: "snoozed", icon: AlarmClock, count: (c) => c.snoozed?.total },
];

const PAGE = 50;
const isTyping = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
const displayName = (c: { name: string; fromAddress: string }) => c.name || c.fromAddress;
const toMs = (v: string | number) => (typeof v === "number" ? v : Date.parse(v));

/** "now", "5m", "3h", "Mon", "Dec 1": short enough for a list row. */
export function shortTime(at: number, now = Date.now()) {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  const d = new Date(at);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (s < 6 * 86_400) return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== today.getFullYear() ? { year: "2-digit" } : {}) });
}

function dayLabel(at: number, now = Date.now()) {
  const d = new Date(at);
  const today = new Date(now);
  const yesterday = new Date(now - 86_400_000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
}

/**
 * Splits an email into what the person wrote and the quoted history under it
 * ("On Tue … wrote:", "> lines", "-----Original Message-----", Outlook's From:/Sent: block).
 * The "On … wrote:" line may be wrapped over two lines.
 */
export function splitQuoted(text: string): { main: string; quoted: string } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    const next = (lines[i + 1] ?? "").trim();
    const starts =
      /^On .{5,250}wrote:$/i.test(t) ||
      (/^On .{5,200}/i.test(t) && !/wrote:$/i.test(t) && /wrote:$/i.test(next) && `${t} ${next}`.length < 300) ||
      /^-{2,}\s*Original Message\s*-{2,}$/i.test(t) ||
      /^_{10,}$/.test(t) ||
      (/^From:\s/i.test(t) && /^(Sent|Date|To):\s/i.test(next)) ||
      (t.startsWith(">") && lines.slice(i).every((l) => l.trim() === "" || l.trim().startsWith(">")));
    if (starts && i > 0) {
      const main = lines.slice(0, i).join("\n").trim();
      if (main) return { main, quoted: lines.slice(i).join("\n").trim() };
    }
  }
  return { main: text.trim(), quoted: "" };
}

/** Snooze choices, worked out in the owner's own clock. */
function snoozeChoices(now = new Date()): { label: string; at: number }[] {
  const at = (days: number, hour: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(hour, 0, 0, 0);
    return d.getTime();
  };
  const nextMonday = (8 - now.getDay()) % 7 || 7;
  return [
    { label: "In 3 hours", at: now.getTime() + 3 * 3_600_000 },
    { label: "Tomorrow morning", at: at(1, 9) },
    { label: "In 3 days", at: at(3, 9) },
    { label: "Next week", at: at(nextMonday, 9) },
    { label: "In 2 weeks", at: at(14, 9) },
  ];
}
const whenText = (at: number) => new Date(at).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function RepliesPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const openParam = useRouterState({ select: (s) => (s.location.search as Record<string, unknown>).open as string | undefined });
  const [folderKey, setFolderKey] = useState("all");
  const [campaignId, setCampaignId] = useState("");
  const [searchText, setSearchText] = useState("");
  const search = useDebounced(searchText.trim(), 250);
  const [limit, setLimit] = useState(PAGE);
  const [selected, setSelected] = useState<Conversation | null>(null);
  const [panelOpen, setPanelOpen] = useState(() => localStorage.getItem("replies-panel") !== "closed");
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const frameHeight = useFillHeight(frameRef, selected !== null);
  const folder = FOLDERS.find((f) => f.key === folderKey) ?? FOLDERS[0]!;

  const counts = useQuery({ queryKey: ["inbox-counts"], queryFn: () => api<Counts>("/inbox/counts"), refetchInterval: 30_000 });
  const campaigns = useQuery({ queryKey: ["campaigns"], queryFn: () => api<{ id: string; name: string; status: string }[]>("/campaigns") });
  const params = new URLSearchParams({ view: folder.view, limit: String(limit), ...(folder.category ? { category: folder.category } : {}), ...(folder.starred ? { starred: "1" } : {}), ...(campaignId ? { campaignId } : {}), ...(search ? { search } : {}) });
  const list = useQuery({
    queryKey: ["inbox", "conversations", params.toString()],
    queryFn: () => api<{ conversations: Conversation[]; total: number }>(`/inbox/conversations?${params}`),
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });
  const rows = list.data?.conversations ?? [];
  // The open conversation follows the list when it refreshes (a new message, a new label), and stays open when it leaves the view.
  const current = (selected && rows.find((r) => r.fromAddress === selected.fromAddress)) ?? selected;

  // A link from elsewhere (?open=msg_…) opens that conversation, even when another one is open.
  useEffect(() => {
    if (openParam) setSelected(null);
  }, [openParam]);
  // A link from elsewhere (?open=msg_…) opens that conversation.
  const linked = useQuery({
    queryKey: ["inbox-message", String(openParam ?? "")],
    queryFn: () => api<Detail>(`/inbox/${String(openParam)}`),
    enabled: typeof openParam === "string" && openParam.length > 0 && !selected,
  });
  useEffect(() => {
    if (!linked.data || selected) return;
    const m = linked.data.message;
    const lead = linked.data.lead;
    setSelected({
      id: m.id,
      fromAddress: m.fromAddress,
      toAddress: m.toAddress,
      subject: m.subject,
      kind: m.kind,
      category: m.category,
      at: toMs(m.at),
      snoozedUntil: m.snoozedUntil ? toMs(m.snoozedUntil) : null,
      unread: m.unread,
      unreadCount: m.unread ? 1 : 0,
      messages: 1,
      snippet: "",
      campaignId: null,
      campaignName: null,
      leadId: lead?.id ?? null,
      name: lead ? [lead.firstName, lead.lastName].filter(Boolean).join(" ") : "",
      company: lead?.company ?? "",
      website: lead?.website ?? "",
      last: { direction: "in", at: toMs(m.at), snippet: "" },
      starred: false,
    });
  }, [linked.data, selected]);

  const choose = useCallback(
    (row: Conversation | null) => {
      setSelected(row);
      if (openParam) void navigate({ to: "/replies", search: {}, replace: true });
    },
    [openParam, navigate],
  );

  function changeFolder(key: string) {
    setFolderKey(key);
    setLimit(PAGE);
    choose(null);
  }

  // Keyboard: j/k or arrows move, / searches, r replies, u marks unread, Esc closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || document.querySelector("[role=dialog],[role=menu],dialog[open]")) return;
      const at = current ? rows.findIndex((r) => r.fromAddress === current.fromAddress) : -1;
      if (e.key === "j" || e.key === "ArrowDown") {
        const next = rows[Math.min(at + 1, rows.length - 1)];
        if (next) {
          e.preventDefault();
          choose(next);
        }
      } else if (e.key === "k" || e.key === "ArrowUp") {
        const prev = rows[Math.max(at - 1, 0)];
        if (prev) {
          e.preventDefault();
          choose(prev);
        }
      } else if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "r" && current) {
        e.preventDefault();
        document.getElementById("composer")?.focus();
      } else if (e.key === "Escape" && current) {
        choose(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [rows, current, choose]);

  // On a phone the open conversation takes the whole screen: the tab bar steps aside (styles.css).
  useEffect(() => {
    if (!current) return;
    document.body.dataset.threadOpen = "";
    return () => {
      delete document.body.dataset.threadOpen;
    };
  }, [current]);

  // Keep the chosen row in view as j/k move through the list.
  useEffect(() => {
    if (!current) return;
    listRef.current?.querySelector<HTMLElement>(`[data-address="${CSS.escape(current.fromAddress)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current]);

  const togglePanel = () =>
    setPanelOpen((open) => {
      localStorage.setItem("replies-panel", open ? "closed" : "open");
      return !open;
    });
  const refresh = useCallback(async () => {
    await Promise.all([queryClient.invalidateQueries({ queryKey: ["inbox"] }), queryClient.invalidateQueries({ queryKey: ["inbox-counts"] })]);
  }, [queryClient]);
  const star = useStar(refresh);

  const folderItems: MenuItem[] = FOLDERS.flatMap((f, i): MenuItem[] => {
    const Icon = f.icon;
    const n = counts.data && f.count ? f.count(counts.data) : undefined;
    const item: MenuItem = { label: f.label, icon: <Icon />, active: f.key === folderKey, hint: n ? n.toLocaleString() : undefined, onSelect: () => changeFolder(f.key) };
    return i === 3 ? [{ heading: "By label" }, item] : i === 7 ? ["separator", item] : [item];
  });
  const campaignItems: MenuItem[] = [
    { label: "Every campaign", active: !campaignId, onSelect: () => setCampaignId("") },
    "separator",
    ...(campaigns.data ?? []).filter((c) => c.status !== "archived").map((c) => ({ label: c.name, active: c.id === campaignId, onSelect: () => setCampaignId(c.id) })),
  ];
  const campaignName = campaigns.data?.find((c) => c.id === campaignId)?.name;
  const FolderIcon = folder.icon;

  return (
    <div className="-mx-4 -mt-5 md:mx-[-1rem] md:mt-0">
      <div
        ref={frameRef}
        style={frameHeight ? { height: frameHeight } : undefined}
        className={cn(
          "grid h-[calc(100dvh-8rem)] min-h-[24rem] overflow-hidden bg-card md:h-[calc(100dvh-12rem)] md:min-h-[34rem] md:rounded-2xl md:border md:shadow-sm",
          "md:grid-cols-[19rem_1fr] lg:grid-cols-[22rem_1fr]",
          panelOpen && current && "xl:grid-cols-[22rem_1fr_19rem]",
        )}
      >
        {/* Conversations */}
        <section aria-label="Conversations" className={cn("flex min-h-0 flex-col md:border-r", current && "hidden md:flex")}>
          <div className="grid gap-2 border-b p-3">
            <div className="flex items-center gap-1.5">
              <Menu
                label="Choose a folder"
                align="start"
                items={folderItems}
                triggerClassName="flex h-11 items-center gap-2 rounded-[0.625rem] px-2.5 text-sm font-bold hover:bg-accent md:h-9"
                trigger={
                  <>
                    <FolderIcon className="size-4 text-brand" aria-hidden />
                    {folder.label}
                    <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
                  </>
                }
              />
              <span className="flex-1" />
              <Menu
                label="Filter by campaign"
                items={campaignItems}
                triggerClassName={cn(buttonClass("ghost", "sm"), "max-w-40", campaignId && "bg-brand-soft text-brand")}
                trigger={
                  <>
                    <Zap aria-hidden />
                    <span className="truncate">{campaignName ?? "Campaign"}</span>
                  </>
                }
              />
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <input
                ref={searchRef}
                type="search"
                aria-label="Search conversations"
                className="h-11 w-full border pr-3 pl-9 text-sm md:h-9"
                placeholder="Search name, company, email, subject"
                value={searchText}
                onChange={(e) => {
                  setSearchText(e.target.value);
                  setLimit(PAGE);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") (e.target as HTMLInputElement).blur();
                  if (e.key === "Enter" && rows[0]) choose(rows[0]);
                }}
              />
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {list.isError ? (
              <div className="p-3">
                <Notice>Could not load conversations.</Notice>
              </div>
            ) : !list.data ? (
              <Loading className="p-4" rows={5} />
            ) : rows.length === 0 ? (
              <div className="grid place-items-center gap-2 px-6 py-16 text-center">
                <span className="grid size-12 place-items-center rounded-2xl bg-brand-soft text-brand">
                  {search ? <Search className="size-6" aria-hidden /> : <CheckCheck className="size-6" aria-hidden />}
                </span>
                <p className="font-bold">{search ? "Nothing matches" : folder.key === "unread" ? "All caught up" : folder.starred ? "No starred people yet" : "Nothing here yet"}</p>
                <p className="text-sm text-muted-foreground">
                  {search ? "Try a name, a company or an address." : folder.starred ? "Star a conversation to pin it at the top of your replies." : "New replies land here within a few minutes of arriving."}
                </p>
              </div>
            ) : (
              <ul ref={listRef} className="divide-y divide-border/70">
                {rows.map((row, i) => {
                  // Starred people are pinned above the rest; label the two groups when both are there.
                  const pinned = !folder.starred && rows.some((r) => r.starred) && rows.some((r) => !r.starred);
                  const heading = pinned && i === 0 ? "Starred" : pinned && !row.starred && rows[i - 1]?.starred ? "Everyone else" : null;
                  return (
                    <Fragment key={row.fromAddress}>
                      {heading ? (
                        <li className="flex items-center gap-1.5 bg-muted/50 px-3.5 py-1.5 text-[11px] font-bold tracking-wide text-muted-foreground uppercase" aria-hidden>
                          {heading === "Starred" ? <Star className="size-3 fill-amber-400 text-amber-400" /> : null}
                          {heading}
                        </li>
                      ) : null}
                      <ConversationRow row={row} active={current?.fromAddress === row.fromAddress} onOpen={() => choose(row)} onStar={(on) => star.mutate({ row, on })} />
                    </Fragment>
                  );
                })}
              </ul>
            )}
            {list.data && rows.length < list.data.total ? (
              <div className="p-3">
                <Button variant="ghost" size="sm" className="w-full" onClick={() => setLimit((l) => Math.min(l + PAGE, 200))} disabled={list.isFetching || limit >= 200}>
                  {limit >= 200 ? "Search to find older ones" : list.isFetching ? "Loading…" : `Show more (${(list.data.total - rows.length).toLocaleString()} more)`}
                </Button>
              </div>
            ) : null}
          </div>
        </section>

        {/* The conversation (and, on wide screens, the contact details beside it) */}
        {current ? (
          <Thread key={current.fromAddress} row={current} panelOpen={panelOpen} onTogglePanel={togglePanel} onBack={() => choose(null)} onChanged={refresh} onLeave={() => choose(null)} />
        ) : (
          <section aria-label="Conversation" className="hidden min-w-0 place-items-center bg-[radial-gradient(circle_at_50%_40%,var(--brand-soft),transparent_60%)] p-8 text-center md:grid">
            <div className="grid justify-items-center gap-3">
              <span className="grid size-16 animate-pop place-items-center rounded-3xl bg-card text-brand shadow-md">
                <MessagesSquare className="size-8" aria-hidden />
              </span>
              <p className="font-bold">Pick a conversation</p>
              <p className="max-w-xs text-sm text-muted-foreground">Everything you and this person said, in one thread. Answer right here; it goes from the inbox they wrote to.</p>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

/**
 * The inbox box reaches the bottom of the window, whatever the header above it takes:
 * the window height, less where the box starts and the page's own bottom padding.
 */
const PHONE = "(max-width: 767px)";
/** True below the md breakpoint, where the thread header keeps only star, snooze and a menu. */
function useIsPhone(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia(PHONE);
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    () => window.matchMedia(PHONE).matches,
    () => false,
  );
}

function useFillHeight(ref: React.RefObject<HTMLElement | null>, remeasureKey?: unknown): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const measure = () => {
      const el = ref.current;
      if (!el) return;
      const main = el.closest("main");
      // On a phone the room at the bottom is the tab bar itself while it shows (main's padding is a little more).
      const tabbar = document.querySelector<HTMLElement>(".mobile-tabbar");
      const tabbarShown = tabbar && getComputedStyle(tabbar).display !== "none";
      // An open conversation on a phone runs to the bottom edge (its reply box keeps clear of the home bar itself).
      const threadOnPhone = "threadOpen" in document.body.dataset && window.matchMedia(PHONE).matches;
      const bottomPad = threadOnPhone ? 0 : tabbarShown ? tabbar.getBoundingClientRect().height : main ? parseFloat(getComputedStyle(main).paddingBottom) || 0 : 0;
      // offsetTop, not getBoundingClientRect: the page's fade-in moves it while it animates.
      let top = 0;
      for (let n: HTMLElement | null = el; n; n = n.offsetParent as HTMLElement | null) top += n.offsetTop;
      // visualViewport shrinks when the phone keyboard opens, so the reply box and Send stay above it.
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      setHeight(Math.max(window.innerWidth < 768 ? 320 : 480, Math.floor(viewport - top - bottomPad)));
    };
    measure();
    // Once more after the browser has applied this commit's effects (the thread flag among them).
    const frame = requestAnimationFrame(measure);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    const header = ref.current?.previousElementSibling;
    const watch = header ? new ResizeObserver(measure) : null;
    if (header && watch) watch.observe(header);
    // Opening a conversation flags <body>, which hides the phone's top and tab bars: measure again then.
    const flags = new MutationObserver(measure);
    flags.observe(document.body, { attributes: true, attributeFilter: ["data-thread-open"] });
    return () => {
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
      watch?.disconnect();
      flags.disconnect();
      cancelAnimationFrame(frame);
    };
    // Opening a conversation on a phone hides the tab bar, which changes the room at the bottom.
  }, [ref, remeasureKey]);
  return height;
}

function ConversationRow({ row, active, onOpen, onStar }: { row: Conversation; active: boolean; onOpen: () => void; onStar: (on: boolean) => void }) {
  const unread = row.unreadCount > 0;
  const shownAt = row.snoozedUntil && row.snoozedUntil > Date.now() ? row.snoozedUntil : Math.max(row.last.at, row.at);
  return (
    <li data-address={row.fromAddress} className="group/row relative">
      <button
        type="button"
        onClick={onOpen}
        aria-current={active ? "true" : undefined}
        className={cn(
          "relative flex w-full gap-3 px-3.5 py-3 text-left transition-colors duration-150 hover:bg-accent/70",
          "before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:scale-y-0 before:rounded-r-full before:bg-brand before:transition-transform before:duration-300",
          active && "bg-brand-soft/80 before:scale-y-100 hover:bg-brand-soft/80",
        )}
      >
        <span className="relative">
          <Avatar name={row.name} email={row.fromAddress} website={row.website} />
          {unread ? <span className="absolute -top-0.5 -right-0.5 size-3 rounded-full border-2 border-card bg-brand" aria-hidden /> : null}
        </span>
        <span className="grid min-w-0 flex-1 gap-0.5">
          {unread ? <span className="sr-only">Unread.</span> : null}
          <span className="flex items-baseline justify-between gap-2">
            <span className={cn("truncate text-[14px]", unread ? "font-bold" : "font-semibold")}>{displayName(row)}</span>
            <time className={cn("shrink-0 text-xs md:text-[11px] tabular-nums", unread ? "font-semibold text-brand" : "text-muted-foreground")} dateTime={new Date(shownAt).toISOString()}>
              {row.snoozedUntil && row.snoozedUntil > Date.now() ? <AlarmClock className="mr-0.5 inline size-3 align-[-2px]" aria-label="Snoozed until" /> : null}
              {shortTime(shownAt)}
            </time>
          </span>
          {row.company || row.name ? <span className="truncate text-xs text-muted-foreground">{row.company || row.fromAddress}</span> : null}
          <span className="flex items-center gap-2 pr-6">
            <span className={cn("line-clamp-1 flex-1 text-[13px]", unread ? "text-foreground" : "text-muted-foreground")}>
              {row.last.direction === "out" ? <span className="font-medium text-foreground/70">You: </span> : null}
              {row.last.snippet.replace(/\s+/g, " ").trim() || row.subject || "(empty)"}
            </span>
            {row.unreadCount > 1 ? <span className="min-w-5 rounded-full bg-brand px-1.5 text-center text-[11px] leading-5 font-bold text-white tabular-nums">{row.unreadCount}</span> : null}
          </span>
          {row.category || row.campaignName ? (
            <span className="mt-1 flex min-w-0 items-center gap-1.5">
              {row.category ? <Badge tone={CATEGORY_TONE[row.category] ?? "neutral"}>{CATEGORY_LABEL[row.category] ?? row.category}</Badge> : null}
              {row.campaignName ? <span className="truncate text-xs md:text-[11px] text-muted-foreground">{row.campaignName}</span> : null}
            </span>
          ) : null}
        </span>
      </button>
      <StarButton
        starred={row.starred}
        onToggle={onStar}
        className={cn("absolute right-0.5 bottom-0.5 max-md:size-11 md:right-2 md:bottom-2.5", !row.starred && "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 max-md:opacity-100")}
      />
    </li>
  );
}

function Thread({
  row,
  panelOpen,
  onTogglePanel,
  onBack,
  onChanged,
  onLeave,
}: {
  row: Conversation;
  panelOpen: boolean;
  onTogglePanel: () => void;
  onBack: () => void;
  onChanged: () => Promise<void>;
  onLeave: () => void;
}) {
  const queryClient = useQueryClient();
  const detail = useQuery({
    queryKey: ["inbox-message", row.id],
    queryFn: () => api<Detail>(`/inbox/${row.id}`),
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });
  const [panelDrawer, setPanelDrawer] = useState(false);
  const isPhone = useIsPhone();
  const refresh = useCallback(async () => {
    await Promise.all([onChanged(), queryClient.invalidateQueries({ queryKey: ["inbox-message"] })]);
  }, [onChanged, queryClient]);
  const star = useStar(onChanged);

  const patch = useMutation({
    mutationFn: (body: { category?: string | null }) => api(`/inbox/${row.id}`, { method: "PATCH", body }),
    onSuccess: async (_r, body) => {
      if (body.category === "do_not_contact") toast.success("On the do-not-contact list. Nothing more will be sent to them.");
      else if (body.category) toast.success(`Labelled ${CATEGORY_LABEL[body.category]?.toLowerCase()}`);
      await refresh();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not save."),
  });
  const readThread = useMutation({
    mutationFn: (read: boolean) => api(`/inbox/${row.id}/read-thread`, { method: "POST", body: { read } }),
    onSuccess: async (_r, read) => {
      if (!read) {
        toast.success("Marked as unread");
        onLeave();
      }
      await refresh();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not save."),
  });
  const snooze = useMutation({
    mutationFn: (until: number | null) => api(`/inbox/${row.id}/snooze-thread`, { method: "POST", body: { until } }),
    onSuccess: async (_r, until) => {
      if (until) {
        toast.success(`Snoozed until ${whenText(until)}`);
        onLeave();
      } else toast.success("Back in the inbox");
      await refresh();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not snooze it."),
  });

  // Opening a conversation reads it; a new message arriving while it is open is read too (once per newest message).
  const readFor = useRef<string | null>(null);
  useEffect(() => {
    if (row.unreadCount === 0 || readFor.current === row.id) return;
    readFor.current = row.id;
    readThread.mutate(true);
  }, [row.id, row.unreadCount, readThread]);

  const d = detail.data && detail.data.message.fromAddress === row.fromAddress ? detail.data : null;
  const name = d?.lead ? [d.lead.firstName, d.lead.lastName].filter(Boolean).join(" ") : row.name;
  const category = d?.message.category ?? row.category;
  const snoozedUntil = d?.message.snoozedUntil ? toMs(d.message.snoozedUntil) : null;
  const categoryItems: MenuItem[] = Object.entries(CATEGORY_LABEL).map(([key, label]) => {
    const Icon = CATEGORY_ICON[key] ?? Tag;
    return {
      label,
      icon: <Icon />,
      active: category === key,
      tone: key === "do_not_contact" ? ("danger" as const) : undefined,
      onSelect: () => {
        if (key === "do_not_contact" && category !== key && !window.confirm(`Put ${row.fromAddress} on the do-not-contact list? Every campaign stops for them and the app will never email them again.`)) return;
        patch.mutate({ category: category === key ? null : key });
      },
    };
  });
  const canLabel = (d?.message.kind ?? row.kind) === "reply";

  return (
    <>
      <section aria-label="Conversation" className="flex min-h-0 min-w-0 flex-col">
      <div className="flex items-center gap-1 border-b px-1.5 pt-[max(0.375rem,env(safe-area-inset-top))] pb-1.5 md:gap-2 md:px-4 md:py-2.5">
        <button type="button" className="grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground active:bg-accent md:hidden" onClick={onBack} aria-label="Back to conversations">
          <ArrowLeft className="size-5" aria-hidden />
        </button>
        {/* Tapping the person opens their details (below the width where the panel sits beside the thread). */}
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl py-1 text-left xl:pointer-events-none"
          onClick={() => (window.matchMedia("(min-width: 1280px)").matches ? undefined : setPanelDrawer(true))}
          aria-label={`Details for ${name || row.fromAddress}`}
        >
          <Avatar name={name} email={row.fromAddress} website={d?.lead?.website ?? row.website} size="sm" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px] leading-tight font-bold">{name || row.fromAddress}</span>
            <span className="block truncate text-xs text-muted-foreground">
              {(d?.lead?.company ?? row.company) || (name ? row.fromAddress : null)}
              {!isPhone && name && (d?.lead?.company ?? row.company) ? ` · ${row.fromAddress}` : null}
            </span>
          </span>
        </button>
        {category ? (
          <span className="hidden sm:inline-flex">
            <Badge tone={CATEGORY_TONE[category] ?? "neutral"}>{CATEGORY_LABEL[category] ?? category}</Badge>
          </span>
        ) : null}
        <StarButton starred={row.starred} onToggle={(on) => star.mutate({ row, on })} className="size-11 md:size-8" />
        {canLabel && !isPhone ? (
          <Menu label="Label this reply" items={categoryItems} trigger={<Tag aria-hidden />} triggerClassName={cn(buttonClass("ghost", "sm"), "px-2")} />
        ) : null}
        <Menu
          label="Snooze"
          triggerClassName={cn(buttonClass("ghost", "sm"), "w-11 px-0 md:w-auto md:px-2", snoozedUntil && "text-brand")}
          trigger={<AlarmClock aria-hidden />}
          items={[
            { heading: "Hide until" },
            ...snoozeChoices().map((c) => ({ label: c.label, hint: new Date(c.at).toLocaleDateString(undefined, { weekday: "short", hour: "numeric" }), onSelect: () => snooze.mutate(c.at) })),
            ...(snoozedUntil ? ["separator" as const, { label: "Wake it now", icon: <AlarmClock />, onSelect: () => snooze.mutate(null) }] : []),
          ]}
        />
        <Button variant="ghost" size="sm" className="hidden px-2 sm:inline-flex" onClick={() => readThread.mutate(false)} disabled={readThread.isPending} aria-label="Mark as unread" title="Mark as unread">
          <Mail aria-hidden />
        </Button>
        <Menu
          label="More"
          triggerClassName={cn(buttonClass("ghost", "sm"), "w-11 px-0 md:w-auto md:px-2")}
          trigger={<MoreHorizontal aria-hidden />}
          items={[
            ...(isPhone ? [{ label: "Contact details", icon: <PanelRight />, onSelect: () => setPanelDrawer(true) }] : []),
            ...(isPhone && canLabel ? (["separator", { heading: "Label as" }, ...categoryItems, "separator"] as MenuItem[]) : []),
            { label: "Mark as unread", icon: <Mail />, onSelect: () => readThread.mutate(false) },
            { label: "Copy email address", icon: <Copy />, onSelect: () => void navigator.clipboard.writeText(row.fromAddress).then(() => toast.success("Copied")) },
            ...(d?.message.hasRaw ? [{ label: "Download the original", icon: <Download />, onSelect: () => window.open(`/api/inbox/${row.id}/raw`, "_blank") }] : []),
            ...(canLabel && category !== "do_not_contact"
              ? [
                  "separator" as const,
                  {
                    label: "Do not contact",
                    icon: <Ban />,
                    tone: "danger" as const,
                    onSelect: () => {
                      if (window.confirm(`Put ${row.fromAddress} on the do-not-contact list? Every campaign stops for them and the app will never email them again.`)) patch.mutate({ category: "do_not_contact" });
                    },
                  },
                ]
              : []),
          ]}
        />
        <Button
          variant="ghost"
          size="sm"
          className={cn("hidden px-2 md:inline-flex", panelOpen && "xl:bg-brand-soft xl:text-brand")}
          onClick={() => (window.matchMedia("(min-width: 1280px)").matches ? onTogglePanel() : setPanelDrawer(true))}
          aria-label="Contact details"
          title="Contact details"
        >
          <PanelRight aria-hidden />
        </Button>
      </div>

      {!d ? (
        <Loading className="p-5" />
      ) : (
        <>
          {snoozedUntil ? (
            <div className="flex items-center justify-between gap-2 border-b bg-warning/8 px-4 py-2 text-[13px]">
              <span className="flex items-center gap-2">
                <AlarmClock className="size-4 text-warning" aria-hidden />
                Snoozed until {whenText(snoozedUntil)}
              </span>
              <Button variant="ghost" size="sm" onClick={() => snooze.mutate(null)} disabled={snooze.isPending}>
                Wake it now
              </Button>
            </div>
          ) : null}
          <Messages detail={d} name={name} />
          <Composer key={row.fromAddress} row={row} detail={d} name={name} onSent={refresh} />
        </>
      )}
      </section>
      {d && panelOpen ? (
        <aside aria-label="Contact details" className="hidden min-h-0 overflow-y-auto border-l xl:block">
          <ContactPanel detail={d} row={row} onChanged={refresh} />
        </aside>
      ) : null}
      <Drawer open={panelDrawer && Boolean(d)} onClose={() => setPanelDrawer(false)} title={name || row.fromAddress} subtitle={name ? row.fromAddress : undefined}>
        {d ? <ContactPanel detail={d} row={row} onChanged={refresh} bare /> : null}
      </Drawer>
    </>
  );
}

/** The thread: day dividers, bubbles (theirs left, yours right), sequence emails labelled, quoted history folded. */
function Messages({ detail, name }: { detail: Detail; name: string }) {
  const scroller = useRef<HTMLDivElement>(null);
  const items = detail.conversation;
  const lastId = items.at(-1)?.id;
  // The owner's own replies (newest three) are looked up in the inbox's Sent folder, as proof they went out.
  const toCheck = useMemo(() => new Set(items.filter((m) => m.direction === "out" && m.kind === "manual" && m.status === "sent").slice(-3).map((m) => m.id)), [items]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastId]);

  return (
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto bg-[linear-gradient(180deg,var(--background),color-mix(in_srgb,var(--background)_40%,white))] px-3 py-4 md:px-6">
      {items.length === 0 ? <p className="py-10 text-center text-sm text-muted-foreground">No messages.</p> : null}
      <ol className="mx-auto grid max-w-3xl gap-1">
        {items.map((m, i) => {
          const at = toMs(m.at);
          const prev = items[i - 1];
          const newDay = !prev || new Date(toMs(prev.at)).toDateString() !== new Date(at).toDateString();
          const sameRun = prev && !newDay && prev.direction === m.direction && at - toMs(prev.at) < 15 * 60_000;
          const subjectChanged = !prev || normSubject(prev.subject) !== normSubject(m.subject);
          return (
            <Fragment key={m.id}>
              {newDay ? (
                <li className="my-3 flex justify-center" aria-hidden>
                  <span className="rounded-full border bg-card/95 px-3 py-0.5 text-[11px] font-semibold text-muted-foreground shadow-xs backdrop-blur">{dayLabel(at)}</span>
                </li>
              ) : null}
              <Bubble m={m} theirName={name || m.fromAddress} showSubject={subjectChanged} tight={Boolean(sameRun)} checkSent={toCheck.has(m.id)} />
            </Fragment>
          );
        })}
      </ol>
    </div>
  );
}

const normSubject = (s: string) => s.replace(/^\s*((re|fwd?|aw|sv)\s*:\s*)+/i, "").trim().toLowerCase();

function Bubble({ m, theirName, showSubject, tight, checkSent }: { m: ThreadMessage; theirName: string; showSubject: boolean; tight: boolean; checkSent: boolean }) {
  const [showQuote, setShowQuote] = useState(false);
  const mine = m.direction === "out";
  const sequence = mine && (m.kind === "campaign" || m.kind === "legacy");
  const { main, quoted } = splitQuoted(m.bodyText ?? "");
  const at = toMs(m.at);
  const time = new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const label = sequence ? `${m.stepPosition !== null ? `Email ${m.stepPosition + 1}` : "Sequence email"}${m.campaignName ? ` · ${m.campaignName}` : ""}` : mine ? "You" : null;
  const system = !mine && (m.kind === "bounce" || m.kind === "auto_reply");

  return (
    <li className={cn("flex animate-fade-up", mine ? "justify-end" : "justify-start", tight ? "mt-0.5" : "mt-3")}>
      <div className={cn("grid max-w-[min(36rem,88%)] gap-1", mine ? "justify-items-end" : "justify-items-start")}>
        {!tight && label ? <span className="px-1 text-xs md:text-[11px] font-semibold text-muted-foreground">{label}</span> : null}
        {!tight && !mine ? <span className="px-1 text-xs md:text-[11px] font-semibold text-muted-foreground">{system ? (m.kind === "bounce" ? "Bounce report" : "Automatic reply") : theirName}</span> : null}
        <div
          className={cn(
            "rounded-[1.15rem] px-4 py-2.5 text-[14px] leading-relaxed break-words whitespace-pre-wrap shadow-xs",
            mine && !sequence && "rounded-br-md bg-brand text-white",
            sequence && "rounded-br-md border border-brand/15 bg-brand-soft text-foreground",
            !mine && !system && "rounded-bl-md border bg-card",
            system && "rounded-bl-md border border-dashed bg-muted/60 text-muted-foreground",
          )}
        >
          {showSubject && m.subject ? <p className={cn("mb-1 text-[12px] font-bold", mine && !sequence ? "text-white/80" : "text-muted-foreground")}>{m.subject}</p> : null}
          {main ? <LinkedText text={main} linkClassName={mine && !sequence ? "text-white" : "text-brand"} /> : <span className="italic opacity-70">(empty)</span>}
          {quoted ? (
            <>
              <button
                type="button"
                onClick={() => setShowQuote((s) => !s)}
                className={cn("mt-1.5 block rounded-full px-2 text-[12px] leading-5 font-bold", mine && !sequence ? "bg-white/20 text-white" : "bg-muted text-muted-foreground hover:text-foreground")}
                aria-expanded={showQuote}
                title={showQuote ? "Hide the earlier emails" : "Show the earlier emails"}
              >
                •••
              </button>
              {showQuote ? <p className={cn("mt-2 border-l-2 pl-3 text-[13px]", mine && !sequence ? "border-white/40 text-white/85" : "border-border text-muted-foreground")}>{quoted}</p> : null}
            </>
          ) : null}
        </div>
        <span className="flex items-center gap-1 px-1 text-xs md:text-[11px] text-muted-foreground tabular-nums" title={new Date(at).toLocaleString()}>
          {time}
          {mine ? checkSent ? <SentCheck m={m} /> : <DeliveryMark m={m} /> : null}
        </span>
      </div>
    </li>
  );
}

/** Stars a conversation (pinned at the top of the list), with the list updated at once. */
function useStar(after: () => Promise<void>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ row, on }: { row: Conversation; on: boolean }) => api(`/inbox/${row.id}/star`, { method: "POST", body: { starred: on } }),
    onMutate: ({ row, on }) => {
      queryClient.setQueriesData<{ conversations: Conversation[]; total: number }>({ queryKey: ["inbox", "conversations"] }, (old) =>
        old ? { ...old, conversations: old.conversations.map((c) => (c.fromAddress === row.fromAddress ? { ...c, starred: on } : c)) } : old,
      );
    },
    onSuccess: async (_r, { on }) => {
      toast.success(on ? "Starred. Pinned to the top of your replies." : "Unstarred");
      await after();
    },
    onError: async (err) => {
      toast.error(err instanceof Error ? err.message : "Could not save the star.");
      await after();
    },
  });
}

function StarButton({ starred, onToggle, className }: { starred: boolean; onToggle: (on: boolean) => void; className?: string }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onToggle(!starred);
      }}
      aria-pressed={starred}
      aria-label={starred ? "Unstar" : "Star and pin to the top"}
      title={starred ? "Unstar" : "Star and pin to the top"}
      className={cn("grid size-7 place-items-center rounded-full transition-[opacity,background-color,transform] duration-150 hover:bg-amber-100 active:scale-90", className)}
    >
      <Star className={cn("size-4", starred ? "fill-amber-400 text-amber-500" : "text-muted-foreground")} aria-hidden />
    </button>
  );
}

/** The owner's reply, looked up in the sending inbox's Sent folder: proof on the mail provider's side that it went out. */
function SentCheck({ m }: { m: ThreadMessage }) {
  const check = useQuery({
    queryKey: ["sent-check", m.id],
    queryFn: () => api<{ found: boolean | null; inbox: string | null }>(`/inbox/sent-check/${m.id}`),
    // Found stays found. A miss is asked again each minute: the provider can take a moment to file a fresh reply.
    staleTime: (q) => (q.state.data?.found === true ? Infinity : 60_000),
    refetchInterval: (q) => (q.state.data?.found === false ? 60_000 : false),
    retry: false,
  });
  const fresh = Date.now() - toMs(m.at) < 3 * 60_000;
  if (check.data?.found === true)
    return (
      <span className="flex items-center gap-0.5 font-semibold text-success" title={`Found in the Sent folder of ${check.data.inbox}. It went out.`}>
        <CheckCheck className="size-3.5" aria-hidden />
        In Sent
      </span>
    );
  if (check.data?.found === false && !fresh)
    return (
      <span className="flex items-center gap-0.5 font-semibold text-warning" title={`Not in the Sent folder of ${check.data.inbox}. Check that inbox before assuming it arrived.`}>
        <TriangleAlert className="size-3" aria-hidden />
        Not in Sent
      </span>
    );
  return <DeliveryMark m={m} />;
}

function DeliveryMark({ m }: { m: ThreadMessage }) {
  if (m.status === "failed") return <span className="flex items-center gap-0.5 font-semibold text-destructive"><TriangleAlert className="size-3" aria-hidden />Not sent</span>;
  if (m.status === "unknown") return <span className="flex items-center gap-0.5 text-warning" title="The mail provider gave no clear answer"><Clock className="size-3" aria-hidden />Unconfirmed</span>;
  const s = m.deliveryStatus;
  if (s === "bounced_hard" || s === "bounced_soft" || s === "rejected" || s === "complained")
    return (
      <span className="flex items-center gap-0.5 font-semibold text-destructive" title={m.deliveryDetail ?? undefined}>
        <TriangleAlert className="size-3" aria-hidden />
        {s === "complained" ? "Marked as spam" : s === "bounced_soft" ? "Soft bounce" : "Bounced"}
      </span>
    );
  if (s === "delivered") return <CheckCheck className="size-3.5 text-brand" aria-label="Delivered" />;
  return <Check className="size-3.5" aria-label="Sent" />;
}

function Composer({ row, detail, name, onSent }: { row: Conversation; detail: Detail; name: string; onSent: () => Promise<void> }) {
  const queryClient = useQueryClient();
  const storeKey = `reply-draft:${row.fromAddress}`;
  const [text, setText] = useState(() => localStorage.getItem(storeKey) ?? "");
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (text.trim()) localStorage.setItem(storeKey, text);
    else localStorage.removeItem(storeKey);
  }, [text, storeKey]);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
  }, [text]);

  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api<{ replyTemplates: Template[] }>("/settings") });
  const templates = settings.data?.replyTemplates ?? [];
  const saveTemplates = useMutation({
    mutationFn: (next: Template[]) => api<Template[]>("/settings/reply-templates", { method: "PUT", body: { templates: next } }),
    onSuccess: async () => {
      toast.success("Saved reply added");
      await queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not save it."),
  });
  const [sending, setSending] = useState<string | null>(null);
  const reply = useMutation({
    mutationFn: (body: string) => api<{ dryRun: boolean }>(`/inbox/${row.id}/reply`, { method: "POST", body: { text: body } }),
    onMutate: (body) => {
      setSending(body);
      setText("");
    },
    onSuccess: async (r) => {
      toast.success(r.dryRun ? "Dry run: recorded, nothing was sent." : "Reply sent");
      await onSent();
      setSending(null);
    },
    onError: (err, body) => {
      setSending(null);
      setText((t) => (t.trim() ? t : body));
      toast.error(err instanceof Error ? err.message : "Could not send.");
    },
  });
  const draft = useMutation({
    mutationFn: () => api<{ text: string }>(`/ai/draft-reply`, { method: "POST", body: { messageId: row.id } }),
    onSuccess: (r) => {
      setText(r.text);
      area.current?.focus();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not draft a reply."),
  });
  const lead = detail.lead;
  const fill = (body: string) =>
    renderTemplate(body, {
      email: row.fromAddress,
      first_name: lead?.firstName ?? "",
      last_name: lead?.lastName ?? "",
      company: lead?.company ?? "",
      website: lead?.website ?? "",
      phone: lead?.phone ?? "",
    }).text;
  const send = () => {
    const body = text.trim();
    if (body && !reply.isPending) reply.mutate(body);
  };

  if (detail.message.kind === "bounce") {
    return <p className="border-t bg-muted/40 px-5 py-3 text-[13px] text-muted-foreground">This is a bounce report from a mail server. The address was handled for you; there is no one to answer.</p>;
  }
  if (!detail.canReply) {
    return (
      <p className="flex items-center gap-2 border-t bg-destructive/5 px-5 py-3 text-[13px] text-destructive">
        <Ban className="size-4" aria-hidden />
        On the do-not-contact list ({detail.suppression?.reason.replace("_", " ")}). The app will not write to this address.
      </p>
    );
  }
  const from = detail.inbox ? (detail.inbox.fromName ? `${detail.inbox.fromName} <${detail.inbox.address}>` : detail.inbox.address) : detail.message.toAddress;
  const templateItems: MenuItem[] = [
    ...(templates.length ? [{ heading: "Insert" } as MenuItem] : []),
    ...templates.map((t) => ({ label: t.name, onSelect: () => setText((cur) => (cur.trim() ? `${cur.trimEnd()}\n\n${fill(t.body)}` : fill(t.body))) })),
    ...(templates.length ? ["separator" as const] : []),
    {
      label: "Save this text as a saved reply",
      disabled: !text.trim() || templates.length >= 30 || saveTemplates.isPending,
      onSelect: () => {
        const n = window.prompt("Name this saved reply", text.trim().split("\n")[0]!.slice(0, 60));
        if (n?.trim()) saveTemplates.mutate([...templates, { name: n.trim().slice(0, 60), body: text.trim() }]);
      },
    },
  ];

  return (
    <div className="border-t bg-card px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-5 md:pb-3">
      {sending ? (
        <div className="mx-auto mb-2 flex max-w-3xl justify-end">
          <p className="max-w-[80%] animate-fade-up rounded-[1.15rem] rounded-br-md bg-brand/60 px-4 py-2.5 text-[14px] whitespace-pre-wrap text-white">{sending}</p>
        </div>
      ) : null}
      {detail.suppression ? <p className="mx-auto mb-2 max-w-3xl text-xs text-muted-foreground">Their campaigns are stopped ({detail.suppression.reason.replace("_", " ")}); writing back by hand is still fine.</p> : null}
      <div className="mx-auto max-w-3xl rounded-2xl border border-input bg-background/60 transition-[border-color,box-shadow] focus-within:border-brand focus-within:shadow-[0_0_0_4px_color-mix(in_srgb,var(--brand)_14%,transparent)]">
        <label htmlFor="composer" className="sr-only">
          Reply to {name || row.fromAddress}
        </label>
        <textarea
          id="composer"
          ref={area}
          rows={2}
          className="block max-h-[260px] min-h-[3.25rem] w-full resize-none !border-0 !bg-transparent px-4 pt-3 pb-1 text-[14px] !shadow-none !outline-none"
          placeholder={`Reply to ${name.split(" ")[0] || row.fromAddress}…`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              send();
            }
            if (e.key === "Escape") area.current?.blur();
          }}
        />
        <div className="flex flex-wrap items-center gap-1 px-2 pb-2">
          <Menu label="Saved replies" align="start" items={templateItems} trigger={<><Zap aria-hidden /> <span className="hidden sm:inline">Saved replies</span></>} />
          <Button variant="ghost" size="sm" onClick={() => draft.mutate()} disabled={draft.isPending}>
            <Sparkles aria-hidden />
            <span className="hidden sm:inline">{draft.isPending ? "Drafting…" : "Draft with AI"}</span>
          </Button>
          <span className="ml-auto hidden truncate pr-2 text-[11px] text-muted-foreground md:block" title={from}>
            From {detail.inbox?.address ?? detail.message.toAddress} · {navigator.platform.includes("Mac") ? "⌘" : "Ctrl"}+Enter
          </span>
          <Button size="sm" onClick={send} disabled={reply.isPending || !text.trim()} className="ml-auto md:ml-0">
            <SendHorizontal aria-hidden />
            {reply.isPending ? "Sending…" : "Send"}
          </Button>
        </div>
      </div>
    </div>
  );
}

const STATE_LABEL: Record<string, string> = { active: "In sequence", replied: "Replied", stopped: "Stopped", finished: "Finished", bounced: "Bounced", unsubscribed: "Opted out", paused: "On hold" };
const STATE_TONE: Record<string, "good" | "warn" | "bad" | "neutral" | "brand"> = { active: "brand", replied: "good", stopped: "neutral", finished: "neutral", bounced: "bad", unsubscribed: "bad" };
const VERIFY_TONE: Record<string, "good" | "warn" | "bad" | "neutral"> = { valid: "good", risky: "warn", invalid: "bad" };

function ContactPanel({ detail, row, onChanged, bare }: { detail: Detail; row: Conversation; onChanged: () => Promise<void>; bare?: boolean }) {
  const lead = detail.lead;
  const name = lead ? [lead.firstName, lead.lastName].filter(Boolean).join(" ") : "";
  const [notes, setNotes] = useState(lead?.notes ?? "");
  useEffect(() => setNotes(lead?.notes ?? ""), [lead?.notes]);
  const saveNotes = useMutation({
    mutationFn: () => api(`/leads/${lead!.id}`, { method: "PATCH", body: { notes } }),
    onSuccess: async () => {
      toast.success("Notes saved");
      await onChanged();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not save the notes."),
  });
  const stop = useMutation({
    mutationFn: (campaignId: string) => api(`/campaigns/${campaignId}/leads/${lead!.id}/stop`, { method: "POST" }),
    onSuccess: async () => {
      toast.success("Stopped in that campaign");
      await onChanged();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not stop it."),
  });
  const localTime = useMemo(() => {
    if (!lead?.timezone) return null;
    try {
      return new Date().toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", timeZone: lead.timezone });
    } catch {
      return null;
    }
  }, [lead?.timezone]);
  const place = lead ? [lead.city, lead.state, lead.country].filter(Boolean).join(", ") : "";
  const website = lead?.website ? (/^https?:\/\//i.test(lead.website) ? lead.website : `https://${lead.website}`) : "";

  return (
    <div className={cn("grid gap-5 text-[13px]", !bare && "p-5")}>
      {bare ? (
        <div className="flex items-center gap-3">
          <Avatar name={name} email={row.fromAddress} website={detail.lead?.website ?? row.website} size="lg" />
          <div className="min-w-0">
            {lead?.company ? <p className="truncate text-[15px] font-semibold">{lead.company}</p> : null}
            {place ? <p className="truncate text-muted-foreground">{place}</p> : null}
          </div>
        </div>
      ) : null}
      {!bare ? (
        <div className="grid justify-items-center gap-2 text-center">
          <Avatar name={name} email={row.fromAddress} website={detail.lead?.website ?? row.website} size="lg" />
          <div className="min-w-0">
            <p className="text-[15px] font-bold">{name || row.fromAddress}</p>
            {name ? <p className="truncate text-xs text-muted-foreground">{row.fromAddress}</p> : null}
            {lead?.company ? <p className="mt-0.5 font-medium">{lead.company}</p> : null}
          </div>
        </div>
      ) : null}
      {lead ? (
        <dl className="grid gap-2.5 rounded-xl bg-background/70 p-3.5">
          {website ? (
            <Detail icon={Globe} label="Website">
              <a href={website} target="_blank" rel="noopener noreferrer" className="truncate text-brand hover:underline">
                {lead.website.replace(/^https?:\/\//i, "").replace(/\/$/, "")}
              </a>
            </Detail>
          ) : null}
          {lead.phone ? (
            <Detail icon={Phone} label="Phone">
              <a href={`tel:${lead.phone}`} className="hover:underline">
                {lead.phone}
              </a>
            </Detail>
          ) : null}
          {place ? <Detail icon={MapPin} label="Place">{place}</Detail> : null}
          {localTime ? <Detail icon={Clock} label="Their time">{localTime}</Detail> : null}
          <Detail icon={MailOpen} label="Address">
            <Badge tone={VERIFY_TONE[lead.verification] ?? "neutral"}>{lead.verification === "unchecked" ? "Not checked" : lead.verification}</Badge>
          </Detail>
        </dl>
      ) : (
        <p className="rounded-xl bg-background/70 p-3.5 text-muted-foreground">Not a lead in this app: they wrote to one of your inboxes on their own.</p>
      )}

      {detail.campaigns.length > 0 ? (
        <section className="grid gap-2">
          <h3 className="text-[11px] font-bold tracking-wider text-muted-foreground uppercase">Campaigns</h3>
          <ul className="grid gap-2">
            {detail.campaigns.map((c) => (
              <li key={c.campaignId} className="grid gap-1.5 rounded-xl border p-3">
                <div className="flex items-start justify-between gap-2">
                  <Link to="/campaigns/$id" params={{ id: c.campaignId }} className="min-w-0 font-semibold hover:text-brand">
                    <span className="line-clamp-2">{c.name}</span>
                  </Link>
                  <Badge tone={STATE_TONE[c.state] ?? "neutral"}>{STATE_LABEL[c.state] ?? c.state}</Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  {c.stepsSent} of {c.steps} emails sent
                  {c.state === "active" && c.stepsSent < c.steps ? ` · next ${shortTime(c.nextDueAt) === "now" ? "soon" : new Date(c.nextDueAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}
                  {c.stopReason ? ` · ${c.stopReason}` : ""}
                </p>
                {c.state === "active" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="justify-self-start"
                    disabled={stop.isPending}
                    onClick={() => {
                      if (window.confirm(`Stop ${name || row.fromAddress} in "${c.name}"? No more emails from that campaign go to them.`)) stop.mutate(c.campaignId);
                    }}
                  >
                    <X aria-hidden />
                    Stop their emails
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {lead ? (
        <section className="grid gap-2">
          <label htmlFor={`notes-${lead.id}`} className="text-[11px] font-bold tracking-wider text-muted-foreground uppercase">
            Notes
          </label>
          <textarea
            id={`notes-${lead.id}`}
            className="min-h-24 w-full border px-3 py-2 text-[13px]"
            placeholder="Anything to remember about them"
            value={notes}
            maxLength={5000}
            onChange={(e) => setNotes(e.target.value)}
            onBlur={() => {
              if (notes !== (lead.notes ?? "")) saveNotes.mutate();
            }}
          />
          <p className="text-xs md:text-[11px] text-muted-foreground">{saveNotes.isPending ? "Saving…" : "Saves automatically."}</p>
        </section>
      ) : null}
      {detail.suppression ? <Notice tone={detail.canReply ? "info" : "error"}>On the do-not-contact list ({detail.suppression.reason.replace("_", " ")}).</Notice> : null}
    </div>
  );
}

function Detail({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2.5">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <dt className="w-20 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1 truncate">{children}</dd>
    </div>
  );
}
