import { classifyImageFailureMessage, isBillingFailureMessage, type ResolvedImageProfile } from "@vesper/image-core";
import {
  createImageSystem,
  type ImageProviderBinding,
  type ImageProviderRequest,
  type ImageProviderResult,
} from "@vesper/image-system/server";
import { imageRunReportSchema, type ImageEndpointBinding, type ImageRunDiagnosticCode } from "@vesper/image-system";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { imageModelProvider } from "@vesper/image-models";
import { civitaiLaneFor, describeProviderError, disableSafetyChecker, PAID_RENDER_OUTPUT_RECORD_WAIT_MS } from "../ai";
import { recordPendingRenderOutput } from "./asset-storage";
import { executeImageRenderPlan, prepareImageIntentLora, type RenderImageIntentResult } from "./render-intent";

function providerFailure(result: RenderImageIntentResult): ImageRunDiagnosticCode {
  if (result.unsentReferences || result.providerInputViolations) return "image.endpoint_rejected";
  if (result.undeliveredOutputId) return "image.output_undelivered";
  const error = result.error ?? "";
  if (error.endsWith(" not configured")) return "image.endpoint_unconfigured";
  if (isBillingFailureMessage(error)) return "image.provider_billing";
  if (classifyImageFailureMessage(error) === "content_rejection") return "image.provider_rejected";
  return "image.provider_failed";
}

async function executeAvatarPlan(
  { endpoint, intent, plan, seed, recordReceipt }: ImageProviderRequest,
  sink?: DiagnosticSink,
): Promise<ImageProviderResult<RenderImageIntentResult>> {
  let result: RenderImageIntentResult;
  try {
    result = await executeImageRenderPlan(intent, plan, seed, sink, {
      recordPaidOutput: recordReceipt,
      observeAttempts: true,
    });
  } catch (error) {
    // Keep the lane's original server-side failure text. The public report
    // cannot tell whether a thrown transport error occurred after a submit.
    return {
      details: { ok: false, error: describeProviderError(error) },
      artifacts: [],
      submission: "unknown",
      failureCode: "image.submit_unconfirmed",
    };
  }
  const provider = endpoint.provider;
  const image = result.ok ? result.image : undefined;
  const confirmed = Boolean(result.predictionId || image || result.attempts?.length);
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

function needsCivitaiReceipt({ profile }: ImageEndpointBinding): boolean {
  const lane = civitaiLaneFor(profile.model);
  return lane === "klein" || lane === "qwen-image-2.1";
}

const avatarImageSystem = createImageSystem<RenderImageIntentResult, DiagnosticSink>({
  providers: new Map<string, ImageProviderBinding<RenderImageIntentResult, DiagnosticSink>>([
    ["replicate", { execute: executeAvatarPlan }],
    ["civitai", {
      execute: executeAvatarPlan,
      accepts: ({ profile }: ImageEndpointBinding) => civitaiLaneFor(profile.model) !== null,
      requiresReceipt: needsCivitaiReceipt,
    }],
  ]),
  safetyCheckerDisabled: () => disableSafetyChecker(),
  async resolveLora(intent, sink) {
    const prepared = await prepareImageIntentLora(intent, sink);
    return prepared.ok
      ? { ok: true, binding: prepared.intent.resolvedLora }
      : { ok: false, details: { ok: false, error: prepared.error } };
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

export async function runAvatarImage(
  request: Omit<Parameters<typeof avatarImageSystem.runImage>[0], "endpoint" | "operation"> & { profile: ResolvedImageProfile },
  sink?: DiagnosticSink,
) {
  const { profile, ...input } = request;
  const provider = imageModelProvider(profile.model.slug);
  const result = await avatarImageSystem.runImage({
    ...input,
    endpoint: {
      provider,
      profile,
      ...(provider === "civitai" && profile.model.probedVersionId ? { revision: profile.model.probedVersionId } : {}),
    },
    operation: "generate",
  }, sink);
  if (!result.ok && !result.details && result.failure.code !== "image.prepare_failed") {
    sink?.push(diag("warn", result.failure.code, result.failure.message, { path: "image_model_profiles" }));
  }
  return result;
}

/** Pre-provider failures and the demo placeholder are decided by the host. */
export function avatarWithoutProviderMeta(
  runId: string,
  requested: string | undefined,
  resolved: ResolvedImageProfile | null,
  outcome: "refused" | "skipped",
) {
  const model = resolved?.model;
  const provider = model ? imageModelProvider(model.slug) : null;
  return {
    runReport: imageRunReportSchema.parse({
      runId,
      operation: "generate",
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
