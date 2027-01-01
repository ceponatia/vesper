"use client";

import { useState } from "react";
import type { ImageModel } from "@vesper/image-system";
import type { ImageGeneratorRun } from "@/contracts/images/image-generator";
import { IMAGE_GENERATOR_LAYERIZE_MODEL } from "@/contracts/images/image-generator-layerize";
import {
  type ImageGeneratorRunOutput,
  imageGeneratorRunOutputImageIds,
  imageGeneratorRunOutputsOf,
} from "@/contracts/images/image-generator-outputs";
import { imageGeneratorApi } from "@/lib/client/api";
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
  imageGeneratorRecoverFailedTitle,
  imageGeneratorRecoveredToast,
  imageGeneratorStatusChip,
} from "./image-generator-copy";
import { ImageGeneratorEffectiveEvidence } from "./image-generator-effective-evidence";
import type { ImageGeneratorPrefill } from "./image-generator-form";
import { ImageGeneratorRecordedRequest } from "./image-generator-recorded-request";
import { LayerizeResults, MISSING_IMAGE_TILE, RecordedImage, RecoverableOutputTile } from "./image-generator-run-assets";
import { runResultViewSchema } from "./image-generator-run-evidence-schemas";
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

function instantText(instant: string | null): string {
  if (instant === null) return "—";
  return new Date(instant).toLocaleString();
}

/** No tile is mid-recovery — the component's initial state and `recoverOutput`'s steady state between calls. */
const EMPTY_INDEX_SET: ReadonlySet<number> = new Set();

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

  // The single-output placeholder and the effective evidence panel both read the
  // same provider submission result, including the tolerant fallback.
  const resultView = run.result === null ? null : runResultViewSchema.safeParse(run.result);
  const submission = resultView?.data?.submission;
  const chip = imageGeneratorStatusChip(run.status);
  const settled = run.status === "succeeded" || run.status === "failed";
  const wiroCleanup = run.wiroCleanup;
  const canDiscard = run.status === "failed" && (wiroCleanup?.held ?? 0) > 0;
  const wiroRunRetained = wiroCleanup !== undefined && (
    run.status === "running" || wiroCleanup.pending > 0 || wiroCleanup.held > 0
  );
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

      <ImageGeneratorRecordedRequest
        run={run}
        modelLabel={modelLabel}
        isLayerize={isLayerize}
        multipleOutputs={outputs.length > 1}
        onEnlarge={setEnlarged}
      />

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

      <ImageGeneratorEffectiveEvidence run={run} multipleOutputs={outputs.length > 1} resultView={resultView} />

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
