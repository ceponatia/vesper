import {
  effectiveImageLoraSelection,
  type ImageRenderIntent,
  createImageSystem,
  type ImageProviderBinding,
  type ImageProviderRequest,
  type ImageProviderResult,
  type PreparedImageRender,
  type RunImageRequest,
} from "@vesper/image-system/server";
import type { ImageLoraRefusalCode } from "@vesper/image-system/catalog";
import type { ImageRunDiagnosticCode } from "@vesper/image-system";
import { providerInputViolations } from "@vesper/image-system/server/replicate";
import type { DiagnosticSink } from "@/contracts/diagnostics";
import {
  describeProviderError,
  disableSafetyChecker,
  hasImageProviderForModel,
  previewImageModelRequest,
  providerInputRequest,
  wiroInputProblem,
} from "../ai";
import { resolveImageLoraForRender } from "./image-loras";
import { withLoraDownloadCredential } from "./lora-credentials";
import { executeImageRenderPlan, type RenderImageIntentResult } from "./render-intent";

interface GeneratorExecutionContext {
  sink?: DiagnosticSink;
  /** The owning output's durable task checkpoint. The Wiro token stays here on the server. */
  recordWiroTask?: (token: string) => Promise<boolean>;
}

type GeneratorExecutionDetails = RenderImageIntentResult & {
  loraRefusal?: ImageLoraRefusalCode;
  threw?: true;
};

export interface GeneratorRenderRequest {
  mode: "intent";
  intent: ImageRenderIntent;
}

export type GeneratorRenderer = (
  request: GeneratorRenderRequest,
  sink?: DiagnosticSink,
  recordWiroTask?: (token: string) => Promise<boolean>,
) => Promise<RenderImageIntentResult>;

let injectedRenderer: GeneratorRenderer | null = null;

/** Replace the transport in tests while keeping shared preparation and dispatch in the call path. */
export function setImageGeneratorRendererForTesting(renderer: GeneratorRenderer | null): void {
  injectedRenderer = renderer;
}

async function executeGeneratorPlan(
  { endpoint, intent, plan, seed }: ImageProviderRequest,
  { sink, recordWiroTask }: GeneratorExecutionContext = {},
): Promise<ImageProviderResult<GeneratorExecutionDetails>> {
  const wiro = endpoint.provider === "wiro";
  if (wiro && (!recordWiroTask || !hasImageProviderForModel(plan.model))) {
    return {
      details: { ok: false, error: recordWiroTask ? "Wiro is not configured" : "Wiro task tracking is unavailable" },
      artifacts: [],
      submission: "not_sent",
      failureCode: recordWiroTask ? "image.endpoint_unconfigured" : "image.receipt_required",
    };
  }

  let result: RenderImageIntentResult;
  let receiptUnacknowledged = false;
  const recordTask = wiro && recordWiroTask ? async (token: string) => {
    const acknowledged = await recordWiroTask(token);
    receiptUnacknowledged ||= !acknowledged;
    return acknowledged;
  } : undefined;
  try {
    result = injectedRenderer
      ? await injectedRenderer({ mode: "intent", intent }, sink, recordTask)
      : await executeImageRenderPlan(intent, plan, seed, sink, {
          observeAttempts: true,
          recordWiroTask: recordTask,
        });
  } catch (error) {
    return {
      details: { ok: false, error: describeProviderError(error), threw: true },
      artifacts: [],
      submission: "unknown",
      failureCode: "image.submit_unconfirmed",
    };
  }

  const image = result.ok ? result.image : undefined;
  const confirmed = Boolean(result.predictionId || image || result.attempts?.length);
  const rejected = Boolean(result.unsentReferences?.length || result.providerInputViolations?.length);
  const unconfigured = result.error?.endsWith(" not configured") ?? false;
  const submission = result.submission ?? (confirmed ? "confirmed" : rejected || unconfigured ? "not_sent" : "unknown");
  function failureCode(): ImageRunDiagnosticCode {
    if (receiptUnacknowledged) return "image.receipt_unacknowledged";
    if (rejected) return "image.endpoint_rejected";
    if (unconfigured) return "image.endpoint_unconfigured";
    if (result.undeliveredOutputId || result.attempt?.undeliveredOutputId) return "image.output_undelivered";
    return submission === "unknown" ? "image.submit_unconfirmed" : "image.provider_failed";
  }
  return {
    details: result,
    artifacts: image ? [{ kind: "image", bytes: image }] : [],
    submission,
    ...(submission === "confirmed" ? { actual: { provider: endpoint.provider, model: plan.model.slug, revision: result.executedVersionId ?? null } } : {}),
    sentReferenceCount: result.sentReferenceCount,
    shape: result.shape ? {
      field: result.shape.field,
      value: typeof result.shape.value === "string" || typeof result.shape.value === "number" ? result.shape.value : null,
    } : null,
    attempts: result.attempts?.map(({ outcome, queuedMs, renderMs }) => ({ outcome, queuedMs, renderMs })) ??
      (result.undeliveredOutputId ? [{ outcome: "succeeded" }] : undefined),
    outputDimensions: result.outputDimensions,
    ...(image ? {} : { failureCode: failureCode() }),
  };
}

const generatorImageSystem = createImageSystem<GeneratorExecutionDetails, GeneratorExecutionContext>({
  providers: new Map<string, ImageProviderBinding<GeneratorExecutionDetails, GeneratorExecutionContext>>(
    ["replicate", "civitai", "wiro"].map((provider) => [provider, { execute: executeGeneratorPlan }] as const),
  ),
  safetyCheckerDisabled: () => disableSafetyChecker(),
  async resolveLora({ profile: { profile, model }, controls, versionId }, context) {
    const selection = effectiveImageLoraSelection(profile.controlDefaults, controls);
    if (!selection) return { ok: false };
    const resolved = await resolveImageLoraForRender(
      selection,
      { model, versionId: versionId ?? null, execution: { kind: "generator_bench" } },
      context?.sink,
    );
    return resolved.ok
      ? { ok: true, binding: withLoraDownloadCredential(resolved.binding) }
      : { ok: false, details: { ok: false, error: resolved.message, loraRefusal: resolved.code } };
  },
});

export function previewGeneratorImage(request: RunImageRequest, sink?: DiagnosticSink) {
  return generatorImageSystem.previewImage(request, { sink });
}

/** Assemble the transport's dry payload using the shared plan and placeholder references. */
export function previewGeneratorProviderRequest({ plan }: PreparedImageRender, aspect: string | null) {
  const preview = previewImageModelRequest({
    model: plan.model,
    prompt: plan.prompt,
    referenceCount: plan.references.length,
    controlReferences: plan.controlReferences.map(({ field, arity, buffers }) => ({ field, arity, count: buffers.length })),
    aspect,
    controlInput: plan.controlInput,
    policy: plan.policy,
  });
  if (!preview) return null;
  const dimensionProblem = wiroInputProblem(plan.model, preview.request);
  const input = providerInputRequest(plan.model, preview.request);
  const violations = providerInputViolations(plan.model, input, [
    ...plan.controlReferences.map(({ field }) => field),
    ...plan.typedControlFields,
  ]);
  // Civitai workflow settings are provenance. Only the step input is validated
  // against the model descriptor.
  const { currencies, upgradeMode } = preview.request;
  const request = input === preview.request ? input : {
    ...input,
    ...(Array.isArray(currencies) && currencies.length === 1 && currencies[0] === "yellow" ? { currencies: ["yellow"] } : {}),
    ...(upgradeMode === "manual" ? { upgradeMode } : {}),
  };
  return { request, sentShape: preview.sentShape, dimensionProblem, violations };
}

export function runGeneratorImage(
  prepared: PreparedImageRender,
  sink?: DiagnosticSink,
  recordWiroTask?: GeneratorExecutionContext["recordWiroTask"],
) {
  return generatorImageSystem.runPreparedImage(prepared, { sink, recordWiroTask });
}
