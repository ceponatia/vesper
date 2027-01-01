import type { ReactNode } from "react";

/** Presentation primitives for the inspector panels; no fetching or state. */
export function TallyList({
  title,
  rows,
  label,
}: {
  title: string;
  rows: { key: string; count: number }[];
  label: (key: string) => string;
}) {
  if (rows.length === 0) return null;
  const max = Math.max(...rows.map((r) => r.count), 1);
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="text-xs font-medium tracking-wide text-paper-500 uppercase">{title}</h3>
      <ul className="flex flex-col gap-1">
        {rows.map((row) => (
          <li key={row.key} className="flex items-center gap-2 text-xs">
            <span className="min-w-0 flex-1 truncate text-paper-300">{label(row.key)}</span>
            <span
              aria-hidden="true"
              className="h-1.5 rounded-full bg-danger-400/50"
              style={{ width: `${Math.round((row.count / max) * 64)}px` }}
            />
            <span className="w-8 text-right tabular-nums text-paper-400">{row.count}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Row({ term, value, muted }: { term: string; value: string; muted?: boolean }) {
  return (
    <>
      <dt className="text-paper-500">{term}</dt>
      <dd className={muted ? "break-words text-danger-300" : "break-words text-paper-300"}>{value}</dd>
    </>
  );
}

export function Stage({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="mt-3 first:mt-0">
      <p className="mb-1 text-[11px] tracking-wide text-paper-500 uppercase">{label}</p>
      {children}
    </div>
  );
}

export function Panel({
  label,
  children,
  defaultOpen,
}: {
  label: string;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  return (
    <details className="rounded-card border border-ink-600 bg-ink-950/40" open={defaultOpen}>
      <summary className="cursor-pointer px-3 py-2 text-xs text-paper-300 select-none">{label}</summary>
      <div className="border-t border-ink-600 p-3">{children}</div>
    </details>
  );
}
