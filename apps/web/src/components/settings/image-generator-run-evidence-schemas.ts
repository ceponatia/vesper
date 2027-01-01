import { z } from "zod";

/**
 * The attempt record's display shape, read leniently: the stored bag is loose
 * on the wire (a newer deploy may write more), so each branch degrades alone
 * and an unparseable record costs only the structured rows — the raw JSON
 * beneath still shows everything.
 */
export const attemptViewSchema = z.object({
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
export const effectiveRequestViewSchema = z.object({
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
export const runResultViewSchema = z.object({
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

export type ImageGeneratorRunResultView = ReturnType<typeof runResultViewSchema.safeParse> | null;

/**
 * One created prediction's display shape, read on the same lenient terms as the
 * records above: the elements ARE the transport's own attempt records, so a
 * field a newer deploy added must cost nothing and a malformed element must
 * cost only its own line.
 */
export const providerAttemptViewSchema = z.object({
  predictionId: z.string().catch(""),
  outcome: z.string().catch(""),
  queuedMs: z.number().nullable().catch(null).default(null),
  renderMs: z.number().nullable().catch(null).default(null),
});
