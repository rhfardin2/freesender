import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { ChartColumn, ChevronRight, Ellipsis, Inbox, LayoutDashboard, LogOut, MessagesSquare, Search, Send, Settings, ShieldCheck, Users, X, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { CommandMenu, type CommandPage } from "@/components/command";
import { Logo } from "@/components/logo";
import { Button } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { resetSession, useMe } from "@/lib/session";
import { cn } from "@/lib/utils";
import { useSetupStatus } from "./auth-pages";

type NavItem = { to: string; label: string; icon: LucideIcon; count?: "waiting" | "unread" };

const NAV: { heading?: string; items: NavItem[] }[] = [
  {
    items: [
      { to: "/", label: "Overview", icon: LayoutDashboard, count: "waiting" },
      { to: "/replies", label: "Replies", icon: MessagesSquare, count: "unread" },
    ],
  },
  {
    heading: "Outreach",
    items: [
      { to: "/campaigns", label: "Campaigns", icon: Send },
      { to: "/leads", label: "Leads", icon: Users },
      { to: "/reports", label: "Reports", icon: ChartColumn },
    ],
  },
  {
    heading: "Sending",
    items: [
      { to: "/inboxes", label: "Inboxes", icon: Inbox },
      { to: "/deliverability", label: "Deliverability", icon: ShieldCheck },
    ],
  },
];

const COMMAND_PAGES: CommandPage[] = [...NAV.flatMap((g) => g.items), { to: "/settings", label: "Settings", icon: Settings }].map((item) => {
  const Icon = item.icon;
  return { to: item.to, label: item.label, icon: <Icon aria-hidden /> };
});
// On a phone: four tabs at the bottom and a "More" sheet for the rest, as in a phone app.
const TABS: NavItem[] = [NAV[0]!.items[0]!, NAV[0]!.items[1]!, NAV[1]!.items[0]!, NAV[1]!.items[1]!];
const MORE: NavItem[] = [NAV[1]!.items[2]!, ...NAV[2]!.items, { to: "/settings", label: "Settings", icon: Settings }];
const ALL_PAGES: NavItem[] = [...TABS, ...MORE];
function pageTitle(pathname: string) {
  if (pathname === "/") return "Overview";
  return ALL_PAGES.find((p) => p.to !== "/" && pathname.startsWith(p.to))?.label ?? "FreeSender";
}
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

function useNavCounts() {
  const waiting = useQuery({
    queryKey: ["waiting"],
    queryFn: () => api<{ n: number }[]>("/campaigns/waiting"),
    refetchInterval: 60_000,
  });
  const inbox = useQuery({
    queryKey: ["inbox-counts"],
    queryFn: () => api<Record<string, { unread: number; all?: number }>>("/inbox/counts"),
    refetchInterval: 60_000,
  });
  const unread = inbox.data?.reply?.unread ?? 0;
  const navigate = useNavigate();
  // The tab shows how many replies are waiting, and a new one pops up wherever you are.
  // New mail is told apart by the count of all replies, snoozed ones included: a mark-unread or a snooze running out leaves it alone.
  const arrived = inbox.data?.reply?.all ?? 0;
  const seen = useRef<number | null>(null);
  useEffect(() => {
    document.title = unread > 0 ? `(${unread}) FreeSender` : "FreeSender";
    if (!inbox.data) return;
    if (seen.current !== null && arrived > seen.current) {
      const n = arrived - seen.current;
      toast(n === 1 ? "New reply" : `${n} new replies`, {
        description: "Open Replies to read it.",
        action: { label: "Open", onClick: () => void navigate({ to: "/replies" }) },
      });
    }
    seen.current = arrived;
  }, [unread, arrived, inbox.data, navigate]);
  return {
    waiting: (waiting.data ?? []).reduce((a, r) => a + r.n, 0),
    unread,
  };
}

function NavLink({ item, count }: { item: NavItem; count: number }) {
  const Icon = item.icon;
  return (
    <Link
      to={item.to}
      activeOptions={{ exact: item.to === "/" }}
      className="group relative flex shrink-0 items-center gap-3 rounded-xl px-3 py-2 text-sm font-medium text-muted-foreground transition-[background-color,color] duration-200 hover:bg-accent hover:text-foreground"
      activeProps={{ className: "bg-brand-soft !text-brand font-semibold", "aria-current": "page" }}
    >
      <span
        aria-hidden
        className="absolute top-1/2 -left-3 hidden h-5 w-1 -translate-y-1/2 scale-y-0 rounded-r-full bg-brand transition-transform duration-300 group-aria-[current=page]:scale-y-100 md:block"
      />
      <Icon className="size-[18px] shrink-0 transition-transform duration-200 group-hover:scale-110" aria-hidden />
      <span className="flex-1">{item.label}</span>
      {count > 0 ? (
        <span key={count} className="min-w-5 animate-pop rounded-full bg-brand px-1.5 text-center text-[11px] leading-5 font-bold text-brand-foreground tabular-nums shadow-brand">
          {count > 99 ? "99+" : count}
        </span>
      ) : null}
    </Link>
  );
}

function isActive(pathname: string, to: string) {
  return to === "/" ? pathname === "/" : pathname.startsWith(to);
}

function Badge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span key={count} className="min-w-5 animate-pop rounded-full bg-brand px-1.5 text-center text-[11px] leading-5 font-bold text-brand-foreground tabular-nums shadow-brand">
      {count > 99 ? "99+" : count}
    </span>
  );
}

function MobileTabBar({ pathname, counts, onMore, moreOpen }: { pathname: string; counts: Record<"waiting" | "unread", number>; onMore: () => void; moreOpen: boolean }) {
  const moreActive = moreOpen || MORE.some((p) => isActive(pathname, p.to));
  return (
    <nav aria-label="Main" className="mobile-tabbar fixed inset-x-0 bottom-0 z-30 border-t bg-sidebar/95 pb-[env(safe-area-inset-bottom)] shadow-[0_-4px_20px_-12px_rgb(22_26_51/0.15)] backdrop-blur md:hidden">
      <div className="mx-auto grid max-w-lg grid-cols-5">
        {TABS.map((item) => {
          const Icon = item.icon;
          const active = isActive(pathname, item.to);
          const count = item.count ? counts[item.count] : 0;
          return (
            <Link
              key={item.to}
              to={item.to}
              aria-current={active ? "page" : undefined}
              className={cn("relative flex h-[3.75rem] flex-col items-center justify-center gap-1 text-[11px] font-semibold transition-colors", active ? "text-brand" : "text-muted-foreground active:text-foreground")}
            >
              <span className={cn("grid h-7 w-12 place-items-center rounded-full transition-colors", active && "bg-brand-soft")}>
                <Icon className="size-[21px]" aria-hidden />
              </span>
              {item.label}
              {count > 0 ? (
                <span className="absolute top-1.5 left-1/2 ml-2.5">
                  <Badge count={count} />
                </span>
              ) : null}
            </Link>
          );
        })}
        <button
          type="button"
          onClick={onMore}
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
          className={cn("flex h-[3.75rem] flex-col items-center justify-center gap-1 text-[11px] font-semibold transition-colors", moreActive ? "text-brand" : "text-muted-foreground active:text-foreground")}
        >
          <span className={cn("grid h-7 w-12 place-items-center rounded-full transition-colors", moreActive && "bg-brand-soft")}>
            <Ellipsis className="size-[21px]" aria-hidden />
          </span>
          More
        </button>
      </div>
    </nav>
  );
}

function MoreSheet({ open, onClose, pathname, email, onSearch, onSignOut }: { open: boolean; onClose: () => void; pathname: string; email: string; onSearch: () => void; onSignOut: () => void }) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close.current();
    };
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [open]);
  // A new page closes the sheet.
  useEffect(() => {
    close.current();
  }, [pathname]);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-40 md:hidden">
      <div className="absolute inset-0 animate-fade-in bg-[#161a33]/30" onClick={onClose} aria-hidden />
      <div role="dialog" aria-modal="true" aria-label="More" className="absolute inset-x-0 bottom-0 animate-fade-up rounded-t-3xl border-t bg-card px-3 pt-2 pb-[calc(0.75rem+env(safe-area-inset-bottom))] shadow-lg">
        <div className="mx-auto mb-2 h-1.5 w-10 rounded-full bg-border" aria-hidden />
        <div className="flex items-center justify-between px-2 pb-2">
          <p className="text-base font-bold">More</p>
          <button type="button" onClick={onClose} aria-label="Close" className="grid size-11 place-items-center rounded-full text-muted-foreground active:bg-accent">
            <X className="size-5" aria-hidden />
          </button>
        </div>
        <button type="button" onClick={onSearch} className="mb-2 flex h-12 w-full items-center gap-3 rounded-2xl border border-input bg-background px-4 text-[15px] text-muted-foreground">
          <Search className="size-[18px]" aria-hidden />
          Find a lead, reply or page…
        </button>
        <ul className="grid gap-1">
          {MORE.map((item) => {
            const Icon = item.icon;
            const active = isActive(pathname, item.to);
            return (
              <li key={item.to}>
                <Link to={item.to} onClick={onClose} className={cn("flex h-13 items-center gap-3 rounded-2xl px-4 text-[15px] font-semibold", active ? "bg-brand-soft text-brand" : "active:bg-accent")}>
                  <Icon className="size-5 shrink-0" aria-hidden />
                  <span className="flex-1">{item.label}</span>
                  <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
                </Link>
              </li>
            );
          })}
        </ul>
        <div className="mt-2 flex items-center gap-3 border-t px-4 pt-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-gradient-to-br from-brand to-violet text-sm font-bold text-white uppercase" aria-hidden>
            {email.slice(0, 1)}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{email}</span>
          <button type="button" onClick={onSignOut} className="flex h-11 items-center gap-2 rounded-xl px-3 text-sm font-semibold text-destructive active:bg-accent">
            <LogOut className="size-4" aria-hidden />
            Sign out
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function AppLayout() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const me = useMe();
  const setup = useSetupStatus();
  // Only a 401 means signed out. A server error or no answer is shown with a Retry, not an endless logo.
  const signedOut = me.isError && me.error instanceof ApiError && me.error.status === 401;
  const counts = useNavCounts();
  const [commandOpen, setCommandOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  useEffect(() => {
    if (!signedOut || setup.isPending) return;
    void navigate({ to: setup.data?.needsSetup ? "/setup" : "/login" });
  }, [signedOut, setup.isPending, setup.data, navigate]);

  if (!me.data && me.isError && !signedOut) {
    return (
      <div className="grid min-h-dvh place-items-center bg-background px-4">
        <div className="w-full max-w-sm animate-fade-up rounded-2xl border bg-card p-7 text-center shadow-sm">
          <Logo className="mx-auto size-11 rounded-2xl" />
          <h1 className="mt-4 text-base font-semibold">The app could not load</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">{me.error.message}</p>
          <Button className="mt-5 w-full" onClick={() => void me.refetch()} disabled={me.isFetching}>
            {me.isFetching ? "Trying again…" : "Try again"}
          </Button>
        </div>
      </div>
    );
  }

  if (!me.data) {
    return (
      <div className="grid min-h-dvh place-items-center bg-card">
        <Logo className="size-11 animate-pulse rounded-2xl" />
      </div>
    );
  }

  async function signOut() {
    await authClient.signOut();
    resetSession(queryClient);
    void navigate({ to: "/login" });
  }

  const email = me.data.email;
  return (
    <div className="min-h-dvh md:grid md:grid-cols-[16rem_1fr]">
      <header className="mobile-topbar sticky top-0 z-30 border-b bg-sidebar/95 pt-[env(safe-area-inset-top)] backdrop-blur md:hidden">
        <div className="flex h-14 items-center gap-2.5 pr-1.5 pl-4">
          <Logo className="size-8 rounded-xl" />
          <span className="min-w-0 flex-1 truncate text-[17px] font-extrabold tracking-tight">{pageTitle(pathname)}</span>
          <button type="button" onClick={() => setCommandOpen(true)} aria-label="Search" className="grid size-11 place-items-center rounded-full text-muted-foreground active:bg-accent">
            <Search className="size-5" aria-hidden />
          </button>
        </div>
      </header>
      <aside className="sticky top-0 z-10 hidden h-dvh border-r bg-sidebar/95 shadow-[1px_0_0_0_var(--border),4px_0_24px_-12px_rgb(22_26_51/0.08)] backdrop-blur md:block">
        <div className="flex h-full flex-col">
          <div className="flex items-center gap-2.5 px-4 pt-4 pb-3 md:px-5 md:pt-5 md:pb-5">
            <Logo />
            <span className="text-base font-extrabold tracking-tight">FreeSender</span>
          </div>
          <div className="hidden px-3 pb-4 md:block">
            <button
              type="button"
              onClick={() => setCommandOpen(true)}
              className="flex h-9 w-full items-center gap-2 rounded-xl border border-input bg-background px-3 text-[13px] text-muted-foreground transition-[border-color,color,box-shadow] duration-200 hover:border-brand/40 hover:text-foreground hover:shadow-sm"
            >
              <Search className="size-3.5" aria-hidden />
              <span className="flex-1 text-left">Go to…</span>
              <kbd className="rounded-md border bg-card px-1.5 font-sans text-[11px] font-semibold">{IS_MAC ? "⌘K" : "Ctrl K"}</kbd>
            </button>
          </div>
          <nav aria-label="Main" className="flex gap-1 overflow-x-auto px-3 pb-3 md:grid md:gap-5 md:overflow-visible md:pb-0">
            {NAV.map((group, i) => (
              <div key={group.heading ?? i} className="flex gap-1 md:grid md:gap-0.5">
                {group.heading ? <p className="hidden px-3 pb-1.5 text-[11px] font-bold tracking-wider text-muted-foreground/70 uppercase md:block">{group.heading}</p> : null}
                {group.items.map((item) => (
                  <NavLink key={item.to} item={item} count={item.count ? counts[item.count] : 0} />
                ))}
              </div>
            ))}
          </nav>
          <div className="mt-auto hidden gap-0.5 border-t px-3 py-3 md:grid">
            <NavLink item={{ to: "/settings", label: "Settings", icon: Settings }} count={0} />
            <div className="mt-1 flex items-center gap-2.5 rounded-xl bg-background px-2.5 py-2">
              <span className="grid size-7 shrink-0 place-items-center rounded-full bg-gradient-to-br from-brand to-violet text-[12px] font-bold text-white uppercase" aria-hidden>
                {email.slice(0, 1)}
              </span>
              <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground" title={email}>
                {email}
              </span>
              <button
                type="button"
                onClick={signOut}
                className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="Sign out"
                title="Sign out"
              >
                <LogOut className="size-4" aria-hidden />
              </button>
            </div>
          </div>
        </div>
      </aside>
      <CommandMenu pages={COMMAND_PAGES} open={commandOpen} onOpenChange={setCommandOpen} />
      <main
        key={pathname.split("/")[1] ?? ""}
        className={cn(
          "mx-auto w-full max-w-[100rem] min-w-0 animate-fade-up px-4 pt-5 pb-[calc(5.5rem+env(safe-area-inset-bottom))] md:px-10 md:py-10",
          // Replies fills the screen exactly: on a phone the only room left at the bottom is the tab bar.
          pathname.startsWith("/replies") && "pb-[calc(3.75rem+env(safe-area-inset-bottom))] md:pt-7 md:pb-4",
        )}
      >
        <Outlet />
      </main>
      <MobileTabBar pathname={pathname} counts={counts} onMore={() => setMoreOpen((v) => !v)} moreOpen={moreOpen} />
      <MoreSheet
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        pathname={pathname}
        email={email}
        onSearch={() => {
          setMoreOpen(false);
          setCommandOpen(true);
        }}
        onSignOut={() => void signOut()}
      />
    </div>
  );
}
