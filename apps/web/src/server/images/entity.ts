import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db, imageProviderTasks, images, items, locations } from "../db";
import { log } from "@/server/log";
import { isDemoMode, qualifiedImageModelIdentity, wiroInputProblem } from "../ai";
import { previewWiroInput } from "../ai/wiro";
import { logEvent } from "../events";
import { runInBatches } from "@/lib/batches";
import type { ResolvedImageProfile } from "@vesper/image-system";
import { imageModelProvider, parseAspectValue, profileEligibility } from "@vesper/image-system/catalog";
import { planImageRender } from "@vesper/image-system/server";
import type { DiagnosticSink } from "@/contracts/diagnostics";
import { purgeImagesWhere } from "./asset-deletion";
import { ImageProduceError, runImagePipeline } from "./assets";
import { kickImageSweep } from "./asset-maintenance";
import type { CreateImageAssetOptions } from "./asset-storage";
import { ENTITY_WIRO_NOT_SENT, linkTrackedEntityImage, reserveEntityImage } from "./entity-image-link";
import { recoverImageOutput } from "./image-output-recovery";
import { cleanupImageProviderTasks, WIRO_SUBMISSION_STARTED } from "./image-provider-tasks";
import { paidOutputOffer } from "./paid-output";
import { resolveImageProfileForTask } from "./model-profiles";
import { runGameplayImage } from "./gameplay-image-system";
import { renderAttemptMeta } from "./render-intent";
import { monogramSvg } from "./monogram";
import { buildEntityPromptProgram, isEntityPromptRefusal, type EntityPromptProgram } from "./entity-prompt-program";
import { captureItemReference, installItemReferenceAsImage, type ItemReferenceSnapshot } from "./item-reference";

export type EntityImageKind = "item" | "location";

export interface GenerateEntityImageInput {
  entityKind: EntityImageKind;
  entityId: string;
  userId: string;
  sink?: DiagnosticSink;
  /** Only the explicit Item Image tab route may supply a captured source. */
  itemReference?: PreparedItemReference;
  /** Item image observed at queue time (null for bulk missing-image jobs). */
  expectedItemImageId?: string | null;
}

/** Item is square (catalog tile); location is a 3:2 landscape (its card is 3:2). */
const ASPECT: Record<EntityImageKind, `${number}:${number}`> = { item: "1:1", location: "3:2" };

interface PreparedItemReference {
  source: ItemReferenceSnapshot;
  resolved: ResolvedImageProfile;
  program: EntityPromptProgram;
}

function productReference(source: ItemReferenceSnapshot) {
  return { role: "product" as const, required: true, buffer: source.buffer };
}

/** Resolve the exact Item Art default and its sendable input before admitting a paid job. */
export async function prepareItemImageGeneration(input: {
  itemId: string;
  ownerId: string;
  expectedReferenceImageId?: string | null;
}): Promise<
  | { ok: true; reference: PreparedItemReference | null }
  | { ok: false; code: "item_reference_changed" | "item_reference_unavailable" | "item_reference_unsupported"; message: string }
> {
  const captured = await captureItemReference(input, input.expectedReferenceImageId);
  if (captured.status === "changed") return {
    ok: false, code: "item_reference_changed", message: "The reference photo changed. Refresh and try again.",
  };
  if (captured.status !== "ready") return {
    ok: false, code: "item_reference_unavailable", message: "This reference photo couldn't be read. Replace or remove it and try again.",
  };
  if (!captured.reference) return { ok: true, reference: null };
  const unsupported = {
    ok: false,
    code: "item_reference_unsupported",
    message: "The current Item Art model can't use this reference photo. Choose a compatible Item Art model in Image Models → Defaults, or remove the photo to generate from text.",
  } as const;
  const resolved = isDemoMode() ? null : await resolveImageProfileForTask("item", null);
  if (!resolved || !profileEligibility({ ...resolved.profile, operation: "edit" }, resolved.model).ok) return unsupported;
  const wiro = imageModelProvider(resolved.model.slug) === "wiro";
  const program = await buildEntityPromptProgram({
    entityKind: "item",
    entityId: input.itemId,
    ownerId: input.ownerId,
    model: resolved.model,
    ...(wiro ? { profileKey: resolved.profile.key } : {}),
    useItemReference: true,
  });
  if (!program || isEntityPromptRefusal(program)) return unsupported;
  const planned = planImageRender({
    profile: resolved,
    prompt: program.prompt,
    references: [productReference(captured.reference)],
    target: { aspectRatio: 1 },
    policy: { references: "require_all" },
  }, { safetyCheckerDisabled: false });
  if (!planned.ok || planned.plan.references.length !== 1) return unsupported;
  if (wiro && wiroInputProblem(resolved.model, previewWiroInput({
    model: resolved.model, prompt: program.prompt, referenceCount: 1,
  }))) return unsupported;
  return { ok: true, reference: { source: captured.reference, resolved, program } };
}

/**
 * Entity image pipeline: one generated image from the item/location's fields,
 * with one explicitly selected product photo only for an individual item.
 * A successful regeneration replaces the library image. Runs on the shared reserve → generate →
 * save-or-fail → log shell (`runImagePipeline`); generation failure marks the
 * row failed and returns its id, callers never catch. Demo mode paints a
 * monogram.
 */
export async function generateEntityImage(input: GenerateEntityImageInput): Promise<string> {
  const itemReference = input.entityKind === "item" ? input.itemReference : undefined;
  const demo = itemReference === undefined && isDemoMode();
  // Entity images have no picker of their own — each kind has its OWN task whose
  // default profile is seeded on the general-purpose text-to-image model the
  // lane used when it borrowed the portrait surface.
  const resolved = itemReference?.resolved ??
    (demo ? null : await resolveImageProfileForTask(input.entityKind, null, input.sink));
  const model = resolved?.model ?? null;
  const wiro = model !== null && imageModelProvider(model.slug) === "wiro";
  // Demo mode paints a monogram and never reaches a provider, so it needs the
  // entity's NAME and nothing else — compiling a prompt program for it would be
  // a database read and a full compile in service of a letter on a coloured tile.
  //
  // This DOES change what a demo row records: it used to store the prompt the
  // old paragraph builder produced, and now stores an empty one. That is forced
  // rather than chosen. A prompt program compiles against a resolved model's
  // dialect and pack binding, and demo mode has no model to resolve — so the
  // only way to keep a prompt on these rows would be to keep the paragraph
  // builder alive purely for demo, which is the fallback path this lane exists
  // to delete. A demo row now says, accurately, that no prompt was built.
  const program = itemReference?.program ?? (
    model === null
      ? await loadEntityName(input.entityKind, input.entityId, input.userId)
      : await buildEntityPromptProgram({
          entityKind: input.entityKind,
          entityId: input.entityId,
          ownerId: input.userId,
          model,
          ...(wiro && resolved ? { profileKey: resolved.profile.key } : {}),
          ...(input.sink === undefined ? {} : { sink: input.sink }),
        }));
  const compiled = program !== null && !isEntityPromptRefusal(program) ? program : null;
  const prompt = compiled?.prompt ?? "";

  const request: CreateImageAssetOptions = {
    ownerId: input.userId,
    kind: "entity",
    entityKind: input.entityKind,
    entityId: input.entityId,
    prompt,
    ...(itemReference ? { sourceImageId: itemReference.source.id } : {}),
    meta: { model: demo ? "demo" : qualifiedImageModelIdentity(model), demo, ...(compiled?.meta ?? {}) },
  };
  kickImageSweep();
  const admission = await reserveEntityImage(input, request, wiro);
  if (admission.kind === "superseded") throw new Error("The item image changed before this render started.");
  if (admission.kind === "busy") {
    if (itemReference) throw new Error("An image is already being generated for this item.");
    return admission.processingImageId;
  }
  if (admission.kind === "prior") {
    const { asset, currentPointer } = admission;
    if (asset.status === "ready" && asset.id !== currentPointer) {
      if (await db().transaction((tx) => linkTrackedEntityImage(tx, asset))) {
        await cleanupImageProviderTasks(asset.id);
        await reclaimPublishedEntityImages(input, asset.id);
      }
    } else if (paidOutputOffer(asset).state === "on_offer") {
      const outcome = await recoverImageOutput({ imageId: asset.id, ownerId: input.userId, ...(input.sink ? { sink: input.sink } : {}) });
      if (outcome.status === "recovered") {
        await reclaimPublishedEntityImages(input, asset.id);
      }
    }
    return asset.id;
  }

  const { imageId } = await runImagePipeline({
    asset: request,
    ...(admission.kind === "reserved" ? { reservedAsset: admission.asset } : {}),
    // A missing entity still leaves a failed row behind — no event, no diagnostic.
    // A prompt-program refusal is louder: the row carries the reason, because a
    // lane pointed at an endpoint with no registered dialect is a configuration
    // problem an operator has to see rather than a render that quietly stops.
    failedPrecondition:
      admission.kind === "missing" || program === null
        ? `${input.entityKind} ${input.entityId} not found`
        : isEntityPromptRefusal(program)
          ? program.refusal
          : demo || model
            ? null
            : "no image model is registered for entity images",
    // Only reached once the entity loaded, so the name fallback never fires.
    // Item and location shots are SFW (product / establishing) and are the one
    // lane that does NOT want 3:4 — items are square, locations landscape. The
    // registry serves them through the same shape negotiation as everything
    // else: the ratio is requested, the closest offered shape is used, and any
    // remainder is cropped. A failure still THROWS (this lane's ruled failure
    // shape), as an `ImageProduceError` carrying the attempt's provenance, so
    // the failed row records it — and an attempt record replaces any paid-output
    // ids the transport recorded before a download that then failed for good.
    produce: async (asset) => {
      if (demo || !resolved) return { ok: true, image: monogramSvg(compiled?.name ?? "") };
      const result = await runGameplayImage(
        asset.id,
        {
          profile: resolved,
          operation: itemReference ? "edit" : "generate",
          prompt,
          references: itemReference ? [productReference(itemReference.source)] : [],
          ...(itemReference ? { policy: { references: "require_all" as const } } : {}),
          target: { aspectRatio: parseAspectValue(ASPECT[input.entityKind]) ?? 1 },
          // The compiled exclusions ride the normalized control, so they reach the
          // provider only through the version's own probed `negative_prompt`
          // binding and are recorded as a dropped control otherwise. Null means
          // this version exposes no field, and no key is invented for it.
          ...(compiled?.negativePrompt === null || compiled?.negativePrompt === undefined
            ? {}
            : { controls: { negativePrompt: compiled.negativePrompt } }),
        },
        input.sink,
      );
      if (!result.ok || !result.image) {
        throw new ImageProduceError(
          result.error ?? `${resolved.model.slug} returned no image`,
          { ...renderAttemptMeta(result.attempt, result.advisories).meta,
            ...(wiro && result.submission === "not_sent" ? { [ENTITY_WIRO_NOT_SENT]: true } : {}) },
        );
      }
      return { ok: true, image: result.image, ...renderAttemptMeta(result.attempt, result.advisories) };
    },
    onReady: async (asset) => {
      if (wiro || input.entityKind === "item") {
        if (!(await db().transaction((tx) => linkTrackedEntityImage(tx, asset)))) return;
        if (wiro) await cleanupImageProviderTasks(asset.id);
      } else {
        await db().update(locations).set({ imageId: asset.id }).where(and(
          eq(locations.id, input.entityId), eq(locations.ownerId, input.userId),
        ));
      }
      // A pruning failure must not turn a published asset into a failed row
      // after its upstream files have already been cleaned.
      await reclaimPublishedEntityImages(input, asset.id);
    },
    onSettled: ({ imageId: id, status, startedMs }) =>
      void logEvent("image.entity", {
        imageId: id,
        entityKind: input.entityKind,
        entityId: input.entityId,
        status,
        demo,
        durationMs: Date.now() - startedMs,
      }),
    onThrown: ({ imageId: id, message }) =>
      void logEvent("image.entity", {
        imageId: id,
        entityKind: input.entityKind,
        entityId: input.entityId,
        status: "failed",
        error: message.slice(0, 300),
      }),
    failureDiagnostic: {
      code: "images.entity.generate_failed",
      context: { entityKind: input.entityKind, entityId: input.entityId },
    },
    sink: input.sink,
  });
  return imageId;
}

/**
 * The entity's display name, for the demo path's monogram.
 *
 * Returns null for a missing row, which is the same signal
 * `buildEntityPromptProgram` gives, so the pipeline's not-found branch reads one
 * way regardless of whether a model was resolved.
 */
async function loadEntityName(
  kind: EntityImageKind,
  entityId: string,
  ownerId: string,
): Promise<{ name: string; prompt: string; negativePrompt: null; meta: Record<string, unknown> } | null> {
  const table = kind === "item" ? items : locations;
  const [row] = await db()
    .select({ name: table.name })
    .from(table)
    .where(and(eq(table.id, entityId), eq(table.ownerId, ownerId)))
    .limit(1);
  return row ? { name: row.name, prompt: "", negativePrompt: null, meta: {} } : null;
}

/**
 * Single-image-per-entity: after a fresh generation succeeds, drop every other
 * image row for this entity (a prior canonical, plus any lingering failed
 * attempts) and unlink their files — there is no gallery to preserve them.
 */
async function reclaimOldImages(kind: EntityImageKind, id: string, ownerId: string, keepId: string): Promise<void> {
  const table = kind === "item" ? items : locations;
  await purgeImagesWhere(
    and(eq(images.ownerId, ownerId), eq(images.kind, "entity"), eq(images.entityKind, kind), eq(images.entityId, id), ne(images.id, keepId),
      // Do not discard pending work or unknown prior Wiro submissions merely
      // because another render landed. Failed offers retain their normal policy.
      ne(images.status, "pending"),
      sql`${images.createdAt} < (SELECT kept.created_at FROM images AS kept WHERE kept.id = ${keepId})`,
      sql`NOT EXISTS (SELECT 1 FROM ${table} WHERE ${table.id} = ${id}
        AND ${table.ownerId} = ${ownerId} AND ${table.imageId} = ${images.id})`,
      sql`NOT EXISTS (SELECT 1 FROM ${imageProviderTasks} WHERE ${imageProviderTasks.imageId} = ${images.id}
        AND ${imageProviderTasks.importedImageId} IS NULL)`,
      or(sql`(${images.meta} -> ${WIRO_SUBMISSION_STARTED}::text) IS DISTINCT FROM 'true'::jsonb`,
        eq(images.status, "ready"))),
  );
}

async function reclaimPublishedEntityImages(input: GenerateEntityImageInput, imageId: string): Promise<void> {
  try {
    await reclaimOldImages(input.entityKind, input.entityId, input.userId, imageId);
  } catch {
    log.warn("images", "Could not reclaim superseded entity images", { imageId });
  }
}

export async function publishItemReferenceImage(
  input: { itemId: string; ownerId: string; expectedReferenceImageId: string; expectedItemImageId: string | null },
) {
  const result = await installItemReferenceAsImage(input);
  if (result.status === "published") {
    await reclaimPublishedEntityImages({ entityKind: "item", entityId: input.itemId, userId: input.ownerId }, result.imageId);
  }
  return result;
}

/** How many entity images generate concurrently in a batch (user spec). */
export const ENTITY_IMAGE_BATCH_SIZE = 5;

/**
 * The owner's items/locations that still lack an image — the batch candidates.
 * `opts.ids` intersects with a caller-supplied scope (the library sends the
 * ids visible under the active type/search filter, so "Generate images"
 * covers exactly the selected bucket); omit it to mean every missing entity.
 */
export async function missingEntityImageIds(
  entityKind: EntityImageKind,
  ownerId: string,
  opts?: { ids?: readonly string[] },
): Promise<string[]> {
  const table = entityKind === "item" ? items : locations;
  const scope = opts?.ids;
  if (scope && scope.length === 0) return [];
  const conds = [eq(table.ownerId, ownerId), isNull(table.imageId)];
  if (scope) conds.push(inArray(table.id, [...scope]));
  const rows = await db()
    .select({ id: table.id })
    .from(table)
    .where(and(...conds));
  return rows.map((r) => r.id);
}

/**
 * Generate images for many entities in parallel batches of
 * ENTITY_IMAGE_BATCH_SIZE (docs/images/pipelines/entity-images.md). Used by
 * the library "Generate images" button and new-world auto-generation. A single failure
 * never aborts the batch — each entity degrades independently. Returns how many
 * completed. Run inside a background job so it survives client navigation.
 */
export async function generateEntityImagesBatch(
  entityKind: EntityImageKind,
  ids: readonly string[],
  userId: string,
  sink?: DiagnosticSink,
): Promise<number> {
  return runInBatches(ids, ENTITY_IMAGE_BATCH_SIZE, (entityId) =>
    generateEntityImage({ entityKind, entityId, userId, sink,
      ...(entityKind === "item" ? { expectedItemImageId: null } : {}),
    }),
  );
}
