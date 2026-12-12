"use client";

import { useId, type ReactNode } from "react";
import { cx } from "./cx";

/** Align neighboring controls, not the heights of their complete form fields. */
export function ControlRow({ children, className, layout = "start", roomy = false }: {
  children: ReactNode;
  className?: string;
  layout?: "start" | "end" | "fill";
  roomy?: boolean;
}) {
  return (
    <div className={cx("control-row-size min-w-0", className)} data-roomy={roomy || undefined}>
      <div className="control-row" data-layout={layout}>{children}</div>
    </div>
  );
}

export function ControlCell({ label, note, children, className }: {
  label?: ReactNode;
  note?: ReactNode;
  children: ReactNode | ((descriptionId: string | undefined) => ReactNode);
  className?: string;
}) {
  const id = useId();
  const hasNote = note !== undefined && note !== null && note !== false && note !== "";
  const descriptionId = hasNote ? id : undefined;
  return (
    <div className={cx("control-cell min-w-0", className)}>
      {label ? <div data-control-label>{label}</div> : null}
      <div data-control-face>
        {typeof children === "function" ? children(descriptionId) : children}
      </div>
      {hasNote ? <div data-control-note id={id}>{note}</div> : null}
    </div>
  );
}
