import { z } from "zod";
import { imageResolutionTierSchema } from "@vesper/image-core";

// Report fields are deliberately closed. Provider payloads, messages and handles
// stay on the execution side, even when a stored report is read back later.
const identifier = z.string().max(200).regex(/^[\w][\w./:-]*$/).refine((value) => !value.includes("://"));
const optionalId = identifier.nullable().catch(null);
const ms = z.number().nonnegative();
const diagnosticMessages = {
  "image.host_precondition": "The host refused the image request before contacting the provider.",
  "image.host_placeholder": "The host generated a local placeholder without contacting an image provider.",
  "image.endpoint_unconfigured": "The selected image provider is unavailable in this deployment.",
  "image.endpoint_unavailable": "This image endpoint has no executable provider binding.",
  "image.run_id_invalid": "Supply a stable image run identifier before running this operation.",
  "image.version_unpinned": "Supply the catalog model's exact provider version.",
  "image.request_invalid": "Choose a positive, finite width-to-height ratio.",
  "image.operation_unsupported": "Choose an endpoint that supports this image operation.",
  "image.reference_required": "Supply a reference image for this edit.",
  "image.receipt_required": "Configure a durable receipt recorder for this endpoint before running it.",
  "image.receipt_unacknowledged": "The provider receipt could not be saved. Reconcile the existing run before generating again.",
  "image.prepare_failed": "The image controls could not be resolved. Check the endpoint and its control configuration.",
  "image.output_undelivered": "The provider produced an image whose download failed. Recover the existing output.",
  "image.provider_failed": "The selected provider could not deliver an image.",
  "image.provider_rejected": "The selected provider rejected the image request.",
  "image.provider_billing": "Check the selected provider's billing configuration.",
  "image.submit_unconfirmed": "Submission could not be confirmed. Check the existing provider run before generating again.",
  "image.endpoint_rejected": "The endpoint could not send the planned image inputs. Check its bindings and limits.",
  "image.references_trimmed": "The plan omitted references outside the endpoint's selected roles or limits.",
  "image.references_renumbered": "The plan changed the position of a reference.",
  "image_profile.required_reference_missing": "Supply the reference roles required by this endpoint.",
  "image_profile.required_reference_dropped": "Choose an endpoint that can send every required reference.",
  "image_profile.required_control_input_missing": "Supply the control images required by this endpoint.",
  "image_profile.prompt_strategy_unsupported": "Choose an endpoint with a supported prompt strategy.",
  "image_profile.lora_binding_not_sent": "Check the endpoint's LoRA bindings.",
} as const;

export type ImageRunDiagnosticCode = keyof typeof diagnosticMessages;

export function runDiagnostic(code: ImageRunDiagnosticCode) {
  return { code, message: diagnosticMessages[code] };
}

const diagnostic = z.object({ code: z.enum(Object.keys(diagnosticMessages) as ImageRunDiagnosticCode[]) })
  .transform(({ code }) => runDiagnostic(code));
const outcome = z.enum(["succeeded", "failed", "canceled", "aborted_before_start", "startup_timeout", "render_timeout"]);
const attempt = z.object({ outcome, queuedMs: ms.optional().catch(undefined), renderMs: ms.optional().catch(undefined) });
const identity = z.object({ provider: optionalId, model: optionalId, revision: optionalId });
const dimensions = z.object({ width: z.number().positive(), height: z.number().positive() });

export const reportPlannedControlsSchema = z.object({
  seed: z.number().optional().catch(undefined),
  guidance: z.number().optional().catch(undefined),
  steps: z.number().optional().catch(undefined),
  editStrength: z.number().optional().catch(undefined),
  outputCount: z.number().optional().catch(undefined),
  coherentSet: z.boolean().optional().catch(undefined),
  thinkingMode: z.boolean().optional().catch(undefined),
  fastMode: z.boolean().optional().catch(undefined),
  resolution: imageResolutionTierSchema.optional().catch(undefined),
  width: z.number().optional().catch(undefined),
  height: z.number().optional().catch(undefined),
}).catch({});

export const imageRunReportSchema = z.object({
  runId: optionalId,
  operation: z.enum(["generate", "edit"]).nullable().catch(null),
  selection: z.object({
    requested: optionalId,
    requestedRevision: optionalId,
    resolution: z.enum(["default", "honored", "fallback", "unresolved"]),
    endpointId: optionalId,
    modelId: optionalId,
    resolved: identity,
    actual: identity.nullable(),
  }),
  outcome: z.enum(["refused", "failed", "succeeded", "skipped"]),
  planned: z.object({
    aspect: z.number().nullable(),
    seed: z.number().nullable().catch(null),
    referenceRoles: z.array(identifier),
    controls: reportPlannedControlsSchema,
    droppedControls: z.array(z.object({ control: identifier, reason: identifier })).catch([]),
  }).nullable(),
  submission: z.object({
    state: z.enum(["not_sent", "confirmed", "unknown"]),
    count: z.number().int().nonnegative().nullable(),
    referenceRoles: z.array(identifier).nullable(),
    shape: z.object({
      field: optionalId,
      value: z.union([z.string().regex(/^[\w.:* -]{1,40}$/), z.number()]).nullable().catch(null),
    }).nullable(),
  }),
  attempts: z.array(attempt).catch([]),
  outputDimensions: dimensions.nullable().catch(null),
  durationMs: ms,
  usage: z.array(z.object({ amount: z.number().nonnegative(), unit: identifier })).nullable().catch(null),
  cost: z.discriminatedUnion("source", [
    z.object({ source: z.literal("unknown"), amount: z.null(), unit: z.null() }),
    z.object({
      source: z.enum(["reported", "estimated"]),
      amount: z.number().nonnegative(),
      unit: identifier,
    }),
  ]).catch({ source: "unknown", amount: null, unit: null }),
  diagnostics: z.array(diagnostic),
});

export type ImageRunReport = z.output<typeof imageRunReportSchema>;
