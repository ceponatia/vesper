"use client";

import { useState, type ReactNode } from "react";
import { z } from "zod";
import { isUndisclosedProviderVersion, providerVersionsDisagree } from "@vesper/image-system/catalog";
import type { ImageModel, ImageRenderControls } from "@vesper/image-system";
import type { ImageGeneratorRun } from "@/contracts/images/image-generator";
import {
  IMAGE_GENERATOR_LAYERIZE_MODEL,
  type ImageGeneratorLayerizeManifest,
} from "@/contracts/images/image-generator-layerize";
import {
  type ImageGeneratorRunOutput,
  imageGeneratorRunOutputImageIds,
  imageGeneratorRunOutputsOf,
} from "@/contracts/images/image-generator-outputs";
import { imageGeneratorApi, imageUrl } from "@/lib/client/api";
import { useAsyncData } from "@/components/hooks/use-async";
import { usePollWhile } from "@/components/hooks/use-poll-while";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ErrorState } from "@/components/ui/error-state";
import { ImageLightbox } from "@/components/ui/image-lightbox";
import { CollectionImageLightbox } from "@/components/ui/image-lightbox-collection";
import { Skeleton } from "@/components/ui/skeleton";
import { Tag } from "@/components/ui/tag";
import { useToast } from "@/components/ui/toast";
import {
  imageGeneratorFailureExplanation,
  imageGeneratorLayerizeModelLabel,
  imageGeneratorRecoverableHint,
  imageGeneratorRecoverActionLabel,
  imageGeneratorRecoverFailedTitle,
  imageGeneratorRecoveredToast,
  imageGeneratorRoleLabel,
  imageGeneratorStatusChip,
} from "./image-generator-copy";
import type { ImageGeneratorPrefill } from "./image-generator-form";
import { imageModelLabelForSlug } from "@/lib/image-model-option-label";

/**
 * One generator run, whole: exactly what was requested, what was actually sent,
 * what ran, and what came back.
 *
 * The two version ids sit side by side for the lab detail's reason: a requested
 * pin and an executed version that disagree is an unannounced provider-side
 * bump made visible, and a `"hidden"` echo is NOT such a disagreement — it is
 * what Replicate answers for an official model, so it gets an informational
 * line rather than the suspect banner (`providerVersionsDisagree`).
 *
 * The final prompt is shown ONLY when it differs from the authored prompt: the
 * only layer allowed to rewrite it is the model family's own dialect, applied
 * by the adapter the render was compiled against (the image-system model registry,
 * injected app-side), so identical text is the common case and a second copy of
 * it would bury the one time the dialect actually changed something.
 *
 * The attempt inspector (`meta.attempt`) is the developer-facing half —
 * applied and dropped controls, the sent reference roles — kept expandable
 * because it answers "what did the planner decide", which is a different
 * question from the request facts above it.
 *
 * `providerAttempts` is the third question, and only the bench asks it: under a
 * two-phase budget one run may create several predictions, and the single
 * `predictionId` above cannot tell a model that ran and failed from one the
 * queue never let start. Absent on every single-prediction run, which is every
 * run written before bench budgets existed.
 *
 * A run that asked for several images renders a GRID of its outputs instead of
 * the single result tile — one tile per prediction, a failed one showing the
 * code that stopped it. A single-image run keeps the panel it has always had:
 * grid chrome around one picture would be furniture, not information.
 */

const POLL_MS = 3000;

export interface ImageGeneratorRunDetailProps {
  runId: string;
  models: readonly ImageModel[];
  onBack: () => void;
  onDeleted: () => void;
  /** The duplicate hand-off: values for the create form, applied by the caller. Nothing submits here. */
  onDuplicate: (prefill: ImageGeneratorPrefill) => void;
  /** Open another run — the variant lineage's citation of its original. */
  onOpenRun: (runId: string) => void;
}

/**
 * The attempt record's display shape, read leniently: the stored bag is loose
 * on the wire (a newer deploy may write more), so each branch degrades alone
 * and an unparseable record costs only the structured rows — the raw JSON
 * beneath still shows everything.
 */
const attemptViewSchema = z.object({
  seed: z.number().nullable().catch(null).default(null),
  appliedControls: z
    .record(z.string(), z.unknown())
    .catch(() => ({}))
    .default(() => ({})),
  droppedControls: z
    .array(z.object({ control: z.string().catch(""), reason: z.string().catch("") }))
    .catch(() => [])
    .default(() => []),
  sentReferenceRoles: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
});

/**
 * The sanitized effective request's display shape — the provider-facing half of
 * a run, read on the same lenient terms as the attempt record.
 */
const effectiveRequestViewSchema = z.object({
  providerRequest: z.record(z.string(), z.unknown()).optional().catch(undefined),
  providerControls: z
    .record(z.string(), z.unknown())
    .catch(() => ({}))
    .default(() => ({})),
  shape: z
    .object({
      mode: z.string().catch("provider_default"),
      requestedAspect: z.string().nullable().catch(null).default(null),
      field: z.string().nullable().catch(null).default(null),
      value: z.unknown().nullable().catch(null).default(null),
    })
    .catch(() => ({ mode: "provider_default", requestedAspect: null, field: null, value: null }))
    .default(() => ({ mode: "provider_default", requestedAspect: null, field: null, value: null })),
  primaryInputs: z
    .array(
      z.object({
        imageId: z.string().catch(""),
        requestedPosition: z.number().catch(0),
        providerPosition: z.number().nullable().catch(null).default(null),
        providerField: z.string().catch(""),
      }),
    )
    .catch(() => [])
    .default(() => []),
  dedicatedInputs: z
    .array(
      z.object({
        imageId: z.string().catch(""),
        role: z.string().catch(""),
        providerField: z.string().nullable().catch(null).default(null),
      }),
    )
    .catch(() => [])
    .default(() => []),
  postprocess: z
    .object({ cropTarget: z.number().nullable().catch(null).default(null) })
    .catch(() => ({ cropTarget: null }))
    .default(() => ({ cropTarget: null })),
});

/** What actually came back, on the same terms. */
const runResultViewSchema = z.object({
  submission: z.enum(["not_sent", "confirmed", "unknown"]).optional().catch(undefined),
  spent: z.boolean().catch(true).default(true),
  outputDimensions: z
    .object({ width: z.number().catch(0), height: z.number().catch(0) })
    .nullable()
    .catch(null)
    .default(null),
  postprocess: z
    .object({ cropTarget: z.number().nullable().catch(null).default(null) })
    .catch(() => ({ cropTarget: null }))
    .default(() => ({ cropTarget: null })),
});

/**
 * One created prediction's display shape, read on the same lenient terms as the
 * records above: the elements ARE the transport's own attempt records, so a
 * field a newer deploy added must cost nothing and a malformed element must
 * cost only its own line.
 */
const providerAttemptViewSchema = z.object({
  predictionId: z.string().catch(""),
  outcome: z.string().catch(""),
  queuedMs: z.number().nullable().catch(null).default(null),
  renderMs: z.number().nullable().catch(null).default(null),
});

/**
 * How one attempt ended, in English.
 *
 * A Record with a verbatim fallback rather than an exhaustive switch, because
 * the outcome crosses the wire as a loose string: an outcome a newer deploy
 * writes is better shown as its own stable name than mistranslated into one of
 * these — the same rule the failure copy keeps for a code from another
 * vocabulary.
 *
 * The distinction the words have to carry is the one the single prediction id
 * could not: `failed` and `render_timeout` are a model that RAN, while
 * `aborted_before_start` and `startup_timeout` never rendered anything and
 * taught nothing about the model.
 */
const PROVIDER_ATTEMPT_OUTCOMES: Record<string, string> = {
  succeeded: "succeeded",
  failed: "ran and failed",
  canceled: "canceled — from the provider dashboard, or by an operator",
  aborted_before_start: "abandoned in the queue — it never started",
  startup_timeout: "canceled here — it outwaited the startup budget",
  render_timeout: "started, then outran the render budget",
};

/** A recorded span in the units a person reads it in. */
function spanText(ms: number): string {
  if (ms >= 60_000) return `${String(Math.floor(ms / 60_000))}m ${String(Math.round((ms % 60_000) / 1000))}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${String(Math.round(ms))}ms`;
}

/** One labelled fact in the recorded-request grid. */
function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <dt className="text-[11px] tracking-wide text-paper-500 uppercase">{label}</dt>
      <dd className="mt-0.5 text-xs break-words text-paper-300">{value}</dd>
    </div>
  );
}

function instantText(instant: string | null): string {
  if (instant === null) return "—";
  return new Date(instant).toLocaleString();
}

/**
 * Every explicit control the run recorded, in words. Exhaustive over the
 * stored shape so a control set through the API still reads back here.
 */
function controlEntries(controls: ImageRenderControls): string[] {
  const entries: string[] = [];
  if (controls.seed !== undefined) entries.push(`seed ${String(controls.seed)}`);
  if (controls.negativePrompt !== undefined) entries.push(`negative prompt “${controls.negativePrompt}”`);
  if (controls.guidance !== undefined) entries.push(`guidance ${String(controls.guidance)}`);
  if (controls.steps !== undefined) entries.push(`steps ${String(controls.steps)}`);
  if (controls.editStrength !== undefined) entries.push(`edit strength ${String(controls.editStrength)}`);
  if (controls.outputCount !== undefined) entries.push(`output count ${String(controls.outputCount)}`);
  if (controls.coherentSet !== undefined) entries.push(`coherent set ${String(controls.coherentSet)}`);
  if (controls.thinkingMode !== undefined) entries.push(`thinking mode ${String(controls.thinkingMode)}`);
  if (controls.fastMode !== undefined) entries.push(`fast mode ${String(controls.fastMode)}`);
  if (controls.resolution !== undefined) entries.push(`resolution ${controls.resolution}`);
  if (controls.width !== undefined) entries.push(`width ${String(controls.width)}`);
  if (controls.height !== undefined) entries.push(`height ${String(controls.height)}`);
  if (controls.lora !== undefined) {
    entries.push(
      `LoRA ${controls.lora.id}${controls.lora.scale !== undefined ? ` @ ${String(controls.lora.scale)}` : ""}`,
    );
  }
  return entries;
}

/** No tile is mid-recovery — the component's initial state and `recoverOutput`'s steady state between calls. */
const EMPTY_INDEX_SET: ReadonlySet<number> = new Set();

/** The dashed placeholder every absent image renders as. */
const MISSING_IMAGE_TILE =
  "flex aspect-[3/4] w-full items-center justify-center rounded-card border border-dashed border-ink-600 px-2 text-center text-[11px] text-paper-600";

/**
 * One recorded image, shown whole and enlargeable. A run outlives the assets
 * it cites — deleting an input image leaves the record intact — so a tile
 * whose asset is gone says so beside the id instead of rendering broken.
 */
function RecordedImage({
  imageId,
  label,
  lazy = false,
  onEnlarge,
}: {
  imageId: string;
  label: string;
  lazy?: boolean;
  onEnlarge: (imageId: string) => void;
}) {
  const [missingId, setMissingId] = useState<string | null>(null);
  // Render-adjust: a different id is a different question, so re-ask it.
  if (missingId !== null && missingId !== imageId) setMissingId(null);
  const gone = missingId === imageId;
  if (gone) {
    return <div className={MISSING_IMAGE_TILE}>this image no longer exists</div>;
  }
  return (
    <button
      type="button"
      aria-label={`Enlarge ${label}`}
      className="block w-full cursor-pointer overflow-hidden rounded-card border border-ink-600"
      onClick={() => onEnlarge(imageId)}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- local asset route; an input must be judged whole */}
      <img
        alt={label}
        src={imageUrl(imageId)}
        loading={lazy ? "lazy" : undefined}
        className="aspect-[3/4] w-full bg-ink-950 object-contain"
        onError={() => setMissingId(imageId)}
      />
    </button>
  );
}

const DOWNLOAD_CLASS = "touch-target inline-flex h-7 items-center rounded-md px-2.5 text-xs text-paper-300 hover:bg-ink-800 hover:text-paper-100";

function LayerizeFile({
  imageId,
  label,
  onEnlarge,
}: {
  imageId: string;
  label: string;
  onEnlarge: (imageId: string) => void;
}) {
  return (
    <>
      <RecordedImage imageId={imageId} label={label} onEnlarge={onEnlarge} lazy />
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <h3 className="min-w-0 flex-1 text-xs break-words text-paper-300">{label}</h3>
        <a href={imageUrl(imageId)} download className={DOWNLOAD_CLASS} aria-label={`Download ${label}`}>
          Download
        </a>
      </div>
    </>
  );
}

function LayerizeResults({
  runId,
  manifest,
  live,
  onEnlarge,
}: {
  runId: string;
  manifest: ImageGeneratorLayerizeManifest | null;
  live: boolean;
  onEnlarge: (imageId: string) => void;
}) {
  return (
    <section className="flex flex-col gap-3 sm:col-span-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="prose-display text-lg">Layerize results</h2>
        {manifest !== null ? (
          <a href={imageGeneratorApi.runs.layerizeManifestUrl(runId)} download className={DOWNLOAD_CLASS}>
            Download manifest (JSON)
          </a>
        ) : null}
      </div>
      {manifest === null ? (
        <p role="status" className="text-sm text-paper-400">
          {live ? "Waiting for the base image and layers…" : "No layer set is available."}
        </p>
      ) : (
        <>
          <p className="text-xs text-paper-400">
            {`Canvas ${String(manifest.canvas.width)} × ${String(manifest.canvas.height)} px`}
          </p>
          <ol className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            <li className="flex min-w-0 flex-col gap-1">
              <LayerizeFile imageId={manifest.baseImageId} label="Base image" onEnlarge={onEnlarge} />
            </li>
            {manifest.layers.map((layer) => (
              <li key={layer.imageId} className="flex min-w-0 flex-col gap-1">
                <LayerizeFile
                  imageId={layer.imageId}
                  label={`Layer ${String(layer.order)}${layer.name ? ` · ${layer.name}` : ""}`}
                  onEnlarge={onEnlarge}
                />
                {layer.description ? <p className="text-xs break-words text-paper-400">{layer.description}</p> : null}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

/**
 * The tile a failed pass shows when its paid Civitai render can still be
 * fetched again with no new charge (`output.recoverable`, server-computed).
 * One shape for both the multi-output grid's failed tile and a one-image
 * run's own result area, so the offer reads the same wherever it appears.
 */
function RecoverableOutputTile({ busy, onRecover }: { busy: boolean; onRecover: () => void }) {
  return (
    <div className="flex aspect-[3/4] w-full flex-col items-center justify-center gap-2 rounded-card border border-dashed border-ink-600 p-3 text-center">
      <p className="text-[11px] text-paper-500">{imageGeneratorRecoverableHint}</p>
      <Button size="sm" variant="primary" busy={busy} onClick={onRecover}>
        {imageGeneratorRecoverActionLabel}
      </Button>
    </div>
  );
}

export function ImageGeneratorRunDetail({ runId, models, onBack, onDeleted, onDuplicate, onOpenRun }: ImageGeneratorRunDetailProps) {
  const toast = useToast();
  const detail = useAsyncData(() => imageGeneratorApi.runs.detail(runId), [runId]);
  const [confirmRemoval, setConfirmRemoval] = useState<"delete" | "discard" | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [retryingWiroCleanup, setRetryingWiroCleanup] = useState(false);
  const [enlarged, setEnlarged] = useState<string | null>(null);
  // Several tiles may recover at once; only the recovering tile itself waits,
  // tracked by the output's own 1-based `index` rather than a single flag.
  const [recoveringIndexes, setRecoveringIndexes] = useState<ReadonlySet<number>>(EMPTY_INDEX_SET);

  const run: ImageGeneratorRun | null = detail.data?.run ?? null;
  const live = run !== null && (run.status === "pending" || run.status === "running");
  usePollWhile(live, () => detail.reload({ silent: true }), POLL_MS);

  const remove = async () => {
    if (confirmRemoval === null) return;
    const discarding = confirmRemoval === "discard";
    setDeleting(true);
    const result = discarding
      ? await imageGeneratorApi.runs.discardFailedRun(runId)
      : await imageGeneratorApi.runs.remove(runId);
    setDeleting(false);
    setConfirmRemoval(null);
    if (!result.ok) {
      toast.push({
        title: discarding ? "Discard failed" : "Delete failed",
        description: result.error.message,
        tone: "error",
      });
      if (discarding && result.error.status === 404) onBack();
      return;
    }
    toast.push({ title: discarding ? "Run discarded" : "Run deleted", tone: "success" });
    onDeleted();
  };

  if (detail.error && run === null) {
    return (
      <div>
        <BackButton onBack={onBack} />
        <ErrorState error={detail.error} onRetry={() => detail.reload()} />
      </div>
    );
  }
  if (run === null) {
    return (
      <div>
        <BackButton onBack={onBack} />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }

  const chip = imageGeneratorStatusChip(run.status);
  const settled = run.status === "succeeded" || run.status === "failed";
  const wiroCleanup = run.wiroCleanup;
  const canDiscard = run.status === "failed" && (wiroCleanup?.held ?? 0) > 0;
  const wiroRunRetained = wiroCleanup !== undefined && (
    run.status === "running" || wiroCleanup.pending > 0 || wiroCleanup.held > 0
  );
  const versionsDisagree = providerVersionsDisagree(run.requestedVersionId, run.executedVersionId);
  const versionUndisclosed = run.requestedVersionId !== null && isUndisclosedProviderVersion(run.executedVersionId);
  const controls = controlEntries(run.controls);
  const advanced = Object.entries(run.providerInputs);
  const attemptView = run.attempt === null ? null : attemptViewSchema.safeParse(run.attempt);
  const effectiveView =
    run.effectiveRequest === null ? null : effectiveRequestViewSchema.safeParse(run.effectiveRequest);
  const resultView = run.result === null ? null : runResultViewSchema.safeParse(run.result);
  const submission = resultView?.data?.submission;
  const hasSentEvidence = submission === "confirmed" || (submission === undefined && run.predictionId !== null);
  const effectiveFields = effectiveView?.data?.providerRequest ?? effectiveView?.data?.providerControls ?? {};
  // Element by element, so one unreadable record costs its own line rather than
  // the whole list — the same reading every other stored bag on this page gets.
  const providerAttempts = (run.providerAttempts ?? []).flatMap((entry) => {
    const parsed = providerAttemptViewSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  // A run that asked for several images recorded one entry per prediction. One
  // entry — or none, which is every run written before the count existed — is a
  // single-image run, and it keeps exactly the panel it has always had.
  const isLayerize = run.modelSlug === IMAGE_GENERATOR_LAYERIZE_MODEL;
  const layerizeFailureDetail = isLayerize && (
    run.failureCode?.startsWith("image_generator.layerize_") ||
    run.failureCode === "image_generator.output_store_failed"
  ) ? run.error : null;
  const modelLabel = isLayerize
    ? imageGeneratorLayerizeModelLabel
    : imageModelLabelForSlug(run.modelSlug, models);
  const manifest = run.layerize?.manifest ?? null;
  const outputs: ImageGeneratorRunOutput[] = isLayerize ? [] : imageGeneratorRunOutputsOf(run);
  const storedOutputIds = manifest
    ? [manifest.baseImageId, ...manifest.layers.map((layer) => layer.imageId)]
    : imageGeneratorRunOutputImageIds(outputs);
  // A single-image run's own result area reads this one entry rather than the
  // grid; absent on every run written before `meta.outputs` existed.
  const soleOutput = outputs.length === 1 ? outputs[0] : undefined;
  const resultIds = storedOutputIds.length > 0 ? storedOutputIds : run.resultImageId ? [run.resultImageId] : [];
  const promptTransformed = run.finalPrompt !== null && run.finalPrompt !== run.prompt;

  /**
   * Recover one failed pass's paid Civitai render with no new prediction;
   * free. The server decides eligibility — this only shows its answer. A
   * refusal's toast carries the server's own message, naming what happened
   * (busy, expired, unavailable, …) exactly as the reference-view recover
   * flow's toast does.
   */
  const recoverOutput = async (index: number) => {
    setRecoveringIndexes((prev) => new Set(prev).add(index));
    const result = await imageGeneratorApi.runs.recoverOutput(run.id, index);
    setRecoveringIndexes((prev) => {
      const next = new Set(prev);
      next.delete(index);
      return next;
    });
    if (!result.ok) {
      toast.push({ title: imageGeneratorRecoverFailedTitle, description: result.error.message, tone: "error" });
      // The offer is gone for good: refetch so the tile drops the action
      // rather than offering a recovery that will only refuse again.
      if (result.error.code === "expired") detail.reload({ silent: true });
      return;
    }
    detail.reload({ silent: true });
    toast.push(imageGeneratorRecoveredToast);
  };

  const retryCleanup = async () => {
    setRetryingWiroCleanup(true);
    const result = await imageGeneratorApi.runs.retryWiroCleanup(run.id);
    setRetryingWiroCleanup(false);
    if (!result.ok || (result.data.run.wiroCleanup?.pending ?? 0) > 0) {
      toast.push({ title: "Wiro file cleanup is still pending", tone: "error" });
    } else {
      toast.push({ title: "Wiro confirmed file deletion", tone: "success" });
    }
    detail.reload({ silent: true });
  };

  const duplicate = () => {
    toast.push({
      title: "Form pre-filled",
      description: "Review the duplicated request and run it yourself — nothing was submitted.",
      tone: "success",
    });
    onDuplicate({
      modelSlug: run.modelSlug,
      requestedVersionId: run.requestedVersionId,
      prompt: run.prompt,
      inputs: run.inputs,
      controls: run.controls,
      providerInputs: run.providerInputs,
      sourceRunId: run.id,
    });
  };

  // The id leaves the page exactly as stored — bare, nothing to hand-trim out
  // of a paste (the lab detail's rule).
  const copyId = () => {
    void navigator.clipboard
      .writeText(run.id)
      .then(() => toast.push({ title: "Run id copied", tone: "success" }))
      .catch(() =>
        toast.push({
          title: "Couldn’t copy that id",
          description: "The browser refused clipboard access — select it in the header instead.",
          tone: "error",
        }),
      );
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <BackButton onBack={onBack} />
        <div className="flex items-center gap-2">
          {settled && !isLayerize ? <Button size="sm" onClick={duplicate}>Duplicate</Button> : null}
          {canDiscard ? (
            <Button size="sm" variant="quiet" onClick={() => setConfirmRemoval("discard")}>
              Discard failed run
            </Button>
          ) : (
            <Button size="sm" variant="quiet" disabled={wiroRunRetained} onClick={() => setConfirmRemoval("delete")}>
              Delete run
            </Button>
          )}
        </div>
      </div>

      <header className="mb-5">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="prose-display text-xl">
            {modelLabel}
          </h1>
          <Tag tone={chip.tone}>{chip.label}</Tag>
          {run.sourceRunId !== null ? <Tag>variant</Tag> : null}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-paper-500">
          <span>id</span>
          <code className="break-all">{run.id}</code>
          <Button size="sm" variant="quiet" onClick={copyId} aria-label="Copy run id">
            Copy
          </Button>
        </div>
        <p className="mt-1 text-[11px] text-paper-500">
          created {instantText(run.createdAt)} · started {instantText(run.startedAt)} · finished{" "}
          {instantText(run.finishedAt)}
        </p>
        {settled && wiroCleanup ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-paper-300">
            {wiroCleanup.pending > 0 ? (
              <>
                <span>
                  Wiro file deletion is pending.
                  {storedOutputIds.length > 0 || run.resultImageId !== null ? " Saved images are available below." : null}
                </span>
                <Button size="sm" busy={retryingWiroCleanup} onClick={() => void retryCleanup()}>
                  Retry Wiro cleanup
                </Button>
              </>
            ) : null}
            {wiroCleanup.held > 0 ? (
              <span>Vesper kept the Wiro task files for outputs it could not import.</span>
            ) : null}
            {wiroCleanup.pending === 0 && wiroCleanup.held === 0 && run.status === "succeeded" ? (
              <span>Wiro confirmed file deletion.</span>
            ) : null}
          </div>
        ) : null}
      </header>

      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        {isLayerize ? (
          <LayerizeResults runId={run.id} manifest={manifest} live={live} onEnlarge={setEnlarged} />
        ) : outputs.length > 1 ? (
          <figure className="flex flex-col gap-1 sm:col-span-3">
            <figcaption className="text-[11px] tracking-wide text-paper-500 uppercase">
              {`Results (${String(storedOutputIds.length)} of ${String(outputs.length)})`}
            </figcaption>
            <ol className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {outputs.map((output) => (
                <li key={`output-${String(output.index)}`} className="flex flex-col gap-1">
                  {output.imageId !== null ? (
                    <RecordedImage
                      imageId={output.imageId}
                      label={`Image ${String(output.index)}`}
                      onEnlarge={setEnlarged}
                    />
                  ) : output.recoverable ? (
                    <RecoverableOutputTile
                      busy={recoveringIndexes.has(output.index)}
                      onRecover={() => void recoverOutput(output.index)}
                    />
                  ) : (
                    // The CODE in the tile, the sentence behind it on hover: a
                    // failure explanation is a paragraph, and four of them in a
                    // grid would bury the images that did render.
                    <div
                      className={MISSING_IMAGE_TILE}
                      title={
                        output.failureCode === null
                          ? undefined
                          : imageGeneratorFailureExplanation(output.failureCode)
                      }
                    >
                      {output.failureCode === null ? (
                        "this image never rendered"
                      ) : (
                        <code className="break-all">{output.failureCode}</code>
                      )}
                    </div>
                  )}
                  <p className="text-[11px] text-paper-500">
                    {`Image ${String(output.index)}`}
                    {output.submission === "unknown" ? " · Submission unconfirmed" : null}
                    {output.submission === "not_sent" ? " · No prediction created" : null}
                  </p>
                </li>
              ))}
            </ol>
            <figcaption className="text-xs text-paper-500">
              Each tile records one pass through the same prepared request.
            </figcaption>
          </figure>
        ) : (
          <figure className="flex flex-col gap-1 sm:col-span-1">
            <figcaption className="text-[11px] tracking-wide text-paper-500 uppercase">Result</figcaption>
            {run.resultImageId !== null ? (
              <RecordedImage imageId={run.resultImageId} label="Run result" onEnlarge={setEnlarged} />
            ) : live ? (
              <Skeleton className="aspect-[3/4] w-full rounded-card" />
            ) : soleOutput !== undefined && soleOutput.recoverable ? (
              <RecoverableOutputTile
                busy={recoveringIndexes.has(soleOutput.index)}
                onRecover={() => void recoverOutput(soleOutput.index)}
              />
            ) : (
              <div className={MISSING_IMAGE_TILE}>
                {submission === "unknown" ? "Submission unconfirmed" : run.status === "failed" ? "No image was saved" : "No result yet"}
              </div>
            )}
          </figure>
        )}
      </div>

      {run.sourceRunId !== null ? (
        <section className="mb-6 rounded-card border border-ink-600 bg-ink-850 p-4">
          <h2 className="text-xs font-medium tracking-wide text-paper-400 uppercase">Variant of</h2>
          <p className="mt-1 text-sm text-paper-400">
            This run was duplicated from another and changed something — read the two side by side.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <code className="text-[11px] break-all text-paper-500">{run.sourceRunId}</code>
            <Button
              size="sm"
              onClick={() => {
                if (run.sourceRunId !== null) onOpenRun(run.sourceRunId);
              }}
            >
              Open original run
            </Button>
          </div>
        </section>
      ) : null}

      {run.failureCode !== null ? (
        <section className="mb-6 rounded-card border border-danger-500/40 bg-ink-850 p-4">
          <h2 className="text-xs font-medium tracking-wide text-danger-300 uppercase">Failure</h2>
          <p className="mt-1 text-sm text-paper-300">
            {layerizeFailureDetail ?? imageGeneratorFailureExplanation(run.failureCode)}
          </p>
          <p className="mt-1 text-[11px] text-paper-600">
            code <code className="break-all">{run.failureCode}</code>
            {run.error !== null && layerizeFailureDetail === null ? (
              <>
                {" · detail "}
                <code className="break-all">{run.error}</code>
              </>
            ) : null}
          </p>
        </section>
      ) : null}

      <section className="mb-6 rounded-card border border-ink-600 bg-ink-850 p-4">
        <h2 className="text-xs font-medium tracking-wide text-paper-400 uppercase">Recorded request</h2>
        <dl className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Fact label="Model" value={modelLabel} />
          <Fact label="Endpoint" value={<code className="break-all">{run.modelSlug}</code>} />
          <Fact
            label="Requested version"
            value={
              <>
                <code className="break-all">{run.requestedVersionId ?? "—"}</code>
                {run.versionPolicy === "captured" ? " — replayed from the source run" : ""}
              </>
            }
          />
          <Fact label="Executed version" value={<code className="break-all">{run.executedVersionId ?? "—"}</code>} />
          {/* Named on a fan-out, because this column describes ONE pass and the
              page is showing several images. Without the qualifier an operator
              reading a grid would attach this id to whichever tile they were
              looking at. */}
          <Fact
            label="Prediction"
            value={
              <>
                <code className="break-all">{run.predictionId ?? "—"}</code>
                {outputs.length > 1 ? " — the pass that stored the first image" : ""}
              </>
            }
          />
          {isLayerize ? (
            <Fact label="Maximum output files" value={run.layerize?.maxOutputs ?? "—"} />
          ) : (
            <Fact
              label="Explicit controls"
              value={controls.length > 0 ? controls.join(" · ") : "— none; the model’s own defaults ruled"}
            />
          )}
          <Fact
            label="Advanced model inputs"
            value={
              advanced.length > 0
                ? advanced.map(([field, value]) => `${field} = ${String(value)}`).join(" · ")
                : "— none sent"
            }
          />
        </dl>
        {versionsDisagree ? (
          <p className="mt-3 text-xs text-danger-300">
            The provider ran a different version than this run pinned. Treat anything concluded from it as suspect
            until the pin is re-resolved.
          </p>
        ) : versionUndisclosed ? (
          <p className="mt-3 text-xs text-paper-500">
            The provider does not disclose which version ran; the requested pin was validated when the prediction was
            created.
          </p>
        ) : null}

        {providerAttempts.length > 0 ? (
          <div className="mt-4">
            <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
              Provider attempts ({providerAttempts.length})
            </h3>
            <ol className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
              {providerAttempts.map((attempt, index) => (
                <li key={`${String(index)}-${attempt.predictionId}`}>
                  <span className="text-paper-500">{`#${String(index + 1)} —`}</span>{" "}
                  {PROVIDER_ATTEMPT_OUTCOMES[attempt.outcome] ?? attempt.outcome}
                  {attempt.queuedMs === null ? "" : ` · queued ${spanText(attempt.queuedMs)}`}
                  {attempt.renderMs === null ? "" : ` · rendered ${spanText(attempt.renderMs)}`}{" "}
                  <code className="break-all">{attempt.predictionId}</code>
                </li>
              ))}
            </ol>
            <p className="mt-1 text-xs text-paper-500">
              {"Every prediction this run created, oldest first — recorded when it executed under the bench's "}
              {"two-phase budget. "}
              {outputs.length > 1
                ? "The Prediction above is not the last of them: it names the pass the Result, Executed version and timings all describe — the first image this run stored."
                : "The Prediction above is the last of them."}
            </p>
          </div>
        ) : null}

        <div className="mt-4">
          <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
            {isLayerize ? "Source image" : `Ordered inputs (${String(run.inputs.primary.length + run.inputs.dedicated.length)})`}
          </h3>
          {run.inputs.primary.length === 0 && run.inputs.dedicated.length === 0 ? (
            <p className="mt-1 text-xs text-paper-500">{isLayerize ? "No source image was recorded." : "None — a prompt-only run."}</p>
          ) : (
            <ol className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {run.inputs.primary.map((input, index) => {
                const slot = isLayerize ? "Layerize source image" : `Image ${String(index + 1)}`;
                return (
                  <li key={`primary-${String(index)}`} className="flex flex-col gap-1">
                    <RecordedImage imageId={input.imageId} label={slot} onEnlarge={setEnlarged} />
                    <p className="text-[11px] text-paper-300">
                      <span className="text-paper-500">{slot}</span>
                      {isLayerize ? null : " — plain reference"}
                      {input.purpose !== undefined
                        ? ` · recorded purpose: ${imageGeneratorRoleLabel(input.purpose)}`
                        : ""}
                    </p>
                    <code className="text-[10px] break-all text-paper-500">{input.imageId}</code>
                  </li>
                );
              })}
              {run.inputs.dedicated.map((input) => {
                const label = `${imageGeneratorRoleLabel(input.role)} (dedicated input)`;
                return (
                  <li key={`dedicated-${input.role}`} className="flex flex-col gap-1">
                    <RecordedImage imageId={input.imageId} label={label} onEnlarge={setEnlarged} />
                    <p className="text-[11px] text-paper-300">
                      <span className="text-paper-500">{imageGeneratorRoleLabel(input.role)}</span>
                      {" — dedicated structural input"}
                    </p>
                    <code className="text-[10px] break-all text-paper-500">{input.imageId}</code>
                  </li>
                );
              })}
            </ol>
          )}
          {!isLayerize && run.inputs.primary.length > 0 ? (
            <p className="mt-2 text-xs text-paper-500">
              {"Primary references are sent under the neutral reference role in this order; a recorded purpose is "}
              {"provenance only and never changed the request."}
            </p>
          ) : null}
        </div>
      </section>

      <section className="mb-6 flex flex-col gap-3">
        <div>
          <h2 className="text-xs font-medium tracking-wide text-paper-400 uppercase">Prompt (as written)</h2>
          <p className="mt-1 rounded-card border border-ink-600 bg-ink-950/40 px-3 py-2 text-sm whitespace-pre-wrap text-paper-300">
            {isLayerize && run.prompt === "" ? "No prompt provided" : run.prompt}
          </p>
        </div>
        {promptTransformed ? (
          <div>
            <h2 className="text-xs font-medium tracking-wide text-paper-400 uppercase">Prepared prompt</h2>
            <p className="mt-1 rounded-card border border-ink-600 bg-ink-950/40 px-3 py-2 text-sm whitespace-pre-wrap text-paper-300">
              {run.finalPrompt}
            </p>
            <p className="mt-1 text-[11px] text-paper-500">
              The model adapter prepared this text before submission.
            </p>
          </div>
        ) : run.finalPrompt !== null ? (
          <p className="text-[11px] text-paper-500">The prepared prompt matches the authored text.</p>
        ) : null}
      </section>

      {effectiveView !== null && effectiveView.success ? (
        <details className="mb-6 rounded-card border border-ink-600 bg-ink-850 p-4">
          <summary className="cursor-pointer text-xs font-medium tracking-wide text-paper-400 uppercase">
            Effective request
          </summary>
          <p className="mt-2 text-xs text-paper-500">
            The preview records the provider fields, requested shape, and planned reference slots before submission.
            The result below shows any submission evidence.
          </p>
          <div className="mt-3 flex flex-col gap-3">
            <div>
              <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">Shape</h3>
              <p className="mt-1 text-xs text-paper-300">
                {effectiveView.data.shape.field === null || effectiveView.data.shape.value === null
                  ? "The preview omits a provider shape field."
                  : `${effectiveView.data.shape.field} = ${JSON.stringify(effectiveView.data.shape.value)}`}
                {effectiveView.data.postprocess.cropTarget === null
                  ? " No crop was planned."
                  : ` A crop to ${String(effectiveView.data.postprocess.cropTarget)} was planned; the result below says what happened.`}
              </p>
            </div>
            <div>
              <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
                Provider fields ({Object.keys(effectiveFields).length})
              </h3>
              {Object.keys(effectiveFields).length === 0 ? (
                <p className="mt-1 text-xs text-paper-500">
                  No provider fields were recorded.
                </p>
              ) : (
                <ul className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                  {Object.entries(effectiveFields).map(([field, value]) => (
                    <li key={field}>
                      <span className="text-paper-500">{field}</span> — <code>{JSON.stringify(value)}</code>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {effectiveView.data.primaryInputs.length > 0 ? (
              <div>
                <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">Primary images</h3>
                <ol className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                  {effectiveView.data.primaryInputs.map((input) => (
                    <li key={`${input.imageId}-${String(input.requestedPosition)}`}>
                      <span className="text-paper-500">{`#${String(input.requestedPosition)} →`}</span>{" "}
                      {input.providerPosition === null
                        ? "unassigned"
                        : `${input.providerField}[${String(input.providerPosition)}]`}{" "}
                      <code className="break-all">{input.imageId}</code>
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}
            {effectiveView.data.dedicatedInputs.length > 0 ? (
              <div>
                <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">Structural images</h3>
                <ul className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                  {effectiveView.data.dedicatedInputs.map((input) => (
                    <li key={`${input.role}-${input.imageId}`}>
                      <span className="text-paper-500">{input.role} →</span> {input.providerField ?? "unbound"}{" "}
                      <code className="break-all">{input.imageId}</code>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {resultView !== null && resultView.success ? (
              <div>
                <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
                  {outputs.length > 1 ? "Representative result" : "Result"}
                </h3>
                <p className="mt-1 text-xs text-paper-300">
                  {resultView.data.submission === "unknown"
                    ? "The provider did not confirm submission."
                    : resultView.data.submission === "not_sent" || !resultView.data.spent
                      ? "No prediction was created."
                      : resultView.data.outputDimensions === null
                        ? "No output dimensions were recorded."
                        : `Returned ${String(resultView.data.outputDimensions.width)}×${String(resultView.data.outputDimensions.height)}.`}
                  {resultView.data.outputDimensions !== null && resultView.data.postprocess.cropTarget !== null
                    ? ` Vesper cropped it to ${String(resultView.data.postprocess.cropTarget)}.`
                    : ""}
                </p>
              </div>
            ) : null}
          </div>
          <pre className="mt-3 overflow-x-auto rounded-card border border-ink-700 bg-ink-950/60 p-2 text-[11px] text-paper-300">
            {JSON.stringify({ effectiveRequest: run.effectiveRequest, result: run.result }, null, 2)}
          </pre>
        </details>
      ) : null}

      {run.attempt !== null ? (
        <details className="mb-6 rounded-card border border-ink-600 bg-ink-850 p-4">
          <summary className="cursor-pointer text-xs font-medium tracking-wide text-paper-400 uppercase">
            Attempt inspector
          </summary>
          <p className="mt-2 text-xs text-paper-500">
            Controls and reference roles recorded for this attempt, including any controls the planner dropped.
          </p>
          {attemptView !== null && attemptView.success ? (
            <div className="mt-3 flex flex-col gap-3">
              <div>
                <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
                  Applied controls ({Object.keys(attemptView.data.appliedControls).length})
                </h3>
                {Object.keys(attemptView.data.appliedControls).length === 0 ? (
                  <p className="mt-1 text-xs text-paper-500">None reached the payload.</p>
                ) : (
                  <ul className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                    {Object.entries(attemptView.data.appliedControls).map(([control, value]) => (
                      <li key={control}>
                        <span className="text-paper-500">{control}</span> — <code>{JSON.stringify(value)}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {attemptView.data.droppedControls.length > 0 ? (
                <div>
                  <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
                    Dropped controls ({attemptView.data.droppedControls.length})
                  </h3>
                  <ul className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                    {attemptView.data.droppedControls.map((drop, index) => (
                      <li key={`${String(index)}-${drop.control}`}>
                        <span className="text-paper-500">{drop.control}</span> — {drop.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {hasSentEvidence ? (
                <div>
                  <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
                    Sent reference roles ({attemptView.data.sentReferenceRoles.length})
                  </h3>
                  {attemptView.data.sentReferenceRoles.length === 0 ? (
                    <p className="mt-1 text-xs text-paper-500">None — a prompt-only payload.</p>
                  ) : (
                    <ol className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                      {attemptView.data.sentReferenceRoles.map((role, index) => (
                        <li key={`${String(index)}-${role}`}>
                          <span className="text-paper-500">Image {index + 1} —</span> {role}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              ) : null}
              {attemptView.data.seed !== null ? (
                <p className="text-xs text-paper-500">{`Resolved seed ${String(attemptView.data.seed)}.`}</p>
              ) : null}
            </div>
          ) : null}
          <pre className="mt-3 overflow-x-auto rounded-card border border-ink-700 bg-ink-950/60 p-2 text-[11px] text-paper-300">
            {JSON.stringify(run.attempt, null, 2)}
          </pre>
        </details>
      ) : null}

      <ConfirmDialog
        open={confirmRemoval !== null}
        onClose={() => setConfirmRemoval(null)}
        onConfirm={() => void remove()}
        title={confirmRemoval === "discard" ? "Discard this failed run?" : "Delete this run?"}
        confirmLabel={confirmRemoval === "discard" ? "Discard failed run" : "Delete"}
        busy={deleting}
      >
        {confirmRemoval === "discard"
          ? "This deletes remaining input and output files on Wiro. Once Wiro confirms cleanup for every task, the run is removed from history. Vesper keeps local images."
          : isLayerize && storedOutputIds.length === 0 && run.resultImageId === null
            ? "This removes the run record."
            : storedOutputIds.length > 1
              ? `The record and the ${String(storedOutputIds.length)} hidden images it rendered are removed. Input images are not touched.`
              : "The record and the hidden image it rendered are removed. Input images are not touched."}
      </ConfirmDialog>

      {/* Inputs open alone: they do not inherit the prompt or the output collection. */}
      {enlarged !== null && resultIds.includes(enlarged) ? (
        <CollectionImageLightbox
          key={run.id}
          activeId={enlarged}
          images={resultIds.map((id) => ({ id, alt: "Generator run result", prompt: run.finalPrompt ?? run.prompt }))}
          onSelect={setEnlarged}
          onClose={() => setEnlarged(null)}
        />
      ) : (
        <ImageLightbox imageId={enlarged} alt="Generator run input" onClose={() => setEnlarged(null)} />
      )}
    </div>
  );
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <Button size="sm" variant="quiet" onClick={onBack}>
      ← All runs
    </Button>
  );
}
