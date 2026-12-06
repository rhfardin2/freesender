import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { CornerDownLeft, MessagesSquare, Search, Send, User } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

export type CommandPage = { to: string; label: string; icon: ReactNode };
type Item = { key: string; label: string; hint: string; icon: ReactNode; go: () => void };

/** ⌘K / Ctrl+K: jump to any page, campaign, lead or conversation by typing a few letters. */
export function CommandMenu({ pages, open, onOpenChange }: { pages: CommandPage[]; open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate();
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const campaigns = useQuery({
    queryKey: ["campaigns"],
    queryFn: () => api<{ id: string; name: string; status: string }[]>("/campaigns"),
    enabled: open,
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open && !el.open) {
      setQuery("");
      setActive(0);
      el.showModal();
    } else if (!open && el.open) el.close();
  }, [open]);

  // Two letters or more also search people: leads, and anyone who wrote in.
  const [term, setTerm] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setTerm(query.trim()), 200);
    return () => clearTimeout(t);
  }, [query]);
  const people = term.length >= 2 && open;
  const leads = useQuery({
    queryKey: ["command-leads", term],
    queryFn: () => api<{ leads: { id: string; email: string; firstName: string; lastName: string; company: string }[] }>(`/leads?limit=5&search=${encodeURIComponent(term)}`),
    enabled: people,
  });
  const talks = useQuery({
    queryKey: ["command-conversations", term],
    queryFn: () => api<{ conversations: { id: string; fromAddress: string; name: string; company: string }[] }>(`/inbox/conversations?view=all&limit=5&search=${encodeURIComponent(term)}`),
    enabled: people,
  });

  const items = useMemo<Item[]>(() => {
    const close = () => onOpenChange(false);
    const all: Item[] = [
      ...pages.map((p) => ({ key: p.to, label: p.label, hint: "Page", icon: p.icon, go: () => (close(), void navigate({ to: p.to })) })),
      ...(campaigns.data ?? [])
        .filter((c) => c.status !== "archived")
        .map((c) => ({
          key: c.id,
          label: c.name,
          hint: "Campaign",
          icon: <Send aria-hidden />,
          go: () => (close(), void navigate({ to: "/campaigns/$id", params: { id: c.id } })),
        })),
    ];
    const q = query.trim().toLowerCase();
    const matched = q ? all.filter((i) => i.label.toLowerCase().includes(q)) : all;
    if (!people) return matched;
    const name = (p: { firstName?: string; lastName?: string; name?: string; company: string }, email: string) =>
      [p.name ?? [p.firstName, p.lastName].filter(Boolean).join(" "), p.company].filter(Boolean).join(" · ") || email;
    return [
      ...matched,
      ...(talks.data?.conversations ?? []).map((t) => ({
        key: `c-${t.id}`,
        label: name(t, t.fromAddress),
        hint: "Conversation",
        icon: <MessagesSquare aria-hidden />,
        go: () => (close(), void navigate({ to: "/replies", search: { open: t.id } })),
      })),
      ...(leads.data?.leads ?? []).map((l) => ({
        key: `l-${l.id}`,
        label: `${name(l, l.email)}${l.firstName || l.company ? ` <${l.email}>` : ""}`,
        hint: "Lead",
        icon: <User aria-hidden />,
        go: () => (close(), void navigate({ to: "/leads", search: { q: l.email, lead: l.id } })),
      })),
    ];
  }, [pages, campaigns.data, query, navigate, onOpenChange, people, leads.data, talks.data]);

  const pick = Math.min(active, Math.max(items.length - 1, 0));

  return (
    <dialog
      ref={dialog}
      onClose={() => onOpenChange(false)}
      onClick={(e) => {
        if (e.target === dialog.current) onOpenChange(false);
      }}
      aria-label="Go to"
      className="m-auto mt-[12vh] w-[min(36rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border bg-card p-0 text-foreground shadow-lg open:animate-scale-in backdrop:bg-[#161a33]/25 backdrop:backdrop-blur-[2px]"
    >
      <div className="flex items-center gap-2.5 border-b px-4">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <input
          autoFocus
          aria-label="Search pages, campaigns and people"
          placeholder="Go to a page, campaign, lead or conversation…"
          className="h-12 w-full !border-0 !bg-transparent text-[15px] !shadow-none outline-none placeholder:text-muted-foreground/70"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, items.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              items[pick]?.go();
            }
          }}
        />
        <kbd className="rounded border bg-muted px-1.5 text-[11px] text-muted-foreground">esc</kbd>
      </div>
      <ul className="max-h-80 overflow-y-auto p-1.5" role="listbox" aria-label="Results">
        {items.length === 0 ? <li className="px-3 py-6 text-center text-sm text-muted-foreground">Nothing matches.</li> : null}
        {items.map((item, i) => (
          <li key={item.key} role="option" aria-selected={i === pick}>
            <button
              type="button"
              onMouseMove={() => setActive(i)}
              onClick={item.go}
              className={cn(
                "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-medium transition-colors duration-150 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
                i === pick && "bg-brand-soft text-brand [&_svg]:!text-brand",
              )}
            >
              {item.icon}
              <span className="flex-1 truncate">{item.label}</span>
              <span className="text-xs text-muted-foreground">{item.hint}</span>
              {i === pick ? <CornerDownLeft className="!size-3.5" aria-hidden /> : null}
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  );
}
