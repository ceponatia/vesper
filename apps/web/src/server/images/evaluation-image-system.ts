import {
  type ImageRenderIntent,
  createImageSystem,
  type ImageProviderBinding,
  type ImageProviderResult,
  type PinnedImageRequest,
  type PreparedImageRender,
  type RunImageResult,
} from "@vesper/image-system/server";
import { imageModelProvider, type ImageModelProvider } from "@vesper/image-system/catalog";
import type { DiagnosticSink } from "@/contracts/diagnostics";
import { disableSafetyChecker, replicateClient } from "../ai";
import { benchExecutionPolicy } from "./model-adapters";
import { renderWithModel, type RenderWithModelInput, type RenderWithModelResult } from "./models";
import { prepareRenderReferences, referencePreparationTarget, type RenderReferenceInput } from "./reference-preparation";
import { executeImageRenderPlan, prepareImageIntentLora } from "./render-intent";

type EvaluationDetails = { render: RenderWithModelResult } | { thrown: unknown };
type EvaluationContext = Pick<ImageRenderIntent, "resolvedLora"> & Pick<RenderWithModelInput, "checkpointCivitai"> & {
  sink?: DiagnosticSink;
  recordWiroTask?: (token: string, taskId: string) => Promise<boolean>;
};
type PinnedPayload =
  | { mode: "direct"; prompt: string; references: RenderReferenceInput[]; controlInput: Record<string, unknown>; aspect: string | null }
  | ({ mode: "trial" } & Pick<RenderWithModelInput,
    "prompt" | "references" | "targetRatio" | "dimensionFacts" | "controlInput" | "timeoutMs"
  >);

type PinnedEvaluationRequest = PinnedImageRequest<PinnedPayload>;

async function captureRender(
  provider: string,
  model: string,
  execute: () => Promise<RenderWithModelResult>,
): Promise<ImageProviderResult<EvaluationDetails>> {
  try {
    const render = await execute();
    const image = render.ok ? render.image : undefined;
    const confirmed = Boolean(image || render.predictionId || render.attempts?.length);
    return {
      details: { render },
      artifacts: image ? [{ kind: "image", bytes: image }] : [],
      submission: render.submission ?? (confirmed ? "confirmed" : "unknown"),
      ...(confirmed ? { actual: { provider, model, revision: render.executedVersionId ?? null } } : {}),
      sentReferenceCount: render.sentReferenceCount,
      attempts: render.attempts?.map(({ outcome, queuedMs, renderMs }) => ({ outcome, queuedMs, renderMs })),
      outputDimensions: render.outputDimensions,
    };
  } catch (thrown) {
    // The lab and trial classify thrown failures at their own containment boundaries.
    return { details: { thrown }, artifacts: [], submission: "unknown" };
  }
}

function executePinned(
  { provider, model, versionId, payload }: PinnedEvaluationRequest,
  { sink, checkpointCivitai }: EvaluationContext = {},
): Promise<ImageProviderResult<EvaluationDetails>> {
  return captureRender(provider, model.slug, async () => {
    if (payload.mode === "trial") {
      const { prompt, references, targetRatio, dimensionFacts, controlInput, timeoutMs } = payload;
      // Keep the trial's dimension inputs and legacy crop, budget and transport policies.
      return renderWithModel({ model, versionId, prompt, references, targetRatio, dimensionFacts, controlInput, timeoutMs, checkpointCivitai }, sink);
    }

    const { prompt, references, aspect, controlInput } = payload;
    return replicateClient().runRegistryImageModel(model, {
      prompt,
      references: await prepareRenderReferences(references, referencePreparationTarget(model), sink),
      // A numbered probe is evidence about this exact list, not a prefix of it.
      policy: { references: "require_all" },
      aspect,
      controlInput,
      versionId,
      executionPolicy: benchExecutionPolicy(model),
      ...(checkpointCivitai ? { checkpointCivitai: (checkpoint) => checkpointCivitai(checkpoint, null) } : {}),
    }, sink);
  });
}

const registryProviders: ImageModelProvider[] = ["replicate", "civitai", "fal", "wiro"];

const profiledTransport: ImageProviderBinding<EvaluationDetails, EvaluationContext> = {
  execute: ({ endpoint, intent, plan, seed }, context) => {
    if (endpoint.provider === "wiro" && !context?.recordWiroTask) {
      return Promise.resolve({ artifacts: [], submission: "not_sent", failureCode: "image.receipt_required" });
    }
    return captureRender(endpoint.provider, plan.model.slug, () => executeImageRenderPlan(intent, plan, seed, context?.sink, {
      recordWiroTask: context?.recordWiroTask,
      privateWiroTaskId: endpoint.provider === "wiro",
      checkpointCivitai: context?.checkpointCivitai,
    }));
  },
};

const evaluationImageSystem = createImageSystem<EvaluationDetails, EvaluationContext, PinnedPayload>({
  providers: new Map(registryProviders.map((provider) => [provider, profiledTransport])),
  pinnedProviders: new Map(registryProviders.filter((provider) => provider !== "wiro").map((provider) => [provider, executePinned])),
  safetyCheckerDisabled: () => disableSafetyChecker(),
  async resolveLora(intent, context) {
    try {
      const prepared = await prepareImageIntentLora(
        context?.resolvedLora ? { ...intent, resolvedLora: context.resolvedLora } : intent,
        context?.sink,
      );
      return prepared.ok
        ? { ok: true, binding: prepared.intent.resolvedLora }
        : { ok: false, details: { render: { ok: false, error: prepared.error } } };
    } catch (thrown) {
      return { ok: false, details: { thrown } };
    }
  },
});

function renderResult(details: EvaluationDetails | undefined): RenderWithModelResult | undefined {
  if (details && "thrown" in details) throw details.thrown;
  return details?.render;
}

function dispatchedRender(result: RunImageResult<EvaluationDetails>): RenderWithModelResult {
  return renderResult(result.details) ?? {
    ok: false,
    error: result.ok ? "the evaluation image was not returned" : result.failure.message,
  };
}

export async function previewLabImage(runId: string, intent: ImageRenderIntent, sink?: DiagnosticSink) {
  const { profile, prompt, references, controls, target, versionId, policy, executionPolicy, resolvedLora } = intent;
  const preview = await evaluationImageSystem.previewImage({
    runId,
    endpoint: { provider: imageModelProvider(profile.model.slug), profile },
    operation: profile.profile.operation,
    prompt,
    references: references.map(({ buffer, ...spec }) => ({ ...spec, bytes: buffer })),
    controls,
    target,
    versionId,
    policy,
    executionPolicy,
  }, { sink, resolvedLora });

  if (preview.ok) return preview;
  return { ...preview, render: renderResult(preview.details) };
}

export async function runPreparedLabImage(
  prepared: PreparedImageRender,
  sink?: DiagnosticSink,
  recordWiroTask?: EvaluationContext["recordWiroTask"],
  checkpointCivitai?: EvaluationContext["checkpointCivitai"],
): Promise<RenderWithModelResult> {
  return dispatchedRender(await evaluationImageSystem.runPreparedImage(prepared, { sink, recordWiroTask, checkpointCivitai }));
}

export async function runPinnedEvaluationImage(
  request: Omit<PinnedEvaluationRequest, "provider">,
  sink?: DiagnosticSink,
  checkpointCivitai?: EvaluationContext["checkpointCivitai"],
): Promise<RenderWithModelResult> {
  const result = await evaluationImageSystem.runPinnedImage({
    ...request,
    provider: imageModelProvider(request.model.slug),
  }, { sink, checkpointCivitai });
  return dispatchedRender(result);
}
