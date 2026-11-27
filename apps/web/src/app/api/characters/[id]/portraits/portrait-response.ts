import { z } from "zod";
import { imageRunReportSchema } from "@vesper/image-system";
import { portraitVariantKindSchema } from "@/contracts";
import { toPublicEntityImage } from "@/server/api";
import { AVATAR_REPLAY_REFUSAL_TEXT, imageOutputRecoverable, type ImageRow } from "@/server/images";

const identity = z.string().max(200).regex(/^[\w][\w./:-]*$/).refine((value) => !value.includes("://"));
const optionalId = identity.optional().catch(undefined);
const safeErrors = new Set([
  ...Object.values(AVATAR_REPLAY_REFUSAL_TEXT),
  "no image model is registered for portraits",
  "the avatar's visual cut could not be assembled",
  "image storage quota reached",
]);

const portraitMeta = z.object({
  source: z.literal("upload").optional().catch(undefined),
  style: z.enum(["realistic", "stylized"]).optional().catch(undefined),
  demo: z.boolean().optional().catch(undefined),
  model: optionalId,
  variantKind: portraitVariantKindSchema.optional().catch(undefined),
  width: z.number().optional().catch(undefined),
  height: z.number().optional().catch(undefined),
  retry: z.object({
    mode: z.enum(["new_variation", "same_composition"]),
    sourceImageId: optionalId,
    seed: z.number().optional(),
    pinnedVersionId: identity.nullable().optional().catch(undefined),
  }).optional().catch(undefined),
  candidates: z.object({ group: identity, index: z.number(), of: z.number() }).optional().catch(undefined),
  request: z.object({ id: identity, candidates: z.number() }).optional().catch(undefined),
  render: z.object({
    seed: z.number().nullable().optional().catch(undefined),
    modelId: optionalId,
    modelSlug: optionalId,
    profileId: optionalId,
    requestedVersionId: identity.nullable().optional().catch(undefined),
    executedVersionId: identity.nullable().optional().catch(undefined),
  }).optional().catch(undefined),
  runReport: imageRunReportSchema.optional().catch(undefined),
  error: z.string().optional().catch(undefined),
}).catch({});

export function toOwnerPortrait(row: ImageRow & { recoverable?: boolean }) {
  const { error, runReport, ...meta } = portraitMeta.parse(row.meta);
  const report = runReport?.runId === row.id ? runReport : undefined;
  const failure = report?.diagnostics.at(-1);
  const publicError = error && safeErrors.has(error)
    ? error
    : report?.outcome === "failed" || report?.outcome === "refused"
      ? failure?.message
      : undefined;
  return {
    ...toPublicEntityImage(row),
    status: row.status,
    favorite: row.favorite,
    bytes: row.bytes,
    prompt: row.prompt,
    sourceImageId: row.sourceImageId,
    recoverable: row.recoverable ?? imageOutputRecoverable(row),
    meta: {
      ...meta,
      ...(report ? { runReport: report } : {}),
      ...(error ? { error: publicError ?? "Portrait generation failed." } : {}),
    },
  };
}
