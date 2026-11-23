"use client";

import { attributeRegistry } from "@/contracts";
import { Button } from "@/components/ui/button";
import { EntityImage } from "@/components/ui/entity-image";
import { sectionOwnsAttribute } from "@/lib/character-scopes";
import type { CharacterGeneration } from "./character-generation-record";

const forgeLegFailure = /^forge\.character\.(profile|attributes|outfit)\.(api_error|parse_failed|timeout)$/;
const forgeLegFallback = /^forge\.character\.(profile|attributes|outfit)\.degraded$/;

/** A job can settle with suggestions even though part of its generation did not finish. */
export function characterGenerationIssue(record: CharacterGeneration) {
  if (record.status === "failed") {
    return {
      title: record.persisted ? `Could not generate ${record.label}` : "Generation did not start",
      detail: record.error ?? "The generation attempt failed.",
    };
  }

  if (record.status !== "completed" || !record.result) return null;
  const { diagnostics, proposed } = record.result;
  const incomplete = (detail: string) => ({
    title: `Generation incomplete for ${record.label}`,
    detail: record.error ?? detail,
  });
  if (diagnostics.some(({ severity, code }) => severity === "error" || forgeLegFailure.test(code))) {
    return incomplete("Some details could not be generated. Review any suggestions, retry generation, or fill in the missing details manually.");
  }
  // Scoped Forge discards degraded leg output. Full Forge can deliver its
  // intended demo draft with only the fallback info diagnostic.
  if (record.scope && diagnostics.some(({ code }) => forgeLegFallback.test(code))) {
    return incomplete("A generation step returned no usable suggestions. Retry generation or fill in the details manually.");
  }
  if (diagnostics.some(({ code, context, path }) => {
    if (code === "parse.boundary_failed" &&
      (path === "forge.character.profile.scoped_schedule" || path === "forge.character.profile.scoped_relationship")) return true;
    if (code === "forge.character.outfit.invalid_item") return true;
    if (code !== "forge.character.attributes.invalid_value" && code !== "forge.character.attributes.invalid_range_member") return false;
    const id = context?.id;
    return typeof id === "string" && Boolean(attributeRegistry.byId(id))
      && (!record.scope || sectionOwnsAttribute(record.scope, id))
      && !proposed.profile.attributes.some((attribute) => attribute.id === id);
  })) {
    return incomplete("Some generated details could not be used. Review any suggestions and fill in the missing details, or retry generation.");
  }
  return null;
}

export function CharacterGenerationStatus({ active }: { active: CharacterGeneration | null }) {
  if (!active) return null;
  return (
    <p role="status" className="mb-4 rounded-card border border-ink-600 bg-ink-850 p-3 text-sm">
      {active.status === "completed"
        ? `Generated ${active.label}. Preparing the result for this editor.`
        : `Generating ${active.label}. You can leave this page and return for the result.`}
    </p>
  );
}

export function CharacterGenerationFailure({ record, issue, unread, blocked, onRetry, onDismiss }: {
  record: CharacterGeneration;
  issue: NonNullable<ReturnType<typeof characterGenerationIssue>>;
  unread: boolean;
  blocked: boolean;
  onRetry: (record: CharacterGeneration) => Promise<boolean>;
  onDismiss: (record: CharacterGeneration) => Promise<boolean>;
}) {
  const sourceChanged = record.errorCode === "authoring_revision_changed" || record.errorCode === "portrait_changed"
    || record.errorCode === "portrait_source_changed";
  const portrait = record.status === "failed" ? record.result?.portrait : undefined;
  return (
    <article className="border-t border-ink-700 pt-3">
      <div className="flex items-start justify-between gap-2">
        <p className="text-sm text-danger-300">{issue.title}</p>
        {unread ? <span className="text-xs text-accent-300">Unread</span> : null}
      </div>
      <p className="mt-1 text-xs text-paper-500">{issue.detail}</p>
      {portrait ? (
        <div className="mt-2 flex items-start gap-3 text-xs text-paper-400">
          <EntityImage imageId={portrait.source.imageId} name={record.label} alt="Portrait inspected by the failed run" className="h-20 w-16 shrink-0 rounded-md object-cover" />
          <div>
            <p>{portrait.fields.length
              ? portrait.fields.map((field) => `${field.id}: ${field.visibility}, ${Math.round(field.confidence / 100)}%`).join(" · ")
              : "No reliable field evidence was returned."}</p>
            {record.retryOf ? <p className="mt-1">Retry of {record.retryOf.slice(0, 8)}</p> : null}
          </div>
        </div>
      ) : null}
      {sourceChanged ? <p className="mt-2 text-xs text-paper-400">Review the current saved details or portrait, then start the action again.</p> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        {sourceChanged ? null : <Button size="sm" disabled={blocked} onClick={() => { void onRetry(record); }}>{record.persisted ? "Retry generation" : "Try again"}</Button>}
        {record.status === "failed" ? <Button size="sm" variant="quiet" disabled={blocked} onClick={() => { void onDismiss(record); }}>Dismiss</Button> : null}
      </div>
    </article>
  );
}
