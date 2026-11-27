import type { ImageModel } from "@vesper/image-system";
import {
  imageModelExecutionHints,
  MAX_TRIAL_PREDICTION_MS,
  preparePromptFor,
  type ImageRenderRuntimeFacts,
  type ProviderExecutionPolicy,
} from "@vesper/image-system/server";
import { disableSafetyChecker } from "../ai";

export { adapterRequestRefusals, prepareModelPrompt, preparePromptFor } from "@vesper/image-system/server";

/**
 * The deployment facts a plan needs, with this model's dialect joined to them.
 *
 * One function for every planning caller — the production render path and both
 * benches — because the safety setting and the dialect are read at the same
 * boundary for the same reason: the pure planner may read neither an
 * environment nor a package above it, so both arrive as values from here.
 */
export function imageRenderRuntimeFacts(model: ImageModel): ImageRenderRuntimeFacts {
  return { safetyCheckerDisabled: disableSafetyChecker(), ...preparePromptFor(model) };
}

/**
 * The bench lanes' starting budgets: eight minutes to start, three to render,
 * one recreation after a startup abort.
 *
 * These are the Image Generator's and the Image Lab's numbers, and deliberately
 * NOT production's — production lanes pass no policy at all and keep today's
 * single budget (owner ruling 2026-08-24). A bench exists to find out what a
 * model does, and a rarely-run endpoint's cold start is a queue wait rather
 * than evidence about the model; a lane serving a player cannot afford to be
 * that patient, and has no bench operator waiting to read the answer.
 */
const BENCH_STARTUP_BUDGET_MS = 8 * 60_000;
const BENCH_RENDER_BUDGET_MS = 3 * 60_000;
const BENCH_MAX_STARTUP_RETRIES = 1;

/**
 * How one bench prediction is watched: the lane's defaults, narrowed field-wise
 * by whatever this model's adapter has actually observed.
 *
 * **Field-wise, and only where the adapter states something.** An absent hint
 * means "the lane governs" (`ImageModelExecutionHints`) rather than zero
 * or unlimited, so a family that knows its cold start is long but knows nothing
 * about its render time contributes exactly the one number it has.
 *
 * **The sum is capped at {@link MAX_TRIAL_PREDICTION_MS}.** That constant is the
 * hard ceiling everything downstream already treats as the longest a single
 * render may legitimately take, and the transport deliberately does NOT clamp —
 * it takes the numbers as decided, because a lane that had already reasoned
 * about its budgets should not be silently overruled. So the ceiling is owned
 * here, where the reasoning happens. It is a CAP rather than a refusal because
 * a bench that renders under a shorter budget still produces evidence, while a
 * refusal produces none.
 *
 * The excess comes off the STARTUP phase, never the render phase. Startup is
 * queue and cold-boot time — waiting less only means giving up sooner on a
 * prediction that has not begun — while the render phase is the model actually
 * working, and shortening it turns a slow model into a false failure. A hint
 * absurd enough to spend the entire ceiling on rendering therefore leaves no
 * startup phase at all, and the transport reads a zero budget as unusable and
 * falls back to its legacy single budget — its own documented degradation, and
 * a better outcome than a render this function refused to describe.
 */
export function benchExecutionPolicy(model: ImageModel): ProviderExecutionPolicy {
  const hints = imageModelExecutionHints(model);
  const renderBudgetMs = Math.min(hints?.renderBudgetMs ?? BENCH_RENDER_BUDGET_MS, MAX_TRIAL_PREDICTION_MS);
  const startupBudgetMs = Math.min(
    hints?.startupBudgetMs ?? BENCH_STARTUP_BUDGET_MS,
    Math.max(0, MAX_TRIAL_PREDICTION_MS - renderBudgetMs),
  );
  return {
    startupBudgetMs,
    renderBudgetMs,
    maxStartupRetries: hints?.maxStartupRetries ?? BENCH_MAX_STARTUP_RETRIES,
  };
}
