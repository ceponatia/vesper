import type { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  imageEditKindSchema,
  imageIdentityPreservationSchema,
  imageReferenceTransportSchema,
  imageModelProvider,
} from "@vesper/image-system/catalog";
import { wiroCatalog } from "@/contracts/images/image-model-catalog";
import { jsonError, jsonOk, readBody, withOwnerAdmin } from "@/server/api";
import { db, imageModels } from "@/server/db";
import { replicateClient } from "@/server/ai";
import {
  IMAGE_MODEL_PROVIDER_OPERATION_UNSUPPORTED,
  imageModelReprobeFields,
  loadImageModel,
} from "@/server/images";

type Params = { modelId: string };

/**
 * Edit or remove one registry row. Seeded rows are ordinary rows here —
 * `builtin` marks them for display but does not protect them (the database is
 * the single source of truth, so there is no privileged second list hiding in
 * the code).
 *
 * Stored selections retain their IDs when a model is removed. Its profiles go
 * with it on the row's delete cascade.
 */

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  label: z.string().trim().min(1).max(120).optional(),
  maxReferences: z.number().int().min(0).max(64).optional(),
  /**
   * Owner-set, never probed: no Replicate schema says whether a model's wrapper
   * can resolve an uploaded file URL. Re-probing therefore leaves it alone.
   */
  referenceTransport: imageReferenceTransportSchema.optional(),
  /**
   * Owner-set, never probed — the same standing rule as `referenceTransport`, for a
   * harder reason: `canEdit` is true for anything with an image input, so only a
   * human who has looked at output can say whether this model follows an edit
   * instruction or repaints from noise. A re-probe must never overwrite this.
   */
  editKind: imageEditKindSchema.optional(),
  /**
   * Owner-set, never probed: whether a face survives a render is a judgment from
   * looking at images, and no Replicate schema contains it. This rating gates the
   * identity-critical tasks (`variant`, `scene`, `chat_look`), so a probe silently
   * resetting it to `unknown` would quietly re-enable a model for scene work that a
   * reviewer had ruled out.
   */
  identityPreservation: imageIdentityPreservationSchema.optional(),
  /**
   * Owner-written operator copy, never probed. Nullable rather than merely optional
   * so a warning can be CLEARED: omitting the key means "leave it alone", and
   * without an explicit `null` there would be no way to retract a caveat once the
   * upstream problem it describes is fixed. A blank string is the same intent as
   * `null` (an emptied textarea), so it normalizes rather than storing `''`, which
   * would read as "warned with nothing to say".
   */
  operatorWarning: z
    .union([
      z
        .string()
        .trim()
        .max(500)
        .transform((text) => text || null),
      z.null(),
    ])
    .optional(),
  forPortrait: z.boolean().optional(),
  forVariant: z.boolean().optional(),
  forScene: z.boolean().optional(),
  forImageGenerator: z.boolean().optional(),
  forImageLab: z.boolean().optional(),
  sort: z.number().int().min(0).max(9999).optional(),
  /**
   * Owner-CURATED, never re-probed: the stored list is the probe's menu minus
   * whatever the owner pruned (0098 removes Wan's text-to-image-only 4096*…
   * sizes, which `chooseAspect`'s largest-exact rule would otherwise pick for
   * every edit). When the capability diff shows the provider's menu moved, the
   * owner updates the list HERE, deliberately — no probe writes it after create.
   */
  supportedAspects: z.array(z.string().trim().min(1).max(32)).max(64).optional(),
  /** Re-read the model's schema from Replicate and refresh the capability columns. */
  reprobe: z.boolean().optional(),
  // `advancedCapabilities` is deliberately NOT settable here — but it IS probe-written
  // now (`imageModelProbeFields`), because the probe derives the LoRA input bindings
  // from the version's own schema. That is the honest owner: the bindings describe one
  // version's inputs, so they travel with `probedVersionId` and are refreshed by the
  // same re-probe that refreshes it. Hand-editing them through this form would create a
  // second, unversioned source for a field name the render path trusts.
});

export const PATCH = withOwnerAdmin<Params>(async (_user, req: NextRequest, ctx) => {
  const { modelId } = await ctx.params;
  const body = await readBody(req, patchSchema);
  if (!body.ok) return body.response;
  const { reprobe, ...fields } = body.value;
  const wiro = wiroCatalog.find(({ slug }) => slug === modelId);
  if (wiro) {
    if (reprobe || Object.keys(fields).length !== 1 || fields.enabled === undefined) {
      return jsonError("image_model.edit_unsupported", "Only availability can be changed for this source-managed endpoint", 400);
    }
    const [model] = await db().insert(imageModels).values({
      id: wiro.slug, slug: wiro.slug, label: wiro.description, enabled: fields.enabled,
    }).onConflictDoUpdate({ target: imageModels.slug, set: { enabled: fields.enabled } }).returning();
    return jsonOk({ model });
  }
  const existing = await loadImageModel(modelId);
  if (!existing) return jsonError("not_found", "image model not found", 404);

  if (imageModelProvider(existing.slug) === "wiro" &&
      (reprobe || Object.keys(fields).some((key) => key !== "enabled" && key !== "label"))) {
    return jsonError("image_model.edit_unsupported", "Only availability and display name can be changed for this Wiro endpoint", 400);
  }

  // Re-probing refreshes what the model CAN do; the surface toggles, the hand-set
  // reference cap, the curated `supportedAspects` list, and the three reviewed
  // judgments above are the owner's and are never overwritten by it.
  //
  // The refreshed columns are `imageModelReprobeFields`' list and nothing else,
  // read from the shared helper rather than restated here: a second list would be
  // a second answer to "what does a re-probe own", and the two would drift the
  // first time either gained a column. It includes the version those fields were
  // read FROM — recorded with them or not at all, since stored capabilities whose
  // version is unknown cannot be checked against a pinned `owner/name:version`
  // slug later, which is how a control keeps being sent to a field that moved
  // between versions.
  let probedFields = {};
  if (reprobe) {
    if (imageModelProvider(existing.slug) !== "replicate") {
      return jsonError(
        IMAGE_MODEL_PROVIDER_OPERATION_UNSUPPORTED,
        `${imageModelProvider(existing.slug)} models do not support Replicate version operations`,
        400,
      );
    }
    const probed = await replicateClient().probeReplicateModel(existing.slug);
    if (!probed.ok) return jsonError("image_model.probe_failed", probed.error, 400);
    probedFields = imageModelReprobeFields(probed.probe);
  }

  const update = { ...probedFields, ...fields };
  if (Object.keys(update).length === 0) return jsonOk({ model: existing });

  await db().update(imageModels).set(update).where(eq(imageModels.id, modelId));
  return jsonOk({ model: (await loadImageModel(modelId)) ?? existing });
});

export const DELETE = withOwnerAdmin<Params>(async (_user, _req, ctx) => {
  const { modelId } = await ctx.params;
  if (wiroCatalog.some(({ slug }) => slug === modelId)) return jsonError("image_model.edit_unsupported", "Disable this endpoint to remove it from pickers", 400);
  const existing = await loadImageModel(modelId);
  if (!existing) return jsonError("not_found", "image model not found", 404);
  if (imageModelProvider(existing.slug) === "wiro") {
    return jsonError("image_model.edit_unsupported", "Disable this endpoint to remove it from pickers", 400);
  }
  await db().delete(imageModels).where(eq(imageModels.id, modelId));
  return jsonOk({ deleted: true, id: modelId });
});
