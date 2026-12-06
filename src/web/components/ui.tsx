import type { AnchorHTMLAttributes, ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { findPhoto, knownPhoto, type Photo } from "@/lib/photo";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "outline" | "ghost" | "danger" | "soft";
  size?: "md" | "sm";
};

export function buttonClass(variant: ButtonProps["variant"] = "primary", size: ButtonProps["size"] = "md", className?: string) {
  return cn(
    "inline-flex shrink-0 items-center justify-center gap-2 rounded-[0.625rem] font-semibold whitespace-nowrap select-none",
    "transition-[background-color,box-shadow,transform,color,border-color] duration-200 active:scale-[0.97]",
    "disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
    size === "md" && "h-11 px-4 text-[15px] md:h-9 md:text-sm",
    size === "sm" && "h-11 px-3.5 text-sm md:h-8 md:px-3 md:text-[13px]",
    variant === "primary" && "bg-primary text-primary-foreground shadow-brand hover:-translate-y-px hover:bg-brand-strong hover:shadow-[0_10px_20px_-8px_rgb(59_99_246/0.6)]",
    variant === "soft" && "bg-brand-soft text-brand hover:bg-brand/15",
    variant === "outline" && "border border-input bg-card text-foreground shadow-xs hover:border-brand/40 hover:bg-brand-soft/60 hover:text-brand",
    variant === "ghost" && "text-muted-foreground hover:bg-accent hover:text-foreground",
    variant === "danger" && "border border-destructive/30 bg-card text-destructive shadow-xs hover:bg-destructive/8",
    className,
  );
}

export function Button({ variant = "primary", size = "md", className, type = "button", ...props }: ButtonProps) {
  return <button type={type} className={buttonClass(variant, size, className)} {...props} />;
}

/** A link that looks like a button, e.g. a CSV download. */
export function LinkButton({ variant = "outline", size = "md", className, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & Pick<ButtonProps, "variant" | "size">) {
  return <a className={buttonClass(variant, size, className)} {...props} />;
}

type FieldProps = InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  hint?: string;
  error?: string;
};

export function Field({ label, hint, error, className, id, ...props }: FieldProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const describedBy = error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined;
  return (
    <div className="grid content-start gap-1.5">
      <label htmlFor={inputId} className="text-[13px] font-semibold">
        {label}
      </label>
      <input
        id={inputId}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={cn("h-11 w-full border px-3 text-sm placeholder:text-muted-foreground/70 md:h-10", className)}
        {...props}
      />
      <FieldNote id={inputId} hint={hint} error={error} />
    </div>
  );
}

function FieldNote({ id, hint, error }: { id: string; hint?: string; error?: string }) {
  if (error)
    return (
      <p id={`${id}-error`} className="animate-fade-in text-[13px] text-destructive">
        {error}
      </p>
    );
  if (hint)
    return (
      <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
        {hint}
      </p>
    );
  return null;
}

type SelectProps = SelectHTMLAttributes<HTMLSelectElement> & { label: string; hint?: string };

export function Select({ label, hint, className, id, children, ...props }: SelectProps) {
  const autoId = useId();
  const selectId = id ?? autoId;
  return (
    <div className="grid content-start gap-1.5">
      <label htmlFor={selectId} className="text-[13px] font-semibold">
        {label}
      </label>
      <select id={selectId} aria-describedby={hint ? `${selectId}-hint` : undefined} className={cn("h-10 w-full border px-3 text-sm", className)} {...props}>
        {children}
      </select>
      <FieldNote id={selectId} hint={hint} />
    </div>
  );
}

type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string; hint?: string };

export function Textarea({ label, hint, className, id, ...props }: TextareaProps) {
  const autoId = useId();
  const areaId = id ?? autoId;
  return (
    <div className="grid content-start gap-1.5">
      <label htmlFor={areaId} className="text-[13px] font-semibold">
        {label}
      </label>
      <textarea id={areaId} aria-describedby={hint ? `${areaId}-hint` : undefined} className={cn("min-h-24 w-full border px-3 py-2 text-sm", className)} {...props} />
      <FieldNote id={areaId} hint={hint} />
    </div>
  );
}

export function Card({
  title,
  description,
  actions,
  icon,
  className,
  children,
}: {
  title?: string;
  description?: ReactNode;
  actions?: ReactNode;
  icon?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cn("min-w-0 animate-fade-up rounded-2xl border bg-card p-4 shadow-sm sm:p-6", className)}>
      {title || actions ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            {icon ? <IconTile>{icon}</IconTile> : null}
            <div className="min-w-0">
              {title ? <h2 className="text-[15px] font-bold">{title}</h2> : null}
              {description ? <div className="mt-1 text-sm text-muted-foreground">{description}</div> : null}
            </div>
          </div>
          {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      <div className={cn("grid min-w-0 grid-cols-1 gap-4", (title || actions) && "mt-4 sm:mt-5")}>{children}</div>
    </section>
  );
}

const TILE_TONES = {
  brand: "bg-brand-soft text-brand",
  good: "bg-success/12 text-success",
  warn: "bg-warning/14 text-warning",
  bad: "bg-destructive/10 text-destructive",
  violet: "bg-violet/12 text-violet",
  pink: "bg-pink/12 text-pink",
  teal: "bg-teal/12 text-teal",
} as const;

/** A small rounded square holding an icon, in one of the accent colours. */
export function IconTile({ tone = "brand", className, children }: { tone?: keyof typeof TILE_TONES; className?: string; children: ReactNode }) {
  return <span className={cn("grid size-9 shrink-0 place-items-center rounded-xl [&_svg]:size-[18px]", TILE_TONES[tone], className)}>{children}</span>;
}

export function PageHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    // On a phone the top bar already names the page, so only the actions show here.
    <header className={cn("flex animate-fade-up flex-wrap items-end justify-between gap-3 md:mb-8 md:gap-4", actions ? "mb-4" : "mb-0")}>
      <div className="min-w-0 max-w-2xl max-md:sr-only">
        <h1 className="text-[26px] leading-tight font-extrabold tracking-tight">{title}</h1>
        {description ? <p className="mt-1.5 text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex w-full flex-wrap items-center gap-2 md:w-auto">{actions}</div> : null}
    </header>
  );
}

export function Notice({ tone = "error", children }: { tone?: "error" | "info" | "warn"; children: ReactNode }) {
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "animate-fade-in rounded-xl border px-4 py-3 text-sm",
        tone === "error" && "border-destructive/25 bg-destructive/6 text-destructive",
        tone === "warn" && "border-warning/30 bg-warning/8",
        tone === "info" && "border-brand/15 bg-brand-soft/70",
      )}
    >
      {children}
    </p>
  );
}

export function Badge({ tone = "neutral", live, children }: { tone?: "good" | "warn" | "bad" | "neutral" | "brand"; live?: boolean; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap",
        "before:size-1.5 before:rounded-full before:bg-current",
        live && "before:animate-pulse-dot",
        tone === "good" && "bg-success/12 text-success",
        tone === "warn" && "bg-warning/14 text-warning",
        tone === "bad" && "bg-destructive/10 text-destructive",
        tone === "brand" && "bg-brand-soft text-brand",
        tone === "neutral" && "bg-muted text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** Counts up to a number when it first appears or changes. Text that is not a plain number is shown as it is. */
export function CountUp({ value }: { value: ReactNode }) {
  const text = typeof value === "number" ? value.toLocaleString() : typeof value === "string" ? value : null;
  const match = text?.match(/^([^\d-]*)(-?[\d,]+(?:\.\d+)?)(.*)$/);
  const target = match ? Number(match[2]!.replace(/,/g, "")) : NaN;
  const decimals = match?.[2]!.includes(".") ? match[2]!.split(".")[1]!.length : 0;
  const [shown, setShown] = useState(Number.isFinite(target) ? 0 : target);
  const from = useRef(0);
  useEffect(() => {
    if (!Number.isFinite(target)) return;
    const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const start = from.current;
    if (reduce || start === target) {
      setShown(target);
      from.current = target;
      return;
    }
    const began = performance.now();
    const duration = 700;
    let frame = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - began) / duration);
      const eased = 1 - (1 - t) ** 3;
      setShown(start + (target - start) * eased);
      if (t < 1) frame = requestAnimationFrame(tick);
      else from.current = target;
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target]);
  if (!match || !Number.isFinite(target)) return <>{value}</>;
  const number = shown.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return (
    <>
      {match[1]}
      {number}
      {match[3]}
    </>
  );
}

/** A phone's version of a row of Stat tiles: one card, numbers side by side (four to a row). */
export function StatStrip({ items, label, className }: { items: { label: string; value: ReactNode; note?: ReactNode; tone?: "good" | "warn" | "bad" }[]; label: string; className?: string }) {
  return (
    <section aria-label={label} className={cn("grid gap-y-3 rounded-2xl border bg-card py-3 shadow-sm md:hidden", items.length === 5 ? "grid-cols-5" : "grid-cols-4", className)}>
      {items.map((it) => (
        <div key={it.label} className={cn("min-w-0 border-l px-1 text-center first:border-l-0", items.length !== 5 && "[&:nth-child(4n+1)]:border-l-0")}>
          <p
            className={cn(
              "text-[17px] leading-tight font-extrabold tabular-nums",
              it.tone === "good" && "text-success",
              it.tone === "warn" && "text-warning",
              it.tone === "bad" && "text-destructive",
            )}
          >
            {it.value}
          </p>
          <p className="mt-0.5 truncate text-[12px] text-muted-foreground">{it.label}</p>
          {it.note ? <p className="truncate text-[11px] text-muted-foreground">{it.note}</p> : null}
        </div>
      ))}
    </section>
  );
}

export function Stat({
  label,
  value,
  note,
  tone,
  icon,
  iconTone,
  trend,
}: {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  tone?: "good" | "warn" | "bad";
  icon?: ReactNode;
  iconTone?: keyof typeof TILE_TONES;
  /** Change against the period before: `up` says whether a rise is good news. */
  trend?: { now: number; before: number; upIsGood: boolean; label: string };
}) {
  return (
    <div className="lift rounded-2xl border bg-card p-4 shadow-sm">
      <div className="flex items-start justify-between gap-2">
        <p className="text-[13px] font-medium text-muted-foreground">{label}</p>
        {icon ? (
          <IconTile tone={iconTone ?? tone ?? "brand"} className="size-8 rounded-lg [&_svg]:size-4">
            {icon}
          </IconTile>
        ) : null}
      </div>
      <p
        className={cn(
          "mt-1 text-[26px] leading-tight font-extrabold tracking-tight tabular-nums",
          tone === "good" && "text-success",
          tone === "warn" && "text-warning",
          tone === "bad" && "text-destructive",
        )}
      >
        <CountUp value={value} />
        {trend ? <Trend {...trend} /> : null}
      </p>
      {note ? <p className="mt-0.5 text-xs text-muted-foreground">{note}</p> : null}
    </div>
  );
}

/** "▲ 12%" in green or red next to a number; nothing when there is no earlier figure to compare. */
function Trend({ now, before, upIsGood, label }: { now: number; before: number; upIsGood: boolean; label: string }) {
  if (before === 0 && now === 0) return null;
  const change = before === 0 ? null : Math.round(((now - before) / before) * 100);
  if (change === 0) return <span className="ml-2 align-middle text-xs font-semibold text-muted-foreground" title={`Same as ${label}`}>= 0%</span>;
  const up = change === null ? now > 0 : change > 0;
  const good = up === upIsGood;
  return (
    <span
      className={cn("ml-2 inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 align-middle text-[11px] font-bold", good ? "bg-success/12 text-success" : "bg-destructive/10 text-destructive")}
      title={`${before.toLocaleString()} ${label}`}
    >
      {up ? "▲" : "▼"} {change === null ? "new" : `${Math.abs(change)}%`}
      <span className="sr-only"> against {label}</span>
    </span>
  );
}

export function EmptyState({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="grid animate-fade-up place-items-center rounded-2xl border border-dashed border-input bg-card/70 px-6 py-12 text-center">
      {icon ? <div className="mb-3 grid size-12 animate-pop place-items-center rounded-2xl bg-brand-soft text-brand [&_svg]:size-6">{icon}</div> : null}
      <p className="font-bold">{title}</p>
      {children ? <div className="mt-1 max-w-sm text-sm text-muted-foreground">{children}</div> : null}
    </div>
  );
}

export function Progress({ value, max, className }: { value: number; max: number; className?: string }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  // Grows from empty on first paint, so the bar visibly fills.
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setWidth(pct));
    return () => cancelAnimationFrame(frame);
  }, [pct]);
  return (
    <div className={cn("h-2 w-full overflow-hidden rounded-full bg-muted", className)} role="progressbar" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
      <div
        className="h-full rounded-full bg-gradient-to-r from-brand to-violet transition-[width] duration-700 ease-out"
        style={{ width: `${Math.max(width, value > 0 ? 2 : 0)}%` }}
      />
    </div>
  );
}

/** Shimmering grey blocks shown while a page loads. */
export function Loading({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn("grid animate-fade-in gap-3", className)} aria-busy="true" aria-label="Loading">
      <div className="skeleton h-6 w-48" />
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton h-16 w-full rounded-xl" style={{ opacity: 1 - i * 0.18 }} />
      ))}
    </div>
  );
}

/**
 * Tabs with a highlight that slides to the chosen one. `items` are the tab
 * names; `extra` adds a count or badge after a name.
 */
export function Tabs<T extends string>({
  items,
  value,
  onChange,
  extra,
  labelOf,
  label,
  className,
}: {
  items: readonly T[];
  value: T;
  onChange: (value: T) => void;
  extra?: (item: T) => ReactNode;
  labelOf?: (item: T) => ReactNode;
  label: string;
  className?: string;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [bar, setBar] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const measure = () => {
      const el = wrap.current?.querySelector<HTMLElement>('[aria-selected="true"]');
      if (el) {
        setBar({ left: el.offsetLeft, width: el.offsetWidth });
        // On a phone the row scrolls sideways: keep the chosen tab on screen.
        const box = wrap.current;
        if (box && box.scrollWidth > box.clientWidth) box.scrollTo({ left: Math.max(0, el.offsetLeft - (box.clientWidth - el.offsetWidth) / 2), behavior: "smooth" });
      }
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [value, items]);
  return (
    <div ref={wrap} role="tablist" aria-label={label} className={cn("no-scrollbar relative mb-5 flex gap-1 overflow-x-auto overscroll-x-contain rounded-xl border bg-card p-1 shadow-xs md:mb-6", className)}>
      {bar ? (
        <span
          aria-hidden
          className="absolute top-1 bottom-1 rounded-[0.55rem] bg-brand-soft transition-[left,width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
          style={{ left: bar.left, width: bar.width }}
        />
      ) : null}
      {items.map((t) => (
        <button
          key={t}
          role="tab"
          type="button"
          aria-selected={value === t}
          onClick={() => onChange(t)}
          className={cn(
            "relative z-10 flex min-h-11 shrink-0 items-center gap-1.5 rounded-[0.55rem] px-3.5 py-1.5 text-sm font-semibold transition-colors duration-200 md:min-h-0",
            value === t ? "text-brand" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {labelOf ? labelOf(t) : t}
          {extra?.(t)}
        </button>
      ))}
    </div>
  );
}

/** A panel that slides in from the right, over the page. Escape or a click outside closes it. */
export function Drawer({ open, onClose, title, subtitle, footer, children }: { open: boolean; onClose: () => void; title: ReactNode; subtitle?: ReactNode; footer?: ReactNode; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  // Kept in a ref: a parent passing a new function each render must not re-run the effect, which moves focus.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close.current();
    };
    window.addEventListener("keydown", onKey);
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      previous?.focus?.();
    };
  }, [open]);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50">
      <div className="absolute inset-0 animate-fade-in bg-[#161a33]/25 backdrop-blur-[2px]" onClick={onClose} aria-hidden />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        className="absolute inset-y-0 right-0 flex w-full max-w-xl animate-slide-in-right flex-col border-l bg-card shadow-lg outline-none"
      >
        <div className="flex items-start justify-between gap-3 border-b px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-3 md:px-6 md:py-4">
          <div className="min-w-0">
            <h2 className="truncate text-base font-bold">{title}</h2>
            {subtitle ? <p className="mt-0.5 text-[13px] text-muted-foreground">{subtitle}</p> : null}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="-mt-1 -mr-2 grid size-11 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground md:mt-0 md:mr-0 md:size-8">
            <X className="size-5 md:size-4" aria-hidden />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-4 md:px-6 md:py-5">{children}</div>
        {footer ? <div className="flex flex-wrap gap-2 border-t bg-background/60 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6 md:py-4">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

/** Email text with every http(s) address as a link that opens in a new tab, as the email itself has it. */
export function LinkedText({ text, linkClassName }: { text: string; linkClassName?: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"')]+)/g);
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 0) return part;
        const url = part.replace(/[.,;:!?]+$/, "");
        const tail = part.slice(url.length);
        return (
          <span key={i}>
            <a href={url} target="_blank" rel="noopener noreferrer" className={cn("underline underline-offset-2 hover:opacity-80", linkClassName ?? "text-brand")}>
              {url}
            </a>
            {tail}
          </span>
        );
      })}
    </>
  );
}

export type MenuItem = { label: ReactNode; onSelect: () => void; icon?: ReactNode; active?: boolean; tone?: "danger"; hint?: ReactNode; disabled?: boolean } | "separator" | { heading: string };

/**
 * A small dropdown: a trigger button and a list that opens under it. Escape, a click
 * outside or picking an item closes it; arrow keys move between items.
 */
export function Menu({ label, trigger, items, align = "end", className, triggerClassName }: { label: string; trigger: ReactNode; items: MenuItem[]; align?: "start" | "end"; className?: string; triggerClassName?: string }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    list.current?.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)")?.focus();
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  const move = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = [...(list.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not(:disabled)") ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    all[(at + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
  };
  return (
    <div ref={wrap} className={cn("relative", className)}>
      <button type="button" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} className={triggerClassName ?? buttonClass("ghost", "sm")}>
        {trigger}
      </button>
      {open ? (
        <div
          ref={list}
          role="menu"
          aria-label={label}
          onKeyDown={move}
          className={cn("absolute z-40 mt-1.5 grid max-h-[min(20rem,70dvh)] max-w-[calc(100vw-2rem)] min-w-52 animate-scale-in overflow-y-auto rounded-xl border bg-card p-1 shadow-lg", align === "end" ? "right-0" : "left-0")}
        >
          {items.map((item, i) =>
            item === "separator" ? (
              <div key={i} className="my-1 h-px bg-border" />
            ) : "heading" in item ? (
              <p key={i} className="px-2.5 pt-1.5 pb-1 text-[11px] font-bold tracking-wider text-muted-foreground/80 uppercase">
                {item.heading}
              </p>
            ) : (
              <button
                key={i}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false);
                  item.onSelect();
                }}
                className={cn(
                  "flex min-h-11 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[15px] font-medium outline-none md:min-h-0 md:text-[13px] hover:bg-accent focus-visible:bg-accent disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
                  item.active && "bg-brand-soft text-brand [&_svg]:text-brand",
                  item.tone === "danger" && "text-destructive [&_svg]:text-destructive",
                )}
              >
                {item.icon}
                <span className="flex-1">{item.label}</span>
                {item.hint ? <span className="text-xs text-muted-foreground">{item.hint}</span> : null}
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

const AVATAR_TONES = ["from-brand to-violet", "from-violet to-pink", "from-teal to-brand", "from-pink to-warning", "from-success to-teal", "from-warning to-pink"];

/** Initials on a colour picked from the address, so a person keeps their colour everywhere. */
export function Avatar({ name, email, website, size = "md", className }: { name?: string; email: string; website?: string | null; size?: "sm" | "md" | "lg"; className?: string }) {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  const initials = (words.length >= 2 ? words[0]![0]! + words[words.length - 1]![0]! : (words[0] ?? email).slice(0, 1)).toUpperCase();
  let hash = 0;
  for (const ch of email) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  // Their own picture (Gravatar) or their business's logo, when one exists; initials until then.
  const [photo, setPhoto] = useState<Photo | undefined>(() => knownPhoto(email, website));
  useEffect(() => {
    let live = true;
    setPhoto(knownPhoto(email, website));
    void findPhoto(email, website).then((p) => {
      if (live) setPhoto(p);
    });
    return () => {
      live = false;
    };
  }, [email, website]);
  const sizing = cn(size === "sm" && "size-8 text-[11px]", size === "md" && "size-10 text-[13px]", size === "lg" && "size-14 text-lg");
  if (photo)
    return (
      <span aria-hidden className={cn("grid shrink-0 place-items-center overflow-hidden rounded-full bg-white ring-1 ring-border", sizing, className)}>
        <img
          src={photo.src}
          alt=""
          referrerPolicy="no-referrer"
          className={cn(photo.kind === "photo" ? "size-full object-cover" : "size-[62%] object-contain")}
          onError={() => setPhoto(null)}
        />
      </span>
    );
  return (
    <span aria-hidden className={cn("grid shrink-0 place-items-center rounded-full bg-gradient-to-br font-bold text-white", AVATAR_TONES[hash % AVATAR_TONES.length], sizing, className)}>
      {initials}
    </span>
  );
}

export type BarDatum = { key: string; label: string; value: number; detail?: ReactNode };

/**
 * One series of bars over time: thin bars with rounded tops on a shared baseline,
 * a faint grid, sparse labels, and a tooltip per bar. A hidden table carries the
 * same numbers for screen readers.
 */
export function BarChart({ data, height = 180, valueLabel, className }: { data: BarDatum[]; height?: number; valueLabel: string; className?: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...data.map((d) => d.value));
  const nice = (() => {
    const step = 10 ** Math.floor(Math.log10(max));
    return Math.ceil(max / step) * step;
  })();
  const every = Math.max(1, Math.ceil(data.length / 7));
  const shown = hover !== null ? data[hover] : null;
  return (
    <div className={cn("relative", className)}>
      <div className="relative flex gap-2" style={{ height }}>
        <div className="flex w-8 shrink-0 flex-col justify-between text-right text-[11px] text-muted-foreground tabular-nums" aria-hidden>
          <span>{nice.toLocaleString()}</span>
          <span>{Math.round(nice / 2).toLocaleString()}</span>
          <span>0</span>
        </div>
        <div className="relative flex-1">
          <div className="pointer-events-none absolute inset-0 flex flex-col justify-between" aria-hidden>
            <span className="border-t border-dashed border-border" />
            <span className="border-t border-dashed border-border" />
            <span className="border-t border-border" />
          </div>
          <div className="absolute inset-0 flex touch-pan-y items-end gap-[2px]" onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)}>
            {data.map((d, i) => (
              <div
                key={d.key}
                className="group relative flex h-full flex-1 items-end justify-center"
                onPointerEnter={(e) => e.pointerType === "mouse" && setHover(i)}
                onPointerDown={(e) => e.pointerType !== "mouse" && setHover((h) => (h === i ? null : i))}
                aria-hidden
              >
                <div
                  className={cn("w-full max-w-7 origin-bottom animate-[grow-up_600ms_cubic-bezier(0.22,1,0.36,1)_backwards] rounded-t-[4px] transition-colors", hover === i ? "bg-brand-strong" : "bg-brand/85")}
                  style={{ height: `${(d.value / nice) * 100}%`, minHeight: d.value > 0 ? 2 : 0, animationDelay: `${i * 18}ms` }}
                />
              </div>
            ))}
          </div>
          {shown ? (
            <div
              className="pointer-events-none absolute -top-2 z-10 min-w-36 -translate-x-1/2 -translate-y-full rounded-xl border bg-card px-3 py-2 text-xs shadow-lg"
              style={{ left: `clamp(4.5rem, ${((hover! + 0.5) / data.length) * 100}%, calc(100% - 4.5rem))` }}
              role="status"
            >
              <p className="font-semibold">{shown.label}</p>
              <p className="mt-0.5 tabular-nums">
                <span className="font-bold">{shown.value.toLocaleString()}</span> {valueLabel}
              </p>
              {shown.detail ? <div className="mt-0.5 text-muted-foreground">{shown.detail}</div> : null}
            </div>
          ) : null}
        </div>
      </div>
      <div className="mt-1.5 ml-10 flex h-4 gap-[2px] text-[11px] text-muted-foreground" aria-hidden>
        {data.map((d, i) => (
          <span key={d.key} className="relative flex-1">
            {i % every === 0 ? <span className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap">{d.label}</span> : null}
          </span>
        ))}
      </div>
      <table className="sr-only">
        <caption>{valueLabel}</caption>
        <tbody>
          {data.map((d) => (
            <tr key={d.key}>
              <th scope="row">{d.label}</th>
              <td>{d.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A thin horizontal meter, e.g. an inbox's sends against its daily cap. */
export function Meter({ value, max, tone = "brand", className }: { value: number; max: number; tone?: "brand" | "good" | "warn" | "bad"; className?: string }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div className={cn("h-1.5 w-full overflow-hidden rounded-full bg-muted", className)} role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
      <div
        className={cn("h-full rounded-full transition-[width] duration-700", tone === "brand" && "bg-brand", tone === "good" && "bg-success", tone === "warn" && "bg-warning", tone === "bad" && "bg-destructive")}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/** An on/off switch. Use it for a setting that takes effect as a yes or no. */
export function Switch({ checked, onChange, label, id, disabled }: { checked: boolean; onChange: (next: boolean) => void; label: string; id?: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200 disabled:opacity-50",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
        checked ? "bg-brand" : "bg-muted-foreground/25",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "inline-block size-5 rounded-full bg-white shadow-sm transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
          checked ? "translate-x-[1.375rem]" : "translate-x-0.5",
        )}
      />
    </button>
  );
}
