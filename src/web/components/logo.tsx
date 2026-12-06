export function Logo({ className = "" }: { className?: string }) {
  return (
    <span className={`grid size-8 place-items-center rounded-[0.7rem] bg-gradient-to-br from-brand to-violet text-white shadow-brand ${className}`} aria-hidden>
      <svg viewBox="0 0 24 24" className="size-[18px]" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 7.5 12 13l8-5.5" />
        <path d="M4 7.5v9h11" />
        <path d="m17 14 3 2.5-3 2.5" />
      </svg>
    </span>
  );
}
