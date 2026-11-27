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
import {
  type ImageRenderReference,
  type ResolvedImageProfile,
  imageRunReportSchema,
  type ImageEndpointBinding,
  type ImageRunDiagnosticCode,
} from "@vesper/image-system";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { imageModelProvider } from "@vesper/image-system/catalog";
import { civitaiLaneFor, describeProviderError, disableSafetyChecker, PAID_RENDER_OUTPUT_RECORD_WAIT_MS } from "../ai";
import { claimWiroPortraitSubmission, recordPortraitWiroTask } from "./image-provider-tasks";
import { recordPendingRenderOutput } from "./asset-storage";
import { ImageProduceError, type ImageProduceResult } from "./assets";
import { executeImageRenderPlan, prepareImageIntentLora, renderAttemptMeta, type RenderImageIntentResult } from "./render-intent";

interface PortraitExecutionContext {
  sink?: DiagnosticSink;
  runId?: string;
  resolvedLora?: ImageRenderIntent["resolvedLora"];
  edit?: true;
  recordWiroTask?: (token: string, taskId: string) => Promise<boolean>;
}

type PortraitExecutionDetails = RenderImageIntentResult & { threw?: true };

function providerFailure(result: RenderImageIntentResult): ImageRunDiagnosticCode {
  if (result.unsentReferences || result.providerInputViolations) return "image.endpoint_rejected";
  if (result.undeliveredOutputId) return "image.output_undelivered";
  const error = result.error ?? "";
  if (error.endsWith(" not configured")) return "image.endpoint_unconfigured";
  if (isBillingFailureMessage(error)) return "image.provider_billing";
  if (classifyImageFailureMessage(error) === "content_rejection") return "image.provider_rejected";
  return "image.provider_failed";
}

async function executePortraitPlan(
  { endpoint, intent, plan, seed, recordReceipt }: ImageProviderRequest,
  context?: PortraitExecutionContext,
): Promise<ImageProviderResult<PortraitExecutionDetails>> {
  let result: RenderImageIntentResult;
  try {
    result = await executeImageRenderPlan(intent, plan, seed, context?.sink, {
      recordPaidOutput: recordReceipt,
      observeAttempts: true,
      ...(context?.recordWiroTask ? { recordWiroTask: context.recordWiroTask, privateWiroTaskId: true } : {}),
    });
  } catch (error) {
    // Keep the lane's original server-side failure text. The public report
    // cannot tell whether a thrown transport error occurred after a submit.
    return {
      details: { ok: false, error: describeProviderError(error), threw: true },
      artifacts: [],
      submission: "unknown",
      failureCode: "image.submit_unconfirmed",
    };
  }
  const provider = endpoint.provider;
  const image = result.ok ? result.image : undefined;
  const confirmed = result.submission === "confirmed" || Boolean(result.predictionId || image || result.attempts?.length);
  const refused = Boolean(result.unsentReferences || result.providerInputViolations || result.error?.endsWith(" not configured"));
  const submission = result.submission ?? (confirmed ? "confirmed" : refused ? "not_sent" : "unknown");
  return {
    details: result,
    artifacts: image ? [{ kind: "image", bytes: image }] : [],
    submission,
    ...(confirmed ? { actual: { provider, model: plan.model.slug, revision: result.executedVersionId ?? null } } : {}),
    sentReferenceCount: result.sentReferenceCount,
    shape: result.shape ? {
      field: result.shape.field,
      value: typeof result.shape.value === "string" || typeof result.shape.value === "number" ? result.shape.value : null,
    } : null,
    attempts: result.attempts?.map(({ outcome, queuedMs, renderMs }) => ({ outcome, queuedMs, renderMs })) ??
      (result.undeliveredOutputId ? [{ outcome: "succeeded" }] : undefined),
    outputDimensions: result.outputDimensions,
    ...(image ? {} : { failureCode: submission === "unknown" ? "image.submit_unconfirmed" : providerFailure(result) }),
  };
}

async function executeWiroPortraitPlan(
  request: ImageProviderRequest,
  context?: PortraitExecutionContext,
): Promise<ImageProviderResult<PortraitExecutionDetails>> {
  if (request.operation === "edit" && request.plan.sentReferences.length === 0) {
    return {
      details: { ok: false, error: "Wiro portrait edits require an identity reference" },
      artifacts: [],
      submission: "not_sent",
      failureCode: "image.endpoint_rejected",
    };
  }
  const runId = context?.runId;
  const ownerId = runId ? await claimWiroPortraitSubmission(runId) : undefined;
  if (!runId || !ownerId) {
    return {
      details: { ok: false, error: "Portrait task tracking is unavailable" },
      artifacts: [],
      submission: "not_sent",
      failureCode: "image.receipt_required",
    };
  }
  return executePortraitPlan(
    request,
    {
      ...context,
      recordWiroTask: (token, taskId) => recordPortraitWiroTask(runId, ownerId, token, taskId),
    },
  );
}

function needsCivitaiReceipt({ profile }: ImageEndpointBinding): boolean {
  const lane = civitaiLaneFor(profile.model);
  return lane === "klein" || lane === "qwen-image-2.1";
}

const portraitImageSystem = createImageSystem<PortraitExecutionDetails, PortraitExecutionContext>({
  providers: new Map<string, ImageProviderBinding<PortraitExecutionDetails, PortraitExecutionContext>>([
    ["replicate", { execute: executePortraitPlan }],
    ["wiro", { execute: executeWiroPortraitPlan }],
    ["civitai", {
      execute: executePortraitPlan,
      accepts: ({ profile }: ImageEndpointBinding) => civitaiLaneFor(profile.model) !== null,
      requiresReceipt: needsCivitaiReceipt,
    }],
  ]),
  safetyCheckerDisabled: () => disableSafetyChecker(),
  async resolveLora(intent, context) {
    try {
      const prepared = await prepareImageIntentLora(
        context?.resolvedLora ? { ...intent, resolvedLora: context.resolvedLora } : intent,
        context?.sink,
      );
      return prepared.ok
        ? { ok: true, binding: prepared.intent.resolvedLora }
        : { ok: false, details: { ok: false, error: prepared.error } };
    } catch (error) {
      if (!context?.edit) throw error;
      return { ok: false, details: { ok: false, error: describeProviderError(error), threw: true } };
    }
  },
  async recordReceipt(run, receipt) {
    // The existing pending-row fence provides the acknowledgement. A late write
    // can still make the paid output recoverable but cannot authorize a download.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), PAID_RENDER_OUTPUT_RECORD_WAIT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        recordPendingRenderOutput(run.runId, {
          predictionId: receipt.predictionId,
          undeliveredOutputId: receipt.outputId,
          modelSlug: run.endpoint.profile.model.slug,
        }),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
  },
});

type PortraitImageRequest = Omit<RunImageRequest, "endpoint" | "operation"> & { profile: ResolvedImageProfile };

function runPortraitImage(
  request: PortraitImageRequest,
  operation: RunImageRequest["operation"],
  context: PortraitExecutionContext,
) {
  const { profile, ...input } = request;
  const provider = imageModelProvider(profile.model.slug);
  return portraitImageSystem.runImage({
    ...input,
    endpoint: {
      provider,
      profile,
      ...(provider === "civitai" && profile.model.probedVersionId ? { revision: profile.model.probedVersionId } : {}),
    },
    operation,
  }, { ...context, runId: input.runId });
}

export async function runAvatarImage(request: PortraitImageRequest, sink?: DiagnosticSink) {
  const result = await runPortraitImage(request, "generate", { sink });
  if (!result.ok && !result.details && result.failure.code !== "image.prepare_failed") {
    sink?.push(diag("warn", result.failure.code, result.failure.message, { path: "image_model_profiles" }));
  }
  return result;
}

type PortraitEditRequest = Omit<PortraitImageRequest, "references"> & Pick<ImageRenderIntent, "resolvedLora"> & {
  references: readonly ImageRenderReference[];
};

export async function runPortraitEdit(request: PortraitEditRequest, sink?: DiagnosticSink): Promise<ImageProduceResult> {
  const { profile: resolved, references, resolvedLora, ...input } = request;
  // The intimate route can pair the selected profile's settings with a
  // different executable model. Keep the saved profile id and key as provenance.
  const profile = resolvedLora && resolved.profile.imageModelId !== resolved.model.id
    ? { ...resolved, profile: { ...resolved.profile, imageModelId: resolved.model.id } }
    : resolved;
  const result = await runPortraitImage({
    ...input,
    profile,
    references: references.map(({ buffer, ...reference }) => ({ ...reference, bytes: buffer })),
    // The resolver completes the previously selected binding's credential
    // without reading the library again.
    ...(resolvedLora ? { controls: { ...input.controls, lora: { id: resolvedLora.id, scale: resolvedLora.scale } } } : {}),
  }, profile.profile.operation, { sink, resolvedLora, edit: true });
  const meta = {
    ...renderAttemptMeta(result.details?.attempt, result.details?.advisories).meta,
    runReport: result.report,
  };
  if (!result.ok) {
    const { planRefusal } = result;
    if (planRefusal) {
      sink?.push(diag("warn", planRefusal.code, planRefusal.message, { path: "image_model_profiles", context: planRefusal.context }));
    }
    const error = result.details?.error ?? planRefusal?.message ?? result.failure.message;
    if (result.details?.threw) throw new ImageProduceError(error, meta);
    return { ok: false, error, meta };
  }
  const image = result.artifacts[0];
  if (!image) return { ok: false, error: `${resolved.model.slug} returned no image`, meta };
  return { ok: true, image: Buffer.isBuffer(image.bytes) ? image.bytes : Buffer.from(image.bytes), meta };
}

/** Pre-provider failures and the demo placeholder are decided by the host. */
export function portraitWithoutProviderMeta(
  runId: string,
  requested: string | undefined,
  resolved: ResolvedImageProfile | null,
  outcome: "refused" | "skipped",
  operation: RunImageRequest["operation"],
) {
  const model = resolved?.model;
  const provider = model ? imageModelProvider(model.slug) : null;
  return {
    runReport: imageRunReportSchema.parse({
      runId,
      operation,
      selection: {
        requested: requested ?? null,
        requestedRevision: null,
        resolution: !resolved ? "unresolved" : !requested ? "default"
          : [resolved.profile.id, resolved.model.id, resolved.model.slug].includes(requested) ? "honored" : "fallback",
        endpointId: resolved?.profile.id ?? null,
        modelId: model?.id ?? null,
        resolved: {
          provider,
          model: model?.slug ?? null,
          revision: provider === "civitai" ? model?.probedVersionId ?? null : model?.slug.split(":")[1]?.trim() || null,
        },
        actual: null,
      },
      outcome,
      planned: null,
      submission: { state: "not_sent", count: 0, referenceRoles: null, shape: null },
      attempts: [],
      outputDimensions: null,
      durationMs: 0,
      usage: null,
      cost: { source: "unknown", amount: null, unit: null },
      diagnostics: [{ code: outcome === "refused" ? "image.host_precondition" : "image.host_placeholder" }],
    }),
  };
}
