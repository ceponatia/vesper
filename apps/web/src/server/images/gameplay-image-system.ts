import {
  classifyImageFailureMessage,
  isBillingFailureMessage,
  type ImageRenderIntent,
  createImageSystem,
  type ImageProviderBinding,
  type ImageProviderRequest,
  type ImageProviderResult,
  type RunImageRequest,
} from "@vesper/image-system/server";
import { imageModelProvider, type ImageModelProvider } from "@vesper/image-system/catalog";
import type { ImageRunDiagnosticCode } from "@vesper/image-system";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { usesWiroGameplayAssetTask } from "@/contracts/images/image-model-catalog";
import { disableSafetyChecker } from "../ai";
import { profileWorkflowProblem } from "./image-model-catalog";
import { trackWiroImageSubmission } from "./image-provider-tasks";
import { executeImageRenderPlan, prepareImageIntentLora, type RenderImageIntentResult } from "./render-intent";

type GameplayDetails = { render: RenderImageIntentResult } | { thrown: unknown };
type GameplayContext = Pick<ImageRenderIntent, "resolvedLora"> & { sink?: DiagnosticSink; runId: string };
type GameplayImageRequest = Pick<ImageRenderIntent, "profile" | "prompt" | "target" | "controls" | "references" | "resolvedLora" | "policy">
  & Pick<RunImageRequest, "operation">;

function failureCode(result: RenderImageIntentResult, submission: ImageProviderResult["submission"]): ImageRunDiagnosticCode {
  if (result.unsentReferences || result.providerInputViolations) return "image.endpoint_rejected";
  if (result.undeliveredOutputId) return "image.output_undelivered";
  const error = result.error ?? "";
  if (error.endsWith(" not configured")) return "image.endpoint_unconfigured";
  if (isBillingFailureMessage(error)) return "image.provider_billing";
  if (classifyImageFailureMessage(error) === "content_rejection") return "image.provider_rejected";
  return submission === "unknown" ? "image.submit_unconfirmed" : "image.provider_failed";
}

async function executeGameplayPlan(
  { endpoint, intent, plan, seed }: ImageProviderRequest,
  context?: GameplayContext,
): Promise<ImageProviderResult<GameplayDetails>> {
  let render: RenderImageIntentResult;
  const wiro = endpoint.provider === "wiro";
  try {
    const problem = wiro ? profileWorkflowProblem(endpoint.profile.model, endpoint.profile.profile) : null;
    if (problem) {
      return { artifacts: [], submission: "not_sent", failureCode: "image.endpoint_rejected",
        details: { render: { ok: false, error: problem, submission: "not_sent" } } };
    }
    const recordWiroTask = wiro && context && usesWiroGameplayAssetTask(endpoint.profile.profile.task)
      ? await trackWiroImageSubmission(context.runId) : null;
    if (wiro && !recordWiroTask) {
      return { artifacts: [], submission: "not_sent", failureCode: "image.receipt_required",
        details: { render: { ok: false, error: "Wiro task tracking is unavailable", submission: "not_sent" } } };
    }
    // Gameplay's pending-row recorder already surrounds each call, with a
    // rung-specific fence for scenes. Keep the transport's existing bounded
    // checkpoint and single production budget.
    render = await executeImageRenderPlan(intent, plan, seed, context?.sink, {
      observeAttempts: true,
      ...(recordWiroTask ? { recordWiroTask, privateWiroTaskId: true } : {}),
    });
  } catch (thrown) {
    if (wiro) {
      return { artifacts: [], submission: "unknown", failureCode: "image.submit_unconfirmed",
        details: { render: { ok: false, error: "Wiro execution could not be confirmed", submission: "unknown" } } };
    }
    return { artifacts: [], submission: "unknown", details: { thrown } };
  }
  const image = render.ok ? render.image : undefined;
  const confirmed = render.submission === "confirmed" || Boolean(render.predictionId || image || render.attempts?.length);
  const refused = Boolean(render.unsentReferences || render.providerInputViolations || render.error?.endsWith(" not configured"));
  const submission = render.submission ?? (confirmed ? "confirmed" : refused ? "not_sent" : "unknown");
  return {
    details: { render },
    artifacts: image ? [{ kind: "image", bytes: image }] : [],
    submission,
    ...(confirmed ? { actual: { provider: endpoint.provider, model: plan.model.slug, revision: render.executedVersionId ?? null } } : {}),
    sentReferenceCount: render.sentReferenceCount,
    attempts: render.attempts?.map(({ outcome, queuedMs, renderMs }) => ({ outcome, queuedMs, renderMs })),
    outputDimensions: render.outputDimensions,
    ...(image ? {} : { failureCode: failureCode(render, submission) }),
  };
}

const transport: ImageProviderBinding<GameplayDetails, GameplayContext> = { execute: executeGameplayPlan };
const registryProviders: ImageModelProvider[] = ["replicate", "civitai", "fal", "wiro"];
const gameplayImageSystem = createImageSystem<GameplayDetails, GameplayContext>({
  // The existing registry transport still owns provider routing and refusals.
  providers: new Map(registryProviders.map((provider) => [provider, transport])),
  safetyCheckerDisabled: () => disableSafetyChecker(),
  allowsOperationOverride: (endpoint, operation) =>
    endpoint.profile.profile.task === "scene" || (endpoint.profile.profile.task === "item" && operation === "edit"),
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

/** Dispatch one app-selected gameplay attempt and retain its server-side pipeline result. */
export async function runGameplayImage(
  runId: string,
  { profile: selected, operation, prompt, target, controls, references, resolvedLora, policy }: GameplayImageRequest,
  sink?: DiagnosticSink,
): Promise<RenderImageIntentResult> {
  const { model, profile } = selected;
  const provider = imageModelProvider(model.slug);
  const result = await gameplayImageSystem.runImage({
    runId,
    endpoint: {
      provider,
      // The intimate route can approve a different model for the saved scene
      // settings. Keep those settings' operation for eligibility and planning.
      profile: {
        model,
        profile: { ...profile, imageModelId: model.id, operation: profile.task === "scene" || profile.task === "item" ? profile.operation : operation },
      },
      ...(provider === "civitai" && model.probedVersionId ? { revision: model.probedVersionId } : {}),
    },
    operation,
    prompt,
    target,
    policy,
    references: references.map(({ buffer, ...spec }) => ({ ...spec, bytes: buffer })),
    // A selection invokes the API's resolver. The already approved binding
    // stays in host context and skips a second library read.
    controls: resolvedLora ? { ...controls, lora: { id: resolvedLora.id, scale: resolvedLora.scale } } : controls,
  }, { sink, resolvedLora, runId });

  if (result.details && "thrown" in result.details) throw result.details.thrown;
  const render = result.details?.render;
  if (result.ok) {
    const artifact = result.artifacts[0];
    if (!render || !artifact) return { ok: false, error: `${model.slug} returned no image` };
    const { bytes } = artifact;
    return { ...render, image: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes) };
  }
  if (render && !render.ok) return render;
  const refusal = result.planRefusal ?? result.failure;
  sink?.push(diag("warn", refusal.code, refusal.message, {
    path: "image_model_profiles",
    ...(result.planRefusal ? { context: result.planRefusal.context } : {}),
  }));
  return { ok: false, error: refusal.message };
}
