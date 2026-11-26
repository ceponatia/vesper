import type { ImageInputBinding } from "../capabilities";
import type { ImageRenderIntent } from "./plan-image-render";

/**
 * The ceiling of the generated-seed range when the version's binding declares
 * no maximum: 2^31 − 1, the widest span every seed-taking provider input in the
 * probed set accepts (signed 32-bit), and comfortably within the normalized
 * contract's non-negative integer.
 */
const DEFAULT_SEED_MAX = 2 ** 31 - 1;

/**
 * A uniform random integer inside the binding's declared range, floored at zero
 * (the normalized contract refuses a negative seed — some providers use `-1` as
 * a second spelling of "random", and two spellings of random is how a replayed
 * attempt stops being reproducible). Null when the declared range admits no
 * such integer — then nothing is generated and the run is honestly unseeded.
 */
function randomSeedWithin(binding: ImageInputBinding, random: () => number): number | null {
  const minimum = Math.max(0, Math.ceil(binding.minimum ?? 0));
  const maximum = Math.floor(Math.min(binding.maximum ?? DEFAULT_SEED_MAX, Number.MAX_SAFE_INTEGER));
  if (maximum < minimum) return null;
  return minimum + Math.floor(random() * (maximum - minimum + 1));
}

/**
 * Resolve the seed this render runs under — the ONE place randomness enters the
 * render path, kept here because the compile step is pure and a plan that
 * rolled its own dice could never be fingerprinted or replayed.
 *
 * An explicit `controls.seed` always wins, whatever the policy: it is either a
 * caller replaying a stored composition or a request that deserves to be
 * honoured verbatim. Otherwise a `random`-policy profile draws a fresh seed —
 * but only when the active version's probed bindings declare a seed field,
 * because a generated number the mapper would immediately drop records a seed
 * the provider never saw as if it shaped the image. An explicitly PINNED render
 * (`intent.versionId`) draws nothing either: the row's probed bindings describe
 * the ACTIVE version, not the pin, so a drawn number would be validated against
 * a range the pinned version never declared. `reuse_source` and `caller`
 * resolve nothing here (the source seed and the caller's seed both arrive as
 * the explicit value when they exist at all); unresolved, they surface as the
 * compile step's `seedPolicy` drop.
 */
export function resolveIntentSeed(intent: ImageRenderIntent, random: () => number): { intent: ImageRenderIntent; seed: number | null } {
  const explicit = intent.controls?.seed;
  if (explicit !== undefined) return { intent, seed: explicit };
  if (intent.versionId) return { intent, seed: null };
  const { profile, model } = intent.profile;
  if (profile.controlDefaults.seedPolicy !== "random") return { intent, seed: null };
  const binding = model.advancedCapabilities.controls.seed;
  if (!binding) return { intent, seed: null };
  const seed = randomSeedWithin(binding, random);
  if (seed === null) return { intent, seed: null };
  return { intent: { ...intent, controls: { ...intent.controls, seed } }, seed };
}
