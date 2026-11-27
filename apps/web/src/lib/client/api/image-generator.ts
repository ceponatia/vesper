import { z } from "zod";
import {
  type ImageGeneratorCreateRunRequest,
  imageGeneratorRunSchema,
} from "@/contracts/images/image-generator";
import type { ImageGeneratorLayerizeRequest } from "@/contracts/images/image-generator-layerize";
import {
  imageGeneratorUploadSchema,
  type ImageGeneratorUploadRequest,
} from "@/contracts/images/image-generator-upload";

import { apiDelete, apiGet, apiPost, withQuery } from "./http";
import { listOf } from "./shared";

// ---------------------------------------------------------------------------
// Image Generator — the raw prompt/model bench beside the lab, admin-only like it
// ---------------------------------------------------------------------------

const IMAGE_GENERATOR_API_ROOT = "/api/admin/self/image-generator";

export const imageGeneratorApi = {
  uploads: {
    /**
     * Every reference/control image uploaded directly to the bench — never a
     * run's own output (#635) — newest first.
     */
    list: () =>
      apiGet(
        listOf(imageGeneratorUploadSchema, "uploads"),
        `${IMAGE_GENERATOR_API_ROOT}/uploads`,
      ),
    /** Store one local raster and return the ready owner-scoped image id. */
    create: (body: ImageGeneratorUploadRequest) =>
      apiPost(
        z.object({ imageId: z.string().min(1) }),
        `${IMAGE_GENERATOR_API_ROOT}/uploads`,
        body,
      ),
    /** Delete one uploaded reference — DB row and on-disk file both removed. */
    remove: (imageId: string) =>
      apiDelete(`${IMAGE_GENERATOR_API_ROOT}/uploads/${imageId}`),
    /**
     * Delete several uploaded references — the panel's multi-select delete.
     * `inUse` lists the ones a run still records as an input, which stay; an
     * id that is not this admin's upload is in neither list.
     */
    removeMany: (ids: string[]) =>
      apiPost(
        z.object({
          deleted: z.array(z.string()).catch([]),
          inUse: z.array(z.string()).catch([]),
        }),
        `${IMAGE_GENERATOR_API_ROOT}/uploads/delete`,
        { ids },
      ),
  },
  runs: {
    /** Latest first; `limit` defaults server-side to 50. */
    list: (limit?: number) =>
      apiGet(
        listOf(imageGeneratorRunSchema, "runs"),
        withQuery(`${IMAGE_GENERATOR_API_ROOT}/runs`, { limit }),
      ),
    /** Records the run and starts its render; the row comes back `pending`/`running`. */
    create: (body: ImageGeneratorCreateRunRequest) =>
      apiPost(
        z.object({ run: imageGeneratorRunSchema }),
        `${IMAGE_GENERATOR_API_ROOT}/runs`,
        body,
      ),
    layerize: (body: ImageGeneratorLayerizeRequest) =>
      apiPost(
        z.object({ run: imageGeneratorRunSchema }),
        `${IMAGE_GENERATOR_API_ROOT}/runs/layerize`,
        body,
      ),
    layerizeManifestUrl: (runId: string) =>
      `${IMAGE_GENERATOR_API_ROOT}/runs/${runId}/layerize/manifest`,
    detail: (runId: string) =>
      apiGet(
        z.object({ run: imageGeneratorRunSchema }),
        `${IMAGE_GENERATOR_API_ROOT}/runs/${runId}`,
      ),
    /**
     * Recover one failed pass's paid-for render with no new prediction; free.
     * The server answers the updated run on success, or a refusal whose
     * `error.code` names what happened (`busy`, `expired`, `unavailable`,
     * `ineligible`, `not_found`) for the caller's own toast.
     */
    recoverOutput: (runId: string, index: number) =>
      apiPost(
        z.object({ run: imageGeneratorRunSchema }),
        `${IMAGE_GENERATOR_API_ROOT}/runs/${runId}/outputs/${index}/recover`,
      ),
    retryWiroCleanup: (runId: string) =>
      apiPost(
        z.object({ run: imageGeneratorRunSchema }),
        `${IMAGE_GENERATOR_API_ROOT}/runs/${runId}/wiro-cleanup`,
      ),
    discardFailedRun: (runId: string) =>
      apiPost(
        z.object({ ok: z.literal(true) }),
        `${IMAGE_GENERATOR_API_ROOT}/runs/${runId}/discard`,
        { confirmed: true },
      ),
    /** Hard-deletes the run and its hidden output. */
    remove: (runId: string) =>
      apiDelete(`${IMAGE_GENERATOR_API_ROOT}/runs/${runId}`),
    /**
     * Hard-deletes several runs and their hidden outputs — the run list's
     * multi-select delete. Ids that are not this admin's are silently absent
     * from `deleted`, so the count is what actually went away.
     */
    removeMany: (ids: string[]) =>
      apiPost(
        z.object({
          deleted: z.number().catch(0),
          outputImagesRemoved: z.number().catch(0),
        }),
        `${IMAGE_GENERATOR_API_ROOT}/runs/delete`,
        { ids },
      ),
  },
};
