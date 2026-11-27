import type { ImageModel } from "../core/models";
import type { ImagePromptPreparer } from "../core/render-kernel";
import type { ImageModelRequestFacts } from "./features";
import { adapterForImageModel } from "./registry";

/**
 * The model-boundary prompt step for this model's family, or nothing.
 *
 * Spread rather than returned bare (`{ ...preparePromptFor(model) }`) so an
 * unmigrated model contributes no key at all, and the kernel's own default —
 * the identity preparer — applies without a caller having to name it.
 */
export function preparePromptFor(model: ImageModel): { preparePrompt?: ImagePromptPreparer } {
  const preparePrompt = adapterForImageModel(model.slug)?.preparePrompt;
  return preparePrompt ? { preparePrompt } : {};
}

/**
 * Apply this model's dialect to a prompt directly, for the one caller that has
 * a finished prompt rather than a plan to compile (`renderWithModel`).
 *
 * Safe on an already-prepared prompt because {@link ImagePromptPreparer} makes
 * idempotence a contract: a prompt the compile step already rewrote passes
 * through untouched here, which is what lets the transport wrapper prepare
 * unconditionally without ever contradicting a compiled fingerprint.
 */
export function prepareModelPrompt(model: ImageModel, prompt: string, referenceCount: number): string {
  const { preparePrompt } = preparePromptFor(model);
  return preparePrompt ? preparePrompt(model, prompt, referenceCount) : prompt;
}

/**
 * The family adapter's own objections to a request, or none.
 *
 * The one seam where an adapter's composed `validateRequest` actually runs
 * (owner ruling 2026-08-24: wired, not descriptive scaffolding — a feature
 * author who writes a validator must be writing an enforcement). Consumed by
 * the Generator runner pre-spend, where the facts are FINAL before planning:
 * the bench refuses rather than trims, so its reference count and LoRA choice
 * are exactly what will be sent. Production lanes are deliberately not wired
 * yet — their `allow_trim` policy means the pre-plan count is not the sent
 * count, and a validator judging the un-trimmed number would refuse renders
 * the planner would have legally trimmed (a deferred follow-up).
 *
 * An unmigrated family answers nothing, exactly like every other hook here.
 */
export function adapterRequestRefusals(model: ImageModel, facts: ImageModelRequestFacts): readonly string[] {
  const validate = adapterForImageModel(model.slug)?.validateRequest;
  return validate ? validate(model, facts) : [];
}

/** Family constraints that must be checked against the assembled provider payload. */
export function imageModelProviderInputProblem(model: ImageModel, input: Readonly<Record<string, unknown>>): string | null {
  return adapterForImageModel(model.slug)?.validateProviderInput?.(model, input) ?? null;
}

/** Observed model timing for a host that sets its own execution budget. */
export function imageModelExecutionHints(model: ImageModel) {
  return adapterForImageModel(model.slug)?.executionHints;
}
