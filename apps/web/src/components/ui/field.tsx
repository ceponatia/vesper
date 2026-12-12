"use client";

import { useId, type ReactNode } from "react";
import { ControlCell } from "./control-row";

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  /** Extra detail (such as a character counter), kept even while an error is shown. */
  detail?: ReactNode;
  /** Render-prop so the control can pick up the generated id for the label. */
  children: ReactNode | ((controlId: string, help: { "aria-describedby"?: string; "aria-invalid"?: true }) => ReactNode);
  className?: string;
}

/** Label + control + hint/error wrapper used by every form (docs/ui/conventions.md §Forms and drafts). */
export function Field({ label, hint, error, detail, children, className }: FieldProps) {
  const controlId = useId();
  const feedback = error ? <p className="text-xs text-danger-300" role="alert">{error}</p>
    : hint ? <p className="text-xs text-paper-500">{hint}</p> : null;
  return (
    <ControlCell
      className={className}
      label={<label htmlFor={controlId} className="block text-sm font-medium text-paper-300">{label}</label>}
      note={feedback || detail ? <>{detail}{feedback}</> : null}
    >
      {(descriptionId) => typeof children === "function" ? children(controlId, {
        ...(descriptionId ? { "aria-describedby": descriptionId } : {}),
        ...(error ? { "aria-invalid": true } : {}),
      }) : children}
    </ControlCell>
  );
}
