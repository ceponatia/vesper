import { Buffer } from "node:buffer";
import {
  effectiveImageLoraSelection,
  planImageRender,
  profileEligibility,
  resolveIntentSeed,
  type ImageRenderIntent,
  type ImageRenderReferenceSpec,
  type ImageRenderRefusal,
  type PlannedImageRender,
} from "@vesper/image-core";
import { adapterForImageModel } from "@vesper/image-models";
import type { ImageEndpointBinding } from "./capabilities";
import { imageRunReportSchema, reportPlannedControlsSchema, runDiagnostic, type ImageRunDiagnosticCode, type ImageRunReport } from "./report";

export interface ImageArtifact {
  kind: "image";
  bytes: Uint8Array;
  mediaType?: string;
}

export interface RunImageRequest extends Pick<ImageRenderIntent, "prompt" | "target" | "controls" | "versionId"> {
  runId: string;
  endpoint: ImageEndpointBinding;
  operation: NonNullable<ImageRunReport["operation"]>;
  /** The host's original selection, which may have resolved to a default endpoint. */
  requestedSelection?: string;
  references?: readonly (ImageRenderReferenceSpec & { bytes: Uint8Array })[];
}

/** Opaque provider output identifiers. Use these only on the server, for recovery. */
export interface ImageProviderReceipt {
  predictionId: string;
  outputId: string;
}

export interface ImageProviderRequest {
  endpoint: ImageEndpointBinding;
  intent: ImageRenderIntent;
  plan: PlannedImageRender;
  seed: number | null;
  /** The transport awaits true before polling or downloading, at its receipt checkpoint. */
  recordReceipt?: (receipt: ImageProviderReceipt) => Promise<boolean>;
}

export interface ImageProviderResult<Details = never> {
  artifacts: readonly ImageArtifact[];
  submission?: ImageRunReport["submission"]["state"];
  actual?: NonNullable<ImageRunReport["selection"]["actual"]>;
  sentReferenceCount?: number;
  shape?: ImageRunReport["submission"]["shape"];
  attempts?: ImageRunReport["attempts"];
  outputDimensions?: NonNullable<ImageRunReport["outputDimensions"]>;
  usage?: NonNullable<ImageRunReport["usage"]>;
  cost?: ImageRunReport["cost"];
  failureCode?: ImageRunDiagnosticCode;
  /** Host-specific execution data for server-side compatibility. Never serialize this field. */
  details?: Details;
}

export interface ImageProviderBinding<Details, Context> {
  accepts?: (endpoint: ImageEndpointBinding) => boolean;
  requiresReceipt?: (endpoint: ImageEndpointBinding) => boolean;
  execute: (request: ImageProviderRequest, context?: Context) => Promise<ImageProviderResult<Details>>;
}

export interface ImageSystemOptions<Details, Context> {
  providers: ReadonlyMap<string, ImageProviderBinding<Details, Context>>;
  safetyCheckerDisabled?: () => boolean;
  resolveLora?: (intent: ImageRenderIntent, context?: Context) => Promise<
    { ok: true; binding?: ImageRenderIntent["resolvedLora"] } | { ok: false; details?: Details }
  >;
  recordReceipt?: (run: Pick<RunImageRequest, "runId" | "endpoint">, receipt: ImageProviderReceipt) => Promise<boolean>;
}

export type RunImageResult<Details = never> = {
  report: ImageRunReport;
  artifacts: readonly ImageArtifact[];
  details?: Details;
} & ({
  ok: true;
} | {
  ok: false;
  failure: ReturnType<typeof runDiagnostic>;
  /** Server-side planner context for host diagnostics. Serialize the report instead. */
  planRefusal?: ImageRenderRefusal;
});

/** Configure server bindings once. Run plans and dispatches one approved endpoint with no retries. */
export function createImageSystem<Details = never, Context = never>(options: ImageSystemOptions<Details, Context>) {
  async function runImage(request: RunImageRequest, context?: Context): Promise<RunImageResult<Details>> {
    const start = Date.now();
    const { endpoint, runId, operation, requestedSelection, versionId } = request;
    const { provider, profile: { model, profile } } = endpoint;
    const report: ImageRunReport = {
      runId,
      operation,
      selection: {
        requested: requestedSelection ?? null,
        requestedRevision: versionId ?? null,
        resolution: !requestedSelection ? "default" :
          [model.id, model.slug, profile.id].includes(requestedSelection) ? "honored" : "fallback",
        endpointId: profile.id,
        modelId: model.id,
        resolved: { provider, model: model.slug, revision: versionId ?? endpoint.revision ?? (model.slug.split(":")[1]?.trim() || null) },
        actual: null,
      },
      outcome: "refused",
      planned: null,
      submission: { state: "not_sent", count: 0, referenceRoles: null, shape: null },
      attempts: [],
      outputDimensions: null,
      durationMs: 0,
      usage: null,
      cost: { source: "unknown", amount: null, unit: null },
      diagnostics: [],
    };

    function finish(
      result?: ImageProviderResult<Details>,
      code?: ImageRunDiagnosticCode,
      planRefusal?: ImageRenderRefusal,
    ): RunImageResult<Details> {
      const failure = code && runDiagnostic(code);
      if (failure) report.diagnostics.push(failure);
      report.durationMs = Math.max(0, Date.now() - start);
      const common = {
        report: imageRunReportSchema.parse(report),
        artifacts: failure ? [] : (result?.artifacts ?? []),
        ...(result?.details === undefined ? {} : { details: result.details }),
      };
      return failure
        ? { ...common, ok: false, failure, ...(planRefusal ? { planRefusal } : {}) }
        : { ...common, ok: true };
    }

    if (!imageRunReportSchema.shape.runId.safeParse(runId).data) return finish(undefined, "image.run_id_invalid");
    const binding = options.providers.get(provider);
    if (!binding || binding.accepts?.(endpoint) === false) return finish(undefined, "image.endpoint_unavailable");
    if (operation !== profile.operation || !profile.enabled || profile.imageModelId !== model.id ||
      !profileEligibility(profile, model).ok) {
      return finish(undefined, "image.operation_unsupported");
    }
    const requiresReceipt = binding.requiresReceipt?.(endpoint) === true;
    const record = options.recordReceipt;
    if (requiresReceipt && !record) return finish(undefined, "image.receipt_required");

    const aspect = request.target?.aspectRatio;
    if (aspect != null && (!Number.isFinite(aspect) || aspect <= 0)) {
      return finish(undefined, "image.request_invalid");
    }
    const initial: ImageRenderIntent = {
      profile: endpoint.profile,
      prompt: request.prompt,
      references: (request.references ?? []).map(({ bytes, ...reference }) => ({ ...reference, buffer: Buffer.from(bytes) })),
      ...(request.target === undefined ? {} : { target: request.target }),
      ...(request.controls === undefined ? {} : { controls: request.controls }),
      ...(versionId === undefined ? {} : { versionId }),
    };
    let lora: ImageRenderIntent["resolvedLora"];
    if (effectiveImageLoraSelection(profile.controlDefaults, initial.controls)) {
      if (!options.resolveLora) return finish(undefined, "image.prepare_failed");
      try {
        const resolved = await options.resolveLora(initial, context);
        if (!resolved.ok) return finish({ artifacts: [], details: resolved.details }, "image.prepare_failed");
        if (!resolved.binding) return finish(undefined, "image.prepare_failed");
        lora = resolved.binding;
      } catch {
        return finish(undefined, "image.prepare_failed");
      }
    }

    const { intent, seed } = resolveIntentSeed(lora ? { ...initial, resolvedLora: lora } : initial, Math.random);
    let planned;
    try {
      const preparePrompt = adapterForImageModel(model.slug)?.preparePrompt;
      planned = planImageRender(intent, {
        safetyCheckerDisabled: options.safetyCheckerDisabled?.() ?? false,
        ...(preparePrompt ? { preparePrompt } : {}),
      });
    } catch {
      return finish(undefined, "image.prepare_failed");
    }
    if (!planned.ok) return finish(undefined, planned.refusal.code, planned.refusal);

    const { plan } = planned;
    if (operation === "edit" && plan.references.length === 0 && plan.controlReferences.length === 0) {
      return finish(undefined, "image.reference_required");
    }
    const referenceRoles = plan.sentReferences.map(({ role }) => role);
    report.planned = {
      aspect: plan.targetRatio,
      seed,
      referenceRoles,
      controls: reportPlannedControlsSchema.parse(plan.appliedControls),
      droppedControls: plan.droppedControls,
    };
    if (plan.dropped.length) report.diagnostics.push(runDiagnostic("image.references_trimmed"));
    if (plan.referencesRenumbered) report.diagnostics.push(runDiagnostic("image.references_renumbered"));

    let receiptAcknowledged = false;
    let receiptFailed = false;
    const recordReceipt = record && requiresReceipt ? async (receipt: ImageProviderReceipt) => {
      try {
        receiptAcknowledged = (await record({ runId, endpoint }, receipt)) === true;
      } catch {
        receiptAcknowledged = false;
      }
      receiptFailed ||= !receiptAcknowledged;
      return receiptAcknowledged;
    } : undefined;

    report.outcome = "failed";
    report.submission = { state: "unknown", count: null, referenceRoles: null, shape: null };
    let result;
    try {
      result = await binding.execute({ endpoint, intent, plan, seed, ...(recordReceipt ? { recordReceipt } : {}) }, context);
    } catch {
      return finish(undefined, receiptFailed ? "image.receipt_unacknowledged" : "image.submit_unconfirmed");
    }
    const state = result.submission ?? (result.attempts?.length || result.artifacts.length ? "confirmed" : "unknown");
    report.submission = {
      state,
      count: state === "confirmed" ? result.attempts?.length || 1 : state === "not_sent" ? 0 : null,
      referenceRoles: state === "confirmed" && result.sentReferenceCount !== undefined
        ? referenceRoles.slice(0, result.sentReferenceCount)
        : null,
      shape: state === "confirmed" ? (result.shape ?? null) : null,
    };
    report.selection.actual = result.actual ?? null;
    report.attempts = result.attempts?.length
      ? result.attempts
      : state === "confirmed" ? [{ outcome: result.artifacts.length ? "succeeded" : "failed" }] : [];
    report.outputDimensions = result.outputDimensions ?? null;
    report.usage = result.usage ?? null;
    report.cost = result.cost ?? report.cost;
    if (receiptFailed || (requiresReceipt && result.artifacts.length > 0 && !receiptAcknowledged)) {
      return finish(result, "image.receipt_unacknowledged");
    }
    if (result.artifacts.length === 0) {
      return finish(result, result.failureCode ?? (state === "unknown" ? "image.submit_unconfirmed" : "image.provider_failed"));
    }
    report.outcome = "succeeded";
    return finish(result);
  }

  return { runImage };
}
