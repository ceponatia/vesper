import {
  createReplicateClient,
  DEFAULT_PREDICTION_TIMEOUT_MS,
  MAX_PREDICTION_TIMEOUT_MS,
  MIN_PREDICTION_TIMEOUT_MS,
  type ReplicateClient,
  type ReplicateConfig,
  type ReplicatePreprocessorRequest,
  previewRegistryModelInput,
} from "@vesper/image-system/server/replicate";
import { imageAspectInputField, imageModelProvider } from "@vesper/image-system/catalog";
import type { ImageModel } from "@vesper/image-system";
import type { ImageRenderPolicy } from "@vesper/image-system/server";
import { hasWiro, previewWiroInput } from "./wiro";
import { hasCivitai } from "./civitai-runtime";
import {
  civitaiImageModelSentShape,
  previewCivitaiImageModelRequest,
  runCivitaiImageModel,
} from "./civitai-lanes";

/**
 * The application's provider-dispatched image registry runtime.
 *
 * Replicate remains the default transport and owns preprocessors/schema probes.
 * Civitai registry identities are intercepted at the registry render seam, so
 * callers continue to use one `runRegistryImageModel` method and provider-specific
 * credentials stay at the application boundary. Retired Fal identities fail closed here to
 * preserve their recorded provider provenance without permitting new renders.
 *
 * That single snapshot is what makes the Replicate safety posture single-source.
 * The render kernel fingerprints a plan with `disableSafetyChecker()` and the
 * Replicate payload builder writes `client.safetyCheckerDisabled`; because both
 * are the same resolved value, a process cannot hash one posture and send another.
 * Civitai owns no equivalent toggle here: its zero-cost
 * preflight reports whether the authenticated account may run the selected
 * mature resources, and the Civitai transport refuses before Buzz spend when it
 * may not.
 */

let client: ReplicateClient | null = null;
let routedClient: ReplicateClient | null = null;

/**
 * Read the deployment's Replicate settings.
 *
 * Behavior is the transport's historical behavior, moved rather than changed:
 *
 * - a missing or blank token means the provider is unavailable;
 * - `REPLICATE_SAFE_MODE === "true"` keeps the provider's safety checker on;
 *   every other value (including unset) disables it, which is the controlled
 *   environment's default;
 * - the prediction budget is honored only when finite and at least 30 seconds,
 *   is clamped at 30 minutes, and otherwise falls back to five minutes.
 */
export function resolveReplicateConfig(): ReplicateConfig {
  const token = process.env.REPLICATE_API_TOKEN?.trim();
  const requested = Number(process.env.REPLICATE_PREDICTION_TIMEOUT_MS);
  return {
    apiToken: token ? token : null,
    safetyCheckerDisabled: process.env.REPLICATE_SAFE_MODE !== "true",
    predictionTimeoutMs:
      Number.isFinite(requested) && requested >= MIN_PREDICTION_TIMEOUT_MS
        ? Math.min(requested, MAX_PREDICTION_TIMEOUT_MS)
        : DEFAULT_PREDICTION_TIMEOUT_MS,
  };
}

/**
 * The process's configured image registry client, preserving Replicate's public
 * client surface while routing exact non-Replicate model identities at render
 * time.
 *
 * A concrete object rather than a Proxy on purpose: all three methods stay
 * contextually typed as `ReplicateClient`, which keeps provider dispatch under
 * the repository's no-unsafe-any lint rule.
 *
 * Lazily rather than at module import: Next loads server modules while building
 * and analyzing routes, when runtime secrets are absent, and a snapshot taken
 * then would describe the build machine rather than the deployment.
 */
export function replicateClient(): ReplicateClient {
  client ??= createReplicateClient(resolveReplicateConfig());
  if (routedClient) return routedClient;

  const target = client;
  routedClient = {
    configured: target.configured || hasCivitai(),
    safetyCheckerDisabled: target.safetyCheckerDisabled,
    runRegistryImageModel: async (model, request, sink) => {
      const provider = imageModelProvider(model.slug);
      // Every Civitai-provider row goes through the one Civitai entry, which
      // picks the lane from the slug and the captured version.
      if (provider === "civitai") return runCivitaiImageModel(model, request);
      if (provider === "fal") return { ok: false, error: "Fal image models are disabled" };
      if (provider === "wiro") return { ok: false, error: "Wiro models require Image Generator task tracking" };
      return target.runRegistryImageModel(model, request, sink);
    },
    runReplicatePreprocessor: (request) => target.runReplicatePreprocessor(request),
    probeReplicateModel: (slug) => target.probeReplicateModel(slug),
  };
  return routedClient;
}

/** Whether this deployment can reach Replicate at all. */
export function hasReplicate(): boolean {
  client ??= createReplicateClient(resolveReplicateConfig());
  return client.configured;
}

/** Run the Lab's separately pinned pose or depth extraction. */
export function runPinnedImageControlPreprocessor(request: ReplicatePreprocessorRequest) {
  return replicateClient().runReplicatePreprocessor(request);
}

/** Whether the credential for this model's actual provider is configured. */
export function hasImageProviderForModel(model: Pick<ImageModel, "slug"> | string): boolean {
  const slug = typeof model === "string" ? model : model.slug;
  switch (imageModelProvider(slug)) {
    case "civitai":
      return hasCivitai();
    case "wiro":
      return hasWiro();
    case "fal":
      return false;
    case "replicate":
      return hasReplicate();
  }
}

/** Whether this deployment has at least one image transport configured. */
export function hasAnyImageProvider(): boolean {
  return hasCivitai() || hasReplicate() || hasWiro();
}

/** Stable persisted identity for the provider-qualified registry model. */
export function qualifiedImageModelIdentity(model: Pick<ImageModel, "slug"> | null | undefined): string {
  if (!model) return "replicate/none";
  return `${imageModelProvider(model.slug)}/${model.slug}`;
}

export interface PreviewImageModelRequest {
  model: ImageModel;
  prompt: string;
  referenceCount: number;
  controlReferences?: readonly { field: string; arity: "single" | "array"; count: number }[];
  aspect: string | null;
  controlInput?: Record<string, unknown>;
  policy?: ImageRenderPolicy;
}

/** Provider-dispatched wire preview beside the provider-dispatched actual send. */
export interface PreviewedImageModelRequest {
  request: Record<string, unknown>;
  sentShape: ImageModelSentShape;
}

export interface ImageModelSentShape {
  field: string | null;
  value: unknown;
}

/**
 * The generic descriptor gate validates provider input fields. Civitai's v2
 * transport wraps those fields in a workflow envelope, so expose the one step
 * input here instead of making the application duplicate provider knowledge.
 */
export function providerInputRequest(
  model: Pick<ImageModel, "slug">,
  request: Record<string, unknown>,
): Record<string, unknown> {
  if (imageModelProvider(model.slug) !== "civitai") return request;
  const steps = request.steps;
  if (!Array.isArray(steps)) return request;
  const step: unknown = steps[0];
  if (typeof step !== "object" || step === null || Array.isArray(step)) return request;
  const input = (step as Record<string, unknown>).input;
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : request;
}

/**
 * The provider field/value pair the final transport writes for image shape.
 *
 * `referenceCount` matters where the operation changes the shape field — Qwen
 * Image 2.1 on Civitai sends a size to create and a pixel budget to edit — and
 * is read as zero when absent.
 */
export function imageModelSentShape(input: {
  model: ImageModel;
  aspect: string | null;
  controlInput?: Readonly<Record<string, unknown>>;
  referenceCount?: number;
}): ImageModelSentShape {
  const provider = imageModelProvider(input.model.slug);
  if (provider === "civitai") return civitaiImageModelSentShape(input);
  if (provider === "fal" || provider === "wiro") return { field: null, value: null };
  return {
    field: input.aspect === null ? null : imageAspectInputField(input.model),
    value: input.aspect,
  };
}

/** A retired provider has no request to preview. */
export function previewImageModelRequest(input: PreviewImageModelRequest): PreviewedImageModelRequest | null {
  const provider = imageModelProvider(input.model.slug);
  if (provider === "civitai") {
    return { request: previewCivitaiImageModelRequest(input), sentShape: imageModelSentShape(input) };
  }
  if (provider === "fal") return null;
  if (provider === "wiro") {
    return { request: previewWiroInput(input), sentShape: imageModelSentShape(input) };
  }
  return {
    request: previewRegistryModelInput({ ...input, safetyCheckerDisabled: disableSafetyChecker() }),
    sentShape: imageModelSentShape(input),
  };
}

/**
 * Whether generated Replicate images bypass the provider's safety checker.
 *
 * Anything that fingerprints what a Replicate render sends asks THIS, the same
 * value the payload builder writes — otherwise the fingerprint would describe a
 * stored placeholder while the provider received the deployment's answer.
 */
export function disableSafetyChecker(): boolean {
  client ??= createReplicateClient(resolveReplicateConfig());
  return client.safetyCheckerDisabled;
}

/**
 * Drop the memoized clients so the next call re-reads the environment.
 *
 * For tests that need to run under a different deployment posture than the one
 * the first call happened to resolve. Production never calls it: one process,
 * one snapshot.
 */
export function resetReplicateRuntimeForTesting(): void {
  client = null;
  routedClient = null;
}
