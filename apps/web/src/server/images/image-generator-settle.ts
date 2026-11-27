import { and, eq } from "drizzle-orm";
import { imageFailureHealthOutcome } from "@vesper/image-core";
import type { ImageRunReport } from "@vesper/image-system";
import type { PreparedImageRender } from "@vesper/image-system/server";
import { imageModelProvider } from "@vesper/image-models";
import { type ImageGeneratorFailureCode, imageGeneratorDiagnosticCode } from "@/contracts/images/image-generator";
import type { ImageGeneratorRunOutput } from "@/contracts/images/image-generator-outputs";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { classifyImageFailure } from "../ai";
import { db, imageGeneratorRuns } from "../db";
import { createImageAsset, saveImageBuffer } from "./asset-storage";
import { deleteOwnedImage, deleteOwnedImages } from "./asset-deletion";
import { runGeneratorImage } from "./image-generator-render";
import { recordWiroTask, retryWiroGeneratorCleanup } from "./image-generator-wiro-cleanup";
import {
  mergeWiroRunMeta,
  IMAGE_GENERATOR_RUN_THREW,
  type ImageGeneratorRunPayload,
  type ImageGeneratorRunRow,
  settleGeneratorRunFailed,
} from "./image-generator-store";
import type { RenderImageIntentResult } from "./render-intent";

/**
 * One pass's output record, with every field that is not this pass's own
 * reason to exist defaulted to its ordinary "nothing happened here yet"
 * value — `undeliveredOutputId` aside, which is the one field a provider
 * failure can fill. A later recovery (`image-generator-recovery.ts`) is the
 * only writer of `recoveryUnavailableAt`/`recoveredAt`/`recoverable`; the
 * settle path that first records a pass never has anything to say about them.
 */
function freshOutput(
  index: number,
  imageId: string | null,
  failureCode: string | null,
  predictionId: string | null,
  submission: SubmissionState,
  undeliveredOutputId: string | null = null,
): ImageGeneratorRunOutput {
  return {
    index,
    imageId,
    failureCode,
    predictionId,
    submission,
    undeliveredOutputId,
    recoveryUnavailableAt: null,
    recoveredAt: null,
    recoverable: false,
  };
}

type SubmissionState = ImageRunReport["submission"]["state"];
type GeneratorPass = RenderImageIntentResult & { submission: SubmissionState };

function safeProviderMessage(message: string): string {
  return message.replaceAll("\\/", "/").replace(/(?:https?:\/\/|data:)[^\s<>"']+/gi, "[provider address redacted]");
}

/** Everything the render step needs that the row cannot say for itself. */
export interface GeneratorFanOut {
  prepared: PreparedImageRender;
  /** How many predictions to run — one per image the operator asked for. */
  imageCount: number;
}

/**
 * The strict arm's refusal, decided from the request before any prediction
 * existed — never a provider failure, so it must never settle as one.
 */
function strictRenderRefusal(
  rendered: RenderImageIntentResult,
  slug: string,
): { code: ImageGeneratorFailureCode; message: string; result: Record<string, unknown> } | null {
  if (rendered.unsentReferences && rendered.unsentReferences.length > 0) {
    return {
      code: "capacity_exceeded",
      message: rendered.error ?? `${slug} cannot carry every selected reference`,
      result: { spent: false, unsentReferences: rendered.unsentReferences },
    };
  }
  if (rendered.providerInputViolations && rendered.providerInputViolations.length > 0) {
    return {
      code: "provider_input_rejected",
      message: rendered.error ?? `${slug} would reject this request`,
      result: { spent: false, providerInputViolations: rendered.providerInputViolations },
    };
  }
  return null;
}

/**
 * Render the run's images and settle against what came back.
 *
 * ONE compiled plan, N predictions, run one after another. Every registered
 * model returns exactly one image per prediction, so the only honest way to ask
 * for several is to ask several times — and the loop is deliberately sequential:
 * the bench's two-phase budget is built to wait out a cold queue, and four
 * simultaneous startup timeouts would read as an upstream in trouble when they
 * are one bench asking for four pictures.
 *
 * The outcomes stay DISTINCT, because they mean different things about money
 * and about the provider lane:
 *
 * - A STRICT pre-spend refusal (`unsentReferences` / `providerInputViolations`)
 *   never created a prediction. It carries no prediction id, reports nothing to
 *   the breaker, and settles under the refusal's own code — not `render_failed`,
 *   which would blame a provider that was never called. It is decided from the
 *   request, so the first pass answers for all of them and the rest are skipped.
 * - A run that stored at least one image SUCCEEDED, whatever the other passes
 *   did: the evidence exists and is on screen, and calling that run failed would
 *   hide images the operator has already been charged for. Which passes missed,
 *   and why, is what `meta.outputs` is for.
 * - A receipt write failure stops fan-out and keeps the reconciliation
 *   diagnostic on the affected output and, when no image was saved, the run.
 * - Nothing stored settles failed — `output_store_failed` when the provider did
 *   render (charging the lane for a local disk would shed everyone's work over
 *   one write), otherwise `render_failed` with the classifier's health reading.
 *
 * Provider health hears `false` only when EVERY prediction failed. One
 * prediction that came back with pixels is proof the upstream is alive, and
 * reporting a lane failure beside it would trip a breaker on the strength of a
 * run that half worked.
 */
export async function settleGeneratorRender(
  row: ImageGeneratorRunRow,
  request: GeneratorFanOut,
  columns: Partial<typeof imageGeneratorRuns.$inferInsert>,
  sink?: DiagnosticSink,
): Promise<ImageGeneratorRunPayload> {
  const { prepared, imageCount } = request;
  const { prompt: finalPrompt, references } = prepared.plan;
  const plannedPrimaryCount = references.length;
  const wiro = imageModelProvider(row.modelSlug) === "wiro";
  const outputs: ImageGeneratorRunOutput[] = [];
  const stored: string[] = [];
  /** Every prediction the run created, across every pass, oldest first. */
  const attempts: NonNullable<RenderImageIntentResult["attempts"]> = [];
  /** The pass whose facts the row's single-output columns describe — see below. */
  let firstRender: GeneratorPass | null = null;
  let storedRender: GeneratorPass | null = null;
  /** The provider answered with pixels at least once, whatever happened next. */
  let renderedAnything = false;
  let firstProviderError: string | null = null;
  let receiptFailure: { code: "image.receipt_unacknowledged"; message: string; render: GeneratorPass } | null = null;

  for (let index = 1; index <= imageCount; index += 1) {
    // A pass may THROW rather than report: the transport, the asset row,
    // or the disk write can raise. Caught HERE and not only by the runner's
    // outer net, because `stored` lives in this frame — a throw that escaped
    // would settle the run failed while the images earlier passes already
    // wrote stayed behind as hidden rows no `meta.outputs` names, which is
    // exactly what run deletion and the consistency sweep read to find them.
    let pass: GeneratorPass | undefined;
    try {
      const execution = await runGeneratorImage(prepared, sink, wiro ? (token) => recordWiroTask(row, index, token) : undefined);
      const { details, report } = execution;
      const rendered: GeneratorPass = {
        ...(details ?? { ok: false, error: execution.ok ? undefined : execution.failure.message }),
        submission: report.submission.state,
      };
      pass = rendered;
      if (details?.threw) throw new Error(safeProviderMessage(details.error ?? "The transport failed unexpectedly"));
      const image = execution.ok ? execution.artifacts[0] : undefined;
      firstRender ??= rendered;
      if (rendered.attempts) attempts.push(...rendered.attempts);

      const refusal = strictRenderRefusal(rendered, row.modelSlug);
      if (refusal) {
        // Nothing was spent, so nothing is reported to the breaker, and the
        // message names exactly which selected inputs could not be represented.
        // The remaining passes would be handed the same intent and refused
        // identically, so the run stops here rather than asking again.
        if (stored.length === 0 && outputs.length === 0) {
          return await settleGeneratorRunFailed(row, imageGeneratorDiagnosticCode(refusal.code), refusal.message, sink, {
            columns,
            meta: { result: { ...refusal.result, submission: "not_sent" } },
          });
        }
        outputs.push(freshOutput(index, null, imageGeneratorDiagnosticCode(refusal.code), null, "not_sent"));
        break;
      }

      if (!image) {
        if (!execution.ok && execution.failure.code === "image.receipt_unacknowledged") {
          receiptFailure = { code: execution.failure.code, message: execution.failure.message, render: rendered };
          outputs.push(freshOutput(index, null, receiptFailure.code, rendered.predictionId ?? null, rendered.submission));
          break;
        }
        const message = rendered.error ?? `${row.modelSlug} returned no image`;
        firstProviderError ??= message;
        outputs.push(freshOutput(
          index,
          null,
          imageGeneratorDiagnosticCode("render_failed"),
          rendered.predictionId ?? null,
          rendered.submission,
          rendered.undeliveredOutputId ?? rendered.attempt?.undeliveredOutputId ?? null,
        ));
        continue;
      }
      renderedAnything = true;

      const asset = await createImageAsset({
        ownerId: row.ownerId,
        kind: "generator_output",
        prompt: finalPrompt,
        meta: { hidden: true, imageGeneratorRunId: row.id },
      });
      // The output row carries its own advisories the same way every other
      // lane's row does (#249 correction round 2), so the summary
      // (`images.meta`-scoped) and a lightbox fed from THIS row see them —
      // the run's own meta copy above is a second, independent record, not
      // the source of truth for either surface.
      const saved = await saveImageBuffer(
        asset.id,
        Buffer.isBuffer(image.bytes) ? image.bytes : Buffer.from(image.bytes),
        sink,
        rendered.advisories && rendered.advisories.length > 0 ? { advisories: rendered.advisories } : undefined,
      );
      if (saved?.status !== "ready") {
        await deleteOwnedImage(asset.id, row.ownerId, { kind: "generator_output" });
        outputs.push(freshOutput(index, null, imageGeneratorDiagnosticCode("output_store_failed"), rendered.predictionId ?? null, rendered.submission));
        continue;
      }
      stored.push(saved.id);
      storedRender ??= rendered;
      outputs.push(freshOutput(index, saved.id, null, rendered.predictionId ?? null, rendered.submission));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const state = pass?.submission ?? "unknown";
      const output = freshOutput(index, null, IMAGE_GENERATOR_RUN_THREW, pass?.predictionId ?? null, state);
      if (stored.length === 0) {
        outputs.push(output);
        return await settleGeneratorRunFailed(row, IMAGE_GENERATOR_RUN_THREW, message, sink, {
          columns,
          meta: { outputs, result: { submission: state } },
        });
      }
      // Images already exist and were already paid for. Record this pass,
      // stop asking, and let the ordinary settle write `meta.outputs` — the
      // run keeps its evidence AND stays sweepable. The message rides a
      // diagnostic rather than the output record, which carries codes only.
      sink?.push(
        diag("error", IMAGE_GENERATOR_RUN_THREW, "a fan-out pass threw after earlier passes had stored images", {
          context: { runId: row.id, index, message },
        }),
      );
      outputs.push(output);
      break;
    }
  }

  // The row's single-output columns — `result_image_id`, `prediction_id`,
  // `executed_version_id` — and the `attempt`/`result` records all describe THE
  // SAME output: the first image the run stored, the task that needs receipt
  // reconciliation, or the first pass. A row whose Result showed image one while
  // its Prediction named the fourth would be telling two stories about one render. Every other pass
  // is accounted for in `meta.outputs`, and on a one-image run the two are the
  // same pass, so nothing that reads this row today reads it differently.
  const representative = storedRender ?? receiptFailure?.render ?? firstRender;
  if (!representative) {
    // Unreachable: `imageCount` is at least one and every arm above either
    // returns or records a pass. Kept as a settled row rather than a throw,
    // because a runner that threw would leave a `running` record with nothing
    // on it (the whole point of this module).
    return await settleGeneratorRunFailed(
      row,
      imageGeneratorDiagnosticCode("render_failed"),
      `${row.modelSlug} was never asked for an image`,
      sink,
      { columns, meta: { outputs, result: { spent: false, submission: "not_sent" } } },
    );
  }

  const provenance = {
    predictionId: representative.predictionId ?? null,
    executedVersionId: representative.executedVersionId ?? null,
  };
  // Under `require_all` the transport refuses rather than trims, so this can
  // only fire for a caller that did not ask for the strict arm — kept as the
  // net that would make such a run readable rather than silently short.
  const trimmed =
    representative.sentReferenceCount !== undefined && representative.sentReferenceCount < plannedPrimaryCount
      ? { trimmedPrimaries: { planned: plannedPrimaryCount, sent: representative.sentReferenceCount } }
      : {};
  if ("trimmedPrimaries" in trimmed) {
    sink?.push(
      diag("warn", "image_generator.references_trimmed", "the transport sent fewer primary references than planned", {
        context: { runId: row.id, ...trimmed.trimmedPrimaries },
      }),
    );
  }
  // What actually came back, beside what was asked for: the returned pixel
  // size and whether Vesper reshaped the answer. Without both, a native-shape
  // run cannot show that it was left alone.
  const result = {
    submission: representative.submission,
    ...(representative.submission !== "unknown" ? { spent: representative.submission === "confirmed" } : {}),
    predictionId: representative.predictionId ?? null,
    executedVersionId: representative.executedVersionId ?? null,
    ...(representative.outputDimensions ? { outputDimensions: representative.outputDimensions } : {}),
    postprocess: { cropTarget: representative.shape?.cropTarget ?? null },
    ...(representative.submission === "confirmed" && representative.shape ? { shapeSent: { field: representative.shape.field, value: representative.shape.value } } : {}),
  };
  // Every prediction this run created, oldest first — present only under an
  // execution policy, which on this lane is always, and now spanning every pass
  // of a fan-out. It sits BESIDE `attempt` and `result` rather than inside
  // either: `attempt` is what Vesper decided to send and `result` is what came
  // back from the representative pass, while this is the run's provider history,
  // where a retried pass has two predictions to account for.
  //
  // `outputs` is the third record and answers the question neither of the others
  // can once a run asks for more than one image: which pass produced which
  // stored image, and what stopped the ones that produced none.
  const attemptMeta = {
    ...(representative.attempt ? { attempt: representative.attempt } : {}),
    // The sibling `advisories` key `renderAttemptMeta` writes for every other
    // lane (#249) — threaded explicitly here too, since the Generator builds
    // its own meta shape rather than calling `renderAttemptMeta`.
    ...(representative.advisories && representative.advisories.length > 0
      ? { advisories: representative.advisories }
      : {}),
    ...(attempts.length > 0 ? { providerAttempts: attempts } : {}),
    ...trimmed,
    outputs,
    result,
  };

  const firstStored = stored[0] ?? null;
  if (firstStored === null) {
    if (receiptFailure) {
      return await settleGeneratorRunFailed(row, receiptFailure.code, receiptFailure.message, sink, {
        columns: { ...columns, ...provenance },
        meta: attemptMeta,
        providerOutcome: renderedAnything ? true : null,
      });
    }
    // The provider rendered and only the local write failed, so the lane is not
    // charged for this disk — and a mixed run counts as rendered, because a
    // provider that answered once is not the provider that failed.
    if (renderedAnything) {
      return await settleGeneratorRunFailed(
        row,
        imageGeneratorDiagnosticCode("output_store_failed"),
        "the provider rendered but no output could be written locally",
        sink,
        { columns: { ...columns, ...provenance }, meta: attemptMeta, providerOutcome: true },
      );
    }
    const message = firstProviderError ?? `${row.modelSlug} returned no image`;
    const renderFailure = classifyImageFailure(message);
    return await settleGeneratorRunFailed(row, imageGeneratorDiagnosticCode("render_failed"), safeProviderMessage(message), sink, {
      columns: { ...columns, ...provenance },
      meta: { renderFailure, ...attemptMeta },
      providerOutcome: imageFailureHealthOutcome(renderFailure),
    });
  }

  const [settled] = await db()
    .update(imageGeneratorRuns)
    .set({
      ...columns,
      ...provenance,
      // The FIRST stored image, deliberately: this column is the run's thumbnail,
      // its lineage pointer and its FK-SET-NULL target, and a fan-out changes
      // none of that. The siblings are ordinary `generator_output` rows that
      // `meta.outputs` names.
      resultImageId: firstStored,
      status: "succeeded",
      failureCode: null,
      error: null,
      finishedAt: new Date(),
      meta: mergeWiroRunMeta(row, attemptMeta),
    })
    .where(
      and(
        eq(imageGeneratorRuns.id, row.id),
        eq(imageGeneratorRuns.ownerId, row.ownerId),
        eq(imageGeneratorRuns.status, "running"),
      ),
    )
    .returning({ id: imageGeneratorRuns.id });

  // The run was deleted while its render was in flight — allowed on purpose,
  // so a deploy-stranded row can be cleared. The settle matched nothing, which
  // means the pointer making these outputs findable was never written; they are
  // already orphans and go through the same owned deleter the run's own delete
  // uses.
  if (!settled) {
    const removed = await deleteOwnedImages(stored, row.ownerId, { kind: "generator_output" });
    sink?.push(
      diag("info", "image_generator.output_orphaned", "the run was deleted mid-render; its outputs were discarded", {
        context: { runId: row.id, imageIds: stored, removed },
      }),
    );
    return { runId: row.id, status: "discarded", outputImagesRemoved: removed, providerOutcome: true, ...provenance };
  }
  if (wiro) await retryWiroGeneratorCleanup(row.id, row.ownerId);
  return {
    runId: row.id,
    status: "succeeded",
    resultImageId: firstStored,
    outputImages: stored.length,
    providerOutcome: true,
    ...provenance,
  };
}
