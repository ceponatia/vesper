import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { imageFailureHealthOutcome } from "@vesper/image-system/server";
import {
  LAYERIZE_SOURCE_LIMITS,
  runWiroLayerize,
  type LayerizeRasterInfo,
  type LayerizeResult,
} from "@vesper/image-system/server/layerize";
import type { z } from "zod";
import type { DiagnosticSink } from "@/contracts/diagnostics";
import { imageGeneratorDiagnosticCode } from "@/contracts/images/image-generator";
import {
  IMAGE_GENERATOR_LAYERIZE_MODEL,
  imageGeneratorLayerizeManifestSchema,
  type imageGeneratorLayerizeRequestSchema,
  imageGeneratorLayerizeRunSchema,
} from "@/contracts/images/image-generator-layerize";
import { newId } from "@/lib/ids";
import { log } from "@/server/log";
import { classifyImageFailure } from "../ai";
import { downloadWiroOutput, isWiroLayerizeAvailable, runWiroTask } from "../ai/wiro";
import { db, imageGeneratorRuns, images } from "../db";
import {
  discardStagedWebp,
  imageMeta,
  lockNewImageStorageInstall,
  promoteStagedWebp,
  SHARP_DECODE_LIMITS,
  stageEncodedImage,
  type StagedImageInfo,
} from "./asset-storage";
import {
  type ImageGeneratorRunPayload,
  type ImageGeneratorRunRow,
  mergeWiroRunMeta,
  settleGeneratorRunFailed,
  storedRunInputs,
} from "./image-generator-store";
import { recordWiroTask, retryWiroGeneratorCleanup } from "./image-generator-wiro-cleanup";
import { readOwnedImageBytes } from "./owned-image-reads";
import { absoluteDataPath, imageRelativePath } from "./paths";

export async function createImageGeneratorLayerizeRun(
  ownerId: string,
  request: z.output<typeof imageGeneratorLayerizeRequestSchema>,
): Promise<ImageGeneratorRunRow> {
  const [run] = await db().insert(imageGeneratorRuns).values({
    ownerId,
    modelSlug: IMAGE_GENERATOR_LAYERIZE_MODEL,
    prompt: request.prompt ?? "",
    inputs: { primary: [{ imageId: request.sourceImageId }], dedicated: [] },
    meta: { layerize: { maxOutputs: request.maxOutputs, manifest: null } },
  }).returning();
  if (!run) throw new Error("Layerize run could not be recorded");
  return run;
}

async function prepareSource(original: Buffer | null): Promise<Buffer | null> {
  if (!original || original.byteLength > LAYERIZE_SOURCE_LIMITS.maxBytes) return null;
  try {
    const input = sharp(original, { ...SHARP_DECODE_LIMITS, limitInputPixels: LAYERIZE_SOURCE_LIMITS.maxPixels });
    if (((await input.metadata()).pages ?? 1) !== 1) return null;
    return await input.autoOrient().png().toBuffer();
  } catch {
    return null;
  }
}

type LayerizeAsset = { id: string; path: string; file: StagedImageInfo };

async function inspectRaster(bytes: Uint8Array): Promise<LayerizeRasterInfo | null> {
  const image = sharp(bytes, SHARP_DECODE_LIMITS);
  const { format, width, height, pages = 1, orientation = 1, hasAlpha } = await image.metadata();
  if (!format || !width || !height || pages !== 1 || orientation !== 1) return null;
  await image.stats();
  return { format, width, height, pages, orientation, hasAlpha: hasAlpha === true };
}

async function stageRaster(ownerId: string, output: LayerizeResult["base"]): Promise<LayerizeAsset> {
  const { bytes, format, width, height } = output;
  const id = newId();
  const path = imageRelativePath(ownerId, id, format);
  const file = await stageEncodedImage(absoluteDataPath(path), bytes);
  return { id, path, file: { ...file, width, height } };
}

const activeRun = (row: ImageGeneratorRunRow) => and(
  eq(imageGeneratorRuns.id, row.id),
  eq(imageGeneratorRuns.ownerId, row.ownerId),
  eq(imageGeneratorRuns.status, "running"),
);

/** Publish the whole stack and its run in one DB transaction. */
async function importLayerizeResult(
  row: ImageGeneratorRunRow,
  sourceImageId: string,
  maxOutputs: number,
  predictionId: string,
  result: LayerizeResult,
): Promise<"imported" | "discarded"> {
  const staged: LayerizeAsset[] = [];
  try {
    const base = await stageRaster(row.ownerId, result.base);
    staged.push(base);
    const { canvas } = result;

    const layers = [];
    for (const { file, placement } of result.layers) {
      const asset = await stageRaster(row.ownerId, file);
      staged.push(asset);
      layers.push({ imageId: asset.id, ...placement });
    }

    const manifest = imageGeneratorLayerizeManifestSchema.parse({ canvas, baseImageId: base.id, layers });
    const totalBytes = staged.reduce((sum, asset) => sum + asset.file.bytes, 0);
    return await db().transaction(async (tx) => {
      const admission = await lockNewImageStorageInstall(tx, row.ownerId, "generator_output", totalBytes);
      if (!admission.allowed) throw new Error("Layerize image storage was refused");
      const [active] = await tx.select({ id: imageGeneratorRuns.id }).from(imageGeneratorRuns).where(activeRun(row)).for("update");
      if (!active) return "discarded";

      // Staging and raster validation already finished. If a commit is interrupted,
      // the image sweep owns any promoted files left without committed rows.
      for (const asset of staged) await promoteStagedWebp(asset.file);
      await tx.insert(images).values(staged.map(({ id, path, file }) => ({
        id, path, ownerId: row.ownerId, sourceImageId, prompt: row.prompt,
        kind: "generator_output" as const, status: "ready" as const, bytes: file.bytes,
        meta: { hidden: true, imageGeneratorRunId: row.id, width: file.width, height: file.height, bytes: file.bytes },
      })));
      await tx.update(imageGeneratorRuns).set({
        status: "succeeded",
        resultImageId: base.id,
        predictionId,
        finalPrompt: row.prompt,
        finishedAt: new Date(),
        meta: mergeWiroRunMeta(row, {
          layerize: { maxOutputs, manifest },
          result: { submission: "confirmed", predictionId, outputDimensions: canvas },
        }),
      }).where(activeRun(row));
      return "imported";
    });
  } finally {
    for (const { file } of staged) {
      await discardStagedWebp(file).catch(() => {
        log.warn("images", "Layerize staging cleanup is pending", { runId: row.id });
      });
    }
  }
}

export async function runImageGeneratorLayerize(
  row: ImageGeneratorRunRow,
  sink?: DiagnosticSink,
): Promise<ImageGeneratorRunPayload> {
  const request = imageGeneratorLayerizeRunSchema.safeParse(imageMeta(row.meta)["layerize"]);
  const { primary, dedicated } = storedRunInputs(row, sink);
  const sourceImageId = primary[0]?.imageId;
  if (!request.success || request.data.manifest !== null || !sourceImageId || primary.length !== 1 || dedicated.length) {
    return settleGeneratorRunFailed(row, "image_generator.layerize_request_invalid", "The recorded layer extraction request is invalid.", sink);
  }

  if (!isWiroLayerizeAvailable()) {
    return settleGeneratorRunFailed(row, "image.endpoint_unconfigured", "Wiro Layerize is unavailable", sink);
  }
  const source = await prepareSource(await readOwnedImageBytes(sourceImageId, row.ownerId));
  const { maxOutputs } = request.data;
  const output = source
    ? await runWiroLayerize({ source, prompt: row.prompt, maxOutputs }, {
      inspectRaster,
      downloadFile: downloadWiroOutput,
      runTask: (path, body) => runWiroTask(path, body, (token) => recordWiroTask(row, 1, token)),
    })
    : { ok: false, reason: "invalid_source" } as const;
  if (!output.ok) {
    switch (output.reason) {
      case "invalid_request":
        return settleGeneratorRunFailed(row, "image_generator.layerize_request_invalid", "The recorded layer extraction request is invalid.", sink);
      case "invalid_source":
        return settleGeneratorRunFailed(row, "image_generator.layerize_source_invalid",
          "Use a readable still image with 262,144 to 36,000,000 pixels, a 1:16 to 16:1 aspect ratio, and a source PNG up to 30 MB.", sink);
      case "invalid_output":
        return settleGeneratorRunFailed(row, "image_generator.layerize_output_invalid",
          "Wiro returned an incomplete, unreadable, or unsupported layer stack. Its task files were retained.", sink, {
            columns: { predictionId: output.predictionId, finalPrompt: row.prompt },
            meta: { result: { submission: "confirmed", predictionId: output.predictionId } },
          });
      case "provider_failed": {
        const extras = {
          columns: { predictionId: output.predictionId ?? null },
          meta: { result: { submission: output.predictionId ? "confirmed" : "unknown" } },
        };
        if (output.receiptUnacknowledged) {
          return settleGeneratorRunFailed(row, "image.receipt_unacknowledged",
            `${output.error}. Reconcile the existing run before creating layers again.`, sink, extras);
        }
        return settleGeneratorRunFailed(row, imageGeneratorDiagnosticCode("render_failed"), output.error, sink, {
          ...extras,
          providerOutcome: imageFailureHealthOutcome(classifyImageFailure(output.error)),
        });
      }
    }
  }

  let imported: Awaited<ReturnType<typeof importLayerizeResult>>;
  try {
    imported = await importLayerizeResult(row, sourceImageId, maxOutputs, output.predictionId, output.result);
  } catch {
    return settleGeneratorRunFailed(row, imageGeneratorDiagnosticCode("output_store_failed"),
      "Vesper could not store the complete layer stack. Wiro task files were retained.", sink, {
        columns: { predictionId: output.predictionId, finalPrompt: row.prompt },
        meta: { result: { submission: "confirmed", predictionId: output.predictionId } },
        providerOutcome: true,
      });
  }
  if (imported === "discarded") return { runId: row.id, status: "discarded", providerOutcome: true };

  await retryWiroGeneratorCleanup(row.id, row.ownerId);
  return { runId: row.id, status: "succeeded", outputImages: output.result.layers.length + 1, providerOutcome: true };
}
