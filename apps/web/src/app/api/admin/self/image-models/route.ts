import type { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { imageModelSurfaces, imageModelProvider } from "@vesper/image-system/catalog";
import { jsonError, jsonOk, readBody, withOwnerAdmin } from "@/server/api";
import { db, imageModels } from "@/server/db";
import { IMAGE_GENERATOR_LAYERIZE_MODEL } from "@/contracts/images/image-generator-layerize";
import { isWiroLayerizeAvailable, replicateClient } from "@/server/ai";
import { imageModelProbeFields, loadImageModelProfiles } from "@/server/images";
import { describeCatalogModel, loadImageCatalog, profileWorkflowProblem, selectCatalogProfile } from "@/server/images/image-model-catalog";
import { newId } from "@/lib/ids";

/**
 * The image-model registry's admin surface. Owner-admin only, and only beneath
 * `/api/admin/self` — `withOwnerAdmin` fails closed with a hidden 404 anywhere
 * else, so the client-side gate on the settings page is UX rather than security.
 *
 * GET lists active registry models and every profile row beneath them in one response,
 * because the admin page reads them together (each model card nests its
 * profiles, and the smoke-test picker needs a model's profiles beside its
 * version actions) and two fetches could disagree about which models exist.
 * POST adds one model by Replicate slug, deriving its capabilities from a live
 * schema probe; profiles are managed under `[modelId]/profiles`.
 */

const createSchema = z.object({
  /** `owner/name`, optionally `owner/name:version` to pin. */
  slug: z.string().trim().min(3).max(200),
  label: z.string().trim().max(120).optional(),
  surfaces: z.array(z.enum(imageModelSurfaces).exclude(["imageGenerator", "imageLab"])).max(3).default([]),
  forImageGenerator: z.boolean().default(true),
  forImageLab: z.boolean().default(true),
  /** Overrides the probe's prose-derived starting value. */
  maxReferences: z.number().int().min(0).max(64).optional(),
});

export const GET = withOwnerAdmin(async (_user, req) => {
  const isImageGenerator = req.nextUrl.searchParams.get("surface") === "imageGenerator";
  const [models, profiles] = await Promise.all([
    loadImageCatalog(),
    loadImageModelProfiles(),
  ]);
  const byId = new Map(models.map((model) => [model.id, model]));
  const variants = profiles.flatMap((profile) => {
    const model = byId.get(profile.imageModelId);
    return profile.task === "variant" && model && !profileWorkflowProblem(model, profile) ? [{ model, profile }] : [];
  });
  const baselinePortraitModelId = selectCatalogProfile(variants, "variant", null)?.model.id;
  return jsonOk({
    models: models.map((model) => describeCatalogModel(model, profiles, baselinePortraitModelId)),
    profiles,
    ...(isImageGenerator ? { layerizeAvailable: isWiroLayerizeAvailable() } : {}),
  });
});

export const POST = withOwnerAdmin(async (_user, req: NextRequest) => {
  const body = await readBody(req, createSchema);
  if (!body.ok) return body.response;
  const { slug, surfaces } = body.value;
  if (imageModelProvider(slug) === "fal") {
    return jsonError("image_model.provider_retired", "Fal image models are retired", 400);
  }

  if (slug === IMAGE_GENERATOR_LAYERIZE_MODEL || imageModelProvider(slug) === "wiro") {
    return jsonError("image_model.bench_only", "Wiro endpoints are already in the catalog", 400);
  }

  const [existing] = await db().select({ id: imageModels.id }).from(imageModels).where(eq(imageModels.slug, slug)).limit(1);
  if (existing) return jsonError("image_model.duplicate", `${slug} is already in the registry`, 409);

  // The one place this feature fails loudly instead of degrading: writing a row
  // we cannot render with would move the failure to render time, where it costs
  // a player-visible image instead of a form error.
  const probed = await replicateClient().probeReplicateModel(slug);
  if (!probed.ok) return jsonError("image_model.probe_failed", probed.error, 400);
  const probe = probed.probe;

  // A COMMUNITY model can only be run by version id: the bare-slug endpoint
  // (`/models/{owner}/{name}/predictions`) is official-models-only and 404s for
  // everything else. So pin it here rather than storing a row that saves
  // cleanly and then fails every render. Official models keep the bare slug and
  // go on tracking whatever Replicate publishes.
  const alreadyPinned = slug.includes(":");
  if (!probe.isOfficial && !alreadyPinned && !probe.versionId) {
    return jsonError(
      "image_model.unrunnable",
      `${slug} is a community model with no published version, so it cannot be run`,
      400,
    );
  }
  const storedSlug = !probe.isOfficial && !alreadyPinned ? `${slug}:${probe.versionId ?? ""}` : slug;

  // Re-check under the pinned name: the caller typed a bare slug, so the check
  // above could not have seen the row this add would collide with. Versions are
  // stable per model, so adding the same community model twice lands on the
  // same pinned slug and is caught here rather than at the unique index.
  if (storedSlug !== slug) {
    const [pinned] = await db()
      .select({ id: imageModels.id })
      .from(imageModels)
      .where(eq(imageModels.slug, storedSlug))
      .limit(1);
    if (pinned) return jsonError("image_model.duplicate", `${storedSlug} is already in the registry`, 409);
  }

  // A model that cannot edit can never serve the scene or variant surfaces, so
  // ticking those is silently a no-op rather than an error — the same rule the
  // pickers apply when listing.
  const row = {
    id: newId(),
    slug: storedSlug,
    label: body.value.label?.trim() || probe.label,
    // Everything the probe owns, in ONE spelling shared with the re-probe route —
    // including `probedVersionId`, the version those capability fields were read
    // from. Stored with them, not merely returned: a row whose capabilities have no
    // known version cannot later be diffed against a candidate version, which is the
    // whole basis of safe promotion.
    ...imageModelProbeFields(probe),
    // Uploaded file URLs are what all but one model wants; a wrapper that
    // cannot resolve them is found by running it, and switched on the row.
    referenceTransport: "file" as const,
    // The operator's own starting cap wins over the probe's prose-derived guess.
    maxReferences: body.value.maxReferences ?? probe.maxReferences,
    forPortrait: surfaces.includes("portrait"),
    forVariant: surfaces.includes("variant"),
    forScene: surfaces.includes("scene"),
    // Older clients submit production surfaces only. Keep their bench defaults.
    forImageGenerator: body.value.forImageGenerator,
    forImageLab: body.value.forImageLab,
    builtin: false,
    // New rows sort after the seeded set, whose sorts are 10..60.
    sort: 100,
  };
  await db().insert(imageModels).values(row);
  return jsonOk({ model: row, versionId: probe.versionId }, 201);
});
