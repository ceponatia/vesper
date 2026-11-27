import { Buffer } from "node:buffer";
import { effectiveImageLoraSelection } from "../core/loras";
import { pinnedImageModelVersion } from "../core/render-kernel";
import {
  planImageRender,
  type ImageRenderIntent,
  type ImageRenderReferenceSpec,
  type ImageRenderRefusal,
  type PlannedImageRender,
} from "../core/render-intent";
import { profileEligibility, type ImageModel } from "../core/models";
import { resolveIntentSeed } from "../core/render-intent/render-seed";
import { preparePromptFor } from "../models/render-behavior";
import type { ImageEndpointBinding } from "../capabilities";
import { imageRunReportSchema, reportPlannedControlsSchema, runDiagnostic, type ImageRunDiagnosticCode, type ImageRunReport } from "../report";

export interface ImageArtifact {
  kind: "image";
  bytes: Uint8Array;
  mediaType?: string;
}

export interface RunImageRequest extends Pick<ImageRenderIntent,
  "prompt" | "target" | "controls" | "versionId" | "policy" | "executionPolicy"
> {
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
  /** The operation selected for this attempt. */
  operation: RunImageRequest["operation"];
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
  /** Read-only endpoint eligibility. Also evaluated during preview. */
  accepts?: (endpoint: ImageEndpointBinding) => boolean;
  /** Read-only endpoint configuration. Also evaluated during preview. */
  requiresReceipt?: (endpoint: ImageEndpointBinding) => boolean;
  execute: (request: ImageProviderRequest, context?: Context) => Promise<ImageProviderResult<Details>>;
}

/** A host-compiled request for a catalog model with an exact version pin. */
export interface PinnedImageRequest<Payload> {
  runId: string;
  provider: string;
  model: ImageModel;
  versionId: string;
  operation: RunImageRequest["operation"];
  /** Passed unchanged to the configured binding. Kept outside the report. */
  payload: Payload;
}

export interface ImageSystemOptions<Details, Context, PinnedPayload = never> {
  /** Opt-in bindings for already compiled requests that have their own admission rules. */
  pinnedProviders?: ReadonlyMap<string, (
    request: PinnedImageRequest<PinnedPayload>, context?: Context,
  ) => Promise<ImageProviderResult<Details>>>;
  providers: ReadonlyMap<string, ImageProviderBinding<Details, Context>>;
  safetyCheckerDisabled?: () => boolean;
  /** Allow a host-routed operation on an eligible profile when the model supports that input shape. */
  allowsOperationOverride?: (endpoint: ImageEndpointBinding, operation: RunImageRequest["operation"]) => boolean;
  /** Read-only control resolution shared by preview and execution. */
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

type ImageRunFailure<Details> = Extract<RunImageResult<Details>, { ok: false }>;
type PreparedProviderRequest = Omit<ImageProviderRequest, "recordReceipt">;
const preparedImageBrand: unique symbol = Symbol("PreparedImageRender");

/** A server-only handle. Trusted callers and bindings must treat its plan and bytes as read-only. */
export interface PreparedImageRender {
  readonly [preparedImageBrand]: true;
  readonly ok: true;
  readonly intent: Readonly<ImageRenderIntent>;
  readonly plan: Readonly<PlannedImageRender>;
  readonly seed: number | null;
}

export type PreviewImageResult<Details = never> = PreparedImageRender | ImageRunFailure<Details>;

function finishReport(report: ImageRunReport, start: number): ImageRunReport {
  return imageRunReportSchema.parse({ ...report, durationMs: Math.max(0, Date.now() - start) });
}

function failRun<Details = never>(
  report: ImageRunReport,
  start: number,
  code: ImageRunDiagnosticCode,
  details?: Details,
  planRefusal?: ImageRenderRefusal,
): ImageRunFailure<Details> {
  const failure = runDiagnostic(code);
  report.diagnostics.push(failure);
  return {
    ok: false,
    report: finishReport(report, start),
    artifacts: [],
    failure,
    ...(details === undefined ? {} : { details }),
    ...(planRefusal ? { planRefusal } : {}),
  };
}

interface PreparedExecution<Details, Context> {
  runId: string;
  render: PreparedProviderRequest;
  report: ImageRunReport;
  binding: ImageProviderBinding<Details, Context>;
  requiresReceipt: boolean;
}

async function dispatchImage<Details>(
  report: ImageRunReport,
  start: number,
  execute: () => Promise<ImageProviderResult<Details>>,
  receipt?: { failed: () => boolean; acknowledged: () => boolean },
): Promise<RunImageResult<Details>> {
  const referenceRoles = report.planned?.referenceRoles;
  report.outcome = "failed";
  report.submission = { state: "unknown", count: null, referenceRoles: null, shape: null };
  let result;
  try {
    result = await execute();
  } catch {
    return failRun(report, start, receipt?.failed() ? "image.receipt_unacknowledged" : "image.submit_unconfirmed");
  }
  const state = result.submission ?? (result.attempts?.length || result.artifacts.length ? "confirmed" : "unknown");
  report.submission = {
    state,
    count: state === "confirmed" ? result.attempts?.length || 1 : state === "not_sent" ? 0 : null,
    referenceRoles: state === "confirmed" && result.sentReferenceCount !== undefined
      ? referenceRoles?.slice(0, result.sentReferenceCount) ?? null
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
  if (receipt && (receipt.failed() || (result.artifacts.length > 0 && !receipt.acknowledged()))) {
    return failRun(report, start, "image.receipt_unacknowledged", result.details);
  }
  if (result.artifacts.length === 0) {
    return failRun(report, start, result.failureCode ?? (state === "unknown" ? "image.submit_unconfirmed" : "image.provider_failed"), result.details);
  }
  report.outcome = "succeeded";
  return {
    ok: true,
    report: finishReport(report, start),
    artifacts: result.artifacts,
    ...(result.details === undefined ? {} : { details: result.details }),
  };
}

function initialReport(
  runId: string,
  operation: RunImageRequest["operation"],
  selection: ImageRunReport["selection"],
): ImageRunReport {
  return {
    runId,
    operation,
    selection,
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
}

/** Configure server bindings once. Each dispatch contacts one approved endpoint with no package retries. */
export function createImageSystem<Details = never, Context = never, PinnedPayload = never>(
  options: ImageSystemOptions<Details, Context, PinnedPayload>,
) {
  const preparedImages = new WeakMap<PreparedImageRender, PreparedExecution<Details, Context>>();

  async function prepareImage(
    request: RunImageRequest,
    start: number,
    mode: "preview" | "run",
    context?: Context,
  ): Promise<({ ok: true } & PreparedExecution<Details, Context>) | ImageRunFailure<Details>> {
    const { endpoint, runId, operation, requestedSelection, versionId } = request;
    const { provider, profile: { model, profile } } = endpoint;
    const report = initialReport(runId, operation, {
      requested: requestedSelection ?? null,
      requestedRevision: versionId ?? null,
      resolution: !requestedSelection ? "default" :
        [model.id, model.slug, profile.id].includes(requestedSelection) ? "honored" : "fallback",
      endpointId: profile.id,
      modelId: model.id,
      resolved: { provider, model: model.slug, revision: versionId ?? endpoint.revision ?? (model.slug.split(":")[1]?.trim() || null) },
      actual: null,
    });

    if (!imageRunReportSchema.shape.runId.safeParse(runId).data) return failRun(report, start, "image.run_id_invalid");
    const binding = options.providers.get(provider);
    if (!binding || binding.accepts?.(endpoint) === false) return failRun(report, start, "image.endpoint_unavailable");
    if (!profile.enabled || profile.imageModelId !== model.id || !profileEligibility(profile, model).ok) {
      return failRun(report, start, "image.operation_unsupported");
    }
    if (operation !== profile.operation) {
      const supported = (operation === "generate" && model.canGenerate) || (operation === "edit" && model.canEdit);
      if (!supported || options.allowsOperationOverride?.(endpoint, operation) !== true) {
        return failRun(report, start, "image.operation_unsupported");
      }
    }
    const requiresReceipt = binding.requiresReceipt?.(endpoint) === true;
    if (mode === "run" && requiresReceipt && !options.recordReceipt) return failRun(report, start, "image.receipt_required");

    const aspect = request.target?.aspectRatio;
    if (aspect != null && (!Number.isFinite(aspect) || aspect <= 0)) {
      return failRun(report, start, "image.request_invalid");
    }
    const settings: Omit<ImageRenderIntent, "references"> = {
      profile: endpoint.profile,
      prompt: request.prompt,
      ...(request.target === undefined ? {} : { target: request.target }),
      ...(request.controls === undefined ? {} : { controls: request.controls }),
      ...(versionId === undefined ? {} : { versionId }),
      ...(request.policy === undefined ? {} : { policy: request.policy }),
      ...(request.executionPolicy === undefined ? {} : { executionPolicy: request.executionPolicy }),
    };
    const initial: ImageRenderIntent = {
      ...(mode === "preview" ? structuredClone(settings) : settings),
      references: (request.references ?? []).map(({ bytes, ...reference }) => ({ ...reference, buffer: Buffer.from(bytes) })),
    };
    const plannedEndpoint = mode === "preview" ? { ...endpoint, profile: initial.profile } : endpoint;
    let lora: ImageRenderIntent["resolvedLora"];
    if (effectiveImageLoraSelection(profile.controlDefaults, initial.controls)) {
      if (!options.resolveLora) return failRun(report, start, "image.prepare_failed");
      try {
        const resolved = await options.resolveLora(initial, context);
        if (!resolved.ok) return failRun(report, start, "image.prepare_failed", resolved.details);
        if (!resolved.binding) return failRun(report, start, "image.prepare_failed");
        lora = resolved.binding;
      } catch {
        return failRun(report, start, "image.prepare_failed");
      }
    }

    const { intent, seed } = resolveIntentSeed(lora ? { ...initial, resolvedLora: lora } : initial, Math.random);
    let planned;
    try {
      planned = planImageRender(intent, {
        safetyCheckerDisabled: options.safetyCheckerDisabled?.() ?? false,
        ...preparePromptFor(model),
      });
    } catch {
      return failRun(report, start, "image.prepare_failed");
    }
    if (!planned.ok) return failRun<Details>(report, start, planned.refusal.code, undefined, planned.refusal);

    const { plan } = planned;
    if (operation === "edit" && plan.references.length === 0 && plan.controlReferences.length === 0) {
      return failRun(report, start, "image.reference_required");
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
    return { ok: true, runId, render: { endpoint: plannedEndpoint, operation, intent, plan, seed }, report, binding, requiresReceipt };
  }

  async function dispatchPreparedImage(
    { runId, render, report, binding, requiresReceipt }: PreparedExecution<Details, Context>,
    start: number,
    context?: Context,
  ): Promise<RunImageResult<Details>> {
    const { endpoint } = render;
    const record = options.recordReceipt;
    if (requiresReceipt && !record) return failRun(report, start, "image.receipt_required");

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

    return dispatchImage(
      report,
      start,
      () => binding.execute({ ...render, ...(recordReceipt ? { recordReceipt } : {}) }, context),
      requiresReceipt ? { failed: () => receiptFailed, acknowledged: () => receiptAcknowledged } : undefined,
    );
  }

  async function previewImage(request: RunImageRequest, context?: Context): Promise<PreviewImageResult<Details>> {
    const start = Date.now();
    const prepared = await prepareImage(request, start, "preview", context);
    if (!prepared.ok) return prepared;
    const { render } = prepared;
    const preview = Object.freeze<PreparedImageRender>({
      [preparedImageBrand]: true,
      ok: true,
      intent: Object.freeze(render.intent),
      plan: Object.freeze(render.plan),
      seed: render.seed,
    });
    preparedImages.set(preview, prepared);
    return preview;
  }

  async function runPreparedImage(preview: PreparedImageRender, context?: Context): Promise<RunImageResult<Details>> {
    const start = Date.now();
    const prepared = preparedImages.get(preview);
    if (!prepared) throw new TypeError("Use a preview from this image system.");
    return dispatchPreparedImage({ ...prepared, report: structuredClone(prepared.report) }, start, context);
  }

  async function runImage(request: RunImageRequest, context?: Context): Promise<RunImageResult<Details>> {
    const start = Date.now();
    const prepared = await prepareImage(request, start, "run", context);
    return prepared.ok ? dispatchPreparedImage(prepared, start, context) : prepared;
  }

  async function runPinnedImage(request: PinnedImageRequest<PinnedPayload>, context?: Context): Promise<RunImageResult<Details>> {
    const start = Date.now();
    const { runId, provider, model, versionId, operation } = request;
    const report = initialReport(runId, operation, {
      requested: model.slug,
      requestedRevision: versionId ?? null,
      resolution: "unresolved",
      endpointId: null,
      modelId: model.id,
      resolved: { provider, model: model.slug, revision: null },
      actual: null,
    });
    if (!imageRunReportSchema.shape.runId.safeParse(runId).data) return failRun(report, start, "image.run_id_invalid");
    const execute = options.pinnedProviders?.get(provider);
    if (!execute) return failRun(report, start, "image.endpoint_unavailable");
    const catalogPin = pinnedImageModelVersion(model);
    if (catalogPin === null || catalogPin !== versionId) return failRun(report, start, "image.version_unpinned");
    report.selection.resolution = "honored";
    report.selection.resolved.revision = versionId;
    return dispatchImage(report, start, () => execute(request, context));
  }

  return { previewImage, runPreparedImage, runImage, runPinnedImage };
}
