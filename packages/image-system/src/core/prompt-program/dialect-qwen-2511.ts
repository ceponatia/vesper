import type { DiagnosticSink } from "@vesper/contracts";
import {
  type ImagePromptBudget,
  type ImagePromptSegment,
  joinImagePromptSegments,
  reportImagePromptEmissionTrim,
  weakestOptionalImagePromptSegment,
} from "../render-intent/prompt-segments";
import { groupedSegments } from "./dialect-qwen-2511/grouped-emission";
import { renderClaim } from "./dialect-qwen-2511/render-claim";
import { registerFor, type RenderState, subjectVoices } from "./dialect-qwen-2511/render-state";
import {
  compileDialectClaims,
  type ImageCompiledNegativePrompt,
  type ImageCompiledPositivePrompt,
  type ImageDialectNegativeInput,
  type ImageDialectPositiveInput,
  type ImageDialectReference,
  type ImagePromptDialectDefinition,
  registerImagePromptDialect,
} from "./dialects";
import { createSceneStagingSurfaceLog } from "./scene-staging-surfaces";

// 2511-specific implementation map (all under dialect-qwen-2511/):
// - reference-binding.ts: numbered image assignments and identity/look locks.
// - render-state.ts: subject voices and per-pass state.
// - render-claim.ts: pre-fit claim segments and priorities.
// - grouped-emission.ts: post-fit sentence bands, using only surviving claims.
// This entrypoint owns budget passes, public exports and registration.

export {
  QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK,
  QWEN_2511_MULTI_REFERENCE_IDENTITY_LOCK,
  QWEN_2511_GROUPED_REFERENCE_IDENTITY_LOCK,
  QWEN_2511_SINGLE_REFERENCE_CURRENT_LOOK_LOCK,
  QWEN_2511_MULTI_REFERENCE_CURRENT_LOOK_LOCK,
  QWEN_2511_GROUPED_REFERENCE_CURRENT_LOOK_LOCK,
  QWEN_2511_APPEARANCE_MOVED_NOTICE,
  QWEN_2511_GROUPED_APPEARANCE_MOVED_NOTICE,
  QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK_HAIR_CONCEALED,
  QWEN_2511_MULTI_REFERENCE_IDENTITY_LOCK_HAIR_CONCEALED,
  currentLookLockScope,
  type CurrentLookLockScope,
  currentLookLockCoversSubject,
} from "./dialect-qwen-2511/reference-binding";

/**
 * `qwen/qwen-image-edit-2511` — the delta-first instruction-edit dialect.
 *
 * Three endpoint facts shape everything here:
 *
 * 1. **It is an EDIT model.** Its `prompt` is "Text instruction on how to edit
 *    the given image" (probed schema, drizzle/0119), its reference input is
 *    required, and it cannot generate from text alone. So the compile is
 *    delta-first, in the research doc's order: the subject bound to its numbered
 *    image, the one requested change, the limited preserve set, and any
 *    geometry/canvas permission — never a broad "preserve everything" clause,
 *    which is the wording the research blames for Qwen's squashed-figure
 *    geometry failure when it fights a requested pose or framing change.
 * 2. **Numbered references are a FAMILY behavior** (owner ruling 2026-08-24):
 *    Qwen Edit's own multi-image guidance asks callers to identify images by
 *    number and assign each an explicit purpose, so this dialect declares
 *    `numbered_images` and writes `Image N …` assignments from the final send
 *    order — never from the order a lane supplied.
 * 3. **The probed endpoint has NO negative field** (drizzle/0119: its inputs
 *    are prompt, image, aspect_ratio, seed, go_fast, lora_*, output_*,
 *    disable_safety_checker). Per the owner ruling of 2026-08-29 the dialect
 *    declares `unsupported` and every compiled exclusion drops with a recorded
 *    transport reason.
 *
 * **The family's guidance is fluent prose, and this dialect writes it (#544).**
 * Qwen's own prompt guidance for the family asks for connected sentences in the
 * order subject, appearance, clothing and hair, pose, environment — not a list.
 * One claim per sentence produced the opposite: a representative scene compiled
 * 38 sentences that named the same character 28 times, and repetition plus a
 * display name beside a reference image are both identity cues competing with
 * the photograph the endpoint was given. So this dialect RENDERS per claim (the
 * fitter still decides what a budget squeeze keeps, over the same per-claim
 * segments as before) and then EMITS in groups: the subject is bound to its
 * image once, referred to by pronoun afterwards, and described in a few grouped
 * sentences. See `groupOf` in grouped-emission.ts for the order and
 * `SubjectVoice` in render-state.ts for the naming rule.
 *
 * The identity lock (owner ruling 2026-08-29): the compiled `subject.identity`
 * claim is worded here and nowhere else — the render kernel's the image-system model adapters
 * quirk that once rewrote a lane-side sentence into frozen bytes retired with
 * the lane prose (#251), so a prompt reaches the provider exactly as it was
 * compiled and hashed, and the lock is free to merge into the binding sentence.
 */
const DIALECT_ID = "qwen_2511_delta_edit" as const;

/** One whole compile of this dialect: render, fit, and emit as grouped prose. */
interface EmissionPass {
  readonly compiled: ImageCompiledPositivePrompt;
  /** The grouped sentences — what the provider receives. */
  readonly segments: ImagePromptSegment[];
  readonly text: string;
}

/**
 * Render every claim this pass still affords, fit the per-claim segments to
 * `budget`, and emit the survivors as grouped prose.
 *
 * State is created HERE and never escapes: the emit-once and slot-consumption
 * rules are per-render facts, and state leaking across passes would make the
 * second pass over one claim list differ from the first — which is the same
 * determinism guarantee that forbids it leaking across compiles.
 *
 * A claim id in `surrendered` renders NOTHING, which is how the advisory loop
 * spends one: the shared compile step records an unrendered claim as dropped,
 * with the claim id every other drop carries, so a squeeze is visible in
 * `droppedClaimIds` exactly as the fitter's own removals are. Only optional
 * claims are ever named, so the mandatory floor is untouched.
 */
function emissionPass(
  input: ImageDialectPositiveInput,
  surrendered: ReadonlySet<string>,
  budget: ImagePromptBudget,
  sink: DiagnosticSink | undefined,
): EmissionPass {
  const voices = subjectVoices(input);
  const soleVoice = voices.size === 1 ? ([...voices.values()][0] ?? null) : null;
  const state: RenderState = {
    lockEmitted: false,
    lockClaimId: null,
    takenSlots: new Set<number>(),
    slots: new Map<string, ImageDialectReference>(),
    voices,
    soleVoice,
    register: registerFor(input),
  };
  const surfaces = createSceneStagingSurfaceLog();
  const compiled = compileDialectClaims({
    claims: input.claims,
    render: (claim) => (surrendered.has(claim.id) ? null : renderClaim(claim, input, state, surfaces)),
    surfaces,
    budget,
    ...(sink === undefined ? {} : { sink }),
  });
  const segments = groupedSegments(input.claims, state, compiled.segments);
  return { compiled, segments, text: joinImagePromptSegments(segments) };
}

/**
 * Compile, fitting the prose this dialect ACTUALLY EMITS rather than the
 * per-claim form it renders on the way there.
 *
 * The two lengths are far apart, and always in the same direction: a dozen
 * one-fact sentences ("She has hair color: dark brown." "She has hair length:
 * mid back.") become one clause list inside one sentence, and the scene fixture
 * loses roughly a third of its characters to the regrouping. Fitting the
 * expanded form against the row's 1300-character advisory therefore trimmed
 * optional appearance and setting claims out of prompts that fit comfortably
 * once grouped — a real loss of detail, paid for a length the provider never saw.
 *
 * So the advisory is measured where it means something. A pass with NO budget
 * gives the grouped text; if it fits, nothing is dropped at all. If it does not,
 * the weakest optional claim is surrendered — by
 * {@link weakestOptionalImagePromptSegment}, the fitter's own rule, so a squeeze
 * chooses the same victim it always would — and the prose is regrouped, until it
 * fits or no optional claim is left. Each surrender is recorded as a dropped
 * claim and reported once.
 *
 * The HARD ceiling keeps the existing path. It is a provider error rather than a
 * quality hint, it is the only limit that may compress a mandatory segment, and
 * that compression is defined over the per-claim segments — so the final pass
 * hands the fitter the ceiling and nothing else, after the advisory loop has
 * already decided what optional material there is to spend. No Qwen row declares
 * one today.
 *
 * Deterministic: the loop reads only the input and its own accumulated set, and
 * every pass starts from fresh state, so two compiles of one digest agree.
 */
function compilePositive(input: ImageDialectPositiveInput): ImageCompiledPositivePrompt {
  const advisory = input.budget.recommendedCharacters;
  const surrendered = new Set<string>();
  const spent: ImagePromptSegment[] = [];
  if (advisory !== undefined) {
    // Bounded by construction: every round adds one claim id to a set it never
    // removes from, and stops as soon as no optional segment is left to name.
    // The diagnostics of a trial pass are discarded — an operator wants the
    // events of the compile that shipped, not one per attempt — so the sink is
    // withheld until the final pass below.
    for (;;) {
      const trial = emissionPass(input, surrendered, {}, undefined);
      if (trial.text.length <= advisory) break;
      const weakest = weakestOptionalImagePromptSegment(trial.compiled.segments);
      if (weakest === null) break;
      const claimId = weakest.source;
      if (claimId === undefined || surrendered.has(claimId)) break;
      surrendered.add(claimId);
      spent.push(weakest);
    }
  }
  const ceiling = input.budget.maxCharacters;
  const emitted = emissionPass(
    input,
    surrendered,
    ceiling === undefined ? {} : { maxCharacters: ceiling },
    input.sink,
  );
  reportImagePromptEmissionTrim(spent, emitted.text.length, input.budget, input.sink);
  return { ...emitted.compiled, segments: emitted.segments, text: emitted.text };
}

/** The reason every exclusion drops on this endpoint. */
const NO_NEGATIVE_FIELD = "endpoint_has_no_negative_field";

/**
 * Compile the negative channel — which on this endpoint means dropping all of
 * it, because there is nowhere for it to go: the probed Replicate schema
 * (drizzle/0119) exposes no negative input of any kind. That distinguishes this
 * endpoint from its sibling 2512, whose field exists and is ignored — two
 * different facts, two different recorded reasons.
 *
 * Every constraint drops with the reason above and the drop is RECORDED, so an
 * operator can still see exactly what this render would have excluded on an
 * endpoint that could carry it. The version gate's own
 * `no_negative_field_on_version` never fires here — nothing is compiled as
 * `dedicated_field` for it to rewrite.
 *
 * What is deliberately NOT done (owner ruling 2026-08-29): no inline and no
 * positive-replacement transport. The research names replacement language as a
 * possibility for this endpoint, but whether affirmative wording achieves what
 * a field would is an evidence question only a fixed trial can answer, and
 * until one does this dialect states the honest `unsupported`.
 */
function compileNegative(input: ImageDialectNegativeInput): ImageCompiledNegativePrompt {
  return {
    text: null,
    replacementClaims: [],
    inlineText: [],
    outcomes: input.constraints.map((constraint) => ({
      constraintId: constraint.id,
      transport: { kind: "dropped", reason: NO_NEGATIVE_FIELD },
    })),
  };
}

export const qwenImageEdit2511Dialect: ImagePromptDialectDefinition = {
  id: DIALECT_ID,
  positiveSyntax: "natural_language",
  // No negative input exists on the probed schema — see `compileNegative`.
  negativeSyntax: "none",
  negativeTransport: "unsupported",
  // Numbered references are the Qwen Edit family's documented convention
  // (owner ruling 2026-08-24: a family behavior, never a single endpoint's).
  referenceSyntax: "numbered_images",
  bindsScenePoseGuide: true,
  bindsBodyReferences: true,
  supportsWeights: false,
  supportsLiteralQuotes: true,
  // Probed and there is nothing: no default negative (no field), no preprompt,
  // no upsampler, no refiner on the 0119 schema.
  hiddenPromptSources: [],
  compilePositive,
  compileNegative,
};

registerImagePromptDialect(qwenImageEdit2511Dialect);
