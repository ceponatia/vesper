import { diag, type DiagnosticSink } from "@vesper/contracts";
import type { ImageReferenceRole } from "../capabilities/image-model-capabilities";
import {
  fitImagePromptSegments,
  joinImagePromptSegments,
  normalizeImagePromptSegments,
  reportImagePromptFitting,
  type ImagePromptBudget,
  type ImagePromptSegment,
} from "../render-intent/prompt-segments";
import type { ImageNegativeBlockId, ImageNegativeConstraint, ImageNegativeGuard } from "./negative-constraints";
import { isMandatoryImagePositiveClaim, type ImagePositiveClaim } from "./positive-claims";
import type { SceneStagingSurfaceDecision, SceneStagingSurfaceLog } from "./scene-staging-surfaces";
import type { ImageOperationContract,
  ImageSubjectPronounSet,
} from "./world-digest";

/**
 * The endpoint dialect registry.
 *
 * A dialect is how ONE endpoint wants a job expressed — long concrete prose for
 * Qwen Image 2512, a delta-first numbered instruction for Qwen Image Edit 2511,
 * Compel tags for a Pony wrapper. It is a different axis from `promptStrategy`,
 * which says what the job IS, and keeping them apart is what stops the template
 * matrix: strategy × model × entity fields would otherwise
 * multiply into a file per combination.
 *
 * The registry is CODE and closed. A profile row selects an entry by id; it can
 * never carry a template. That rule has a security edge as
 * well as an engineering one — a malformed or adversarial whole-prompt template
 * must not become production behavior through an admin text field.
 *
 * Two entries may delegate to one implementation without becoming permanently
 * coupled: each still has its own id, its own trial verdict and its own pack
 * binding, so promoting a finding for Seedream 4.5 does not silently change
 * Seedream 5 Lite.
 */

/**
 * Every dialect id Vesper's endpoints may name.
 *
 * The full list, not only the implemented ones. A profile binding referring to an
 * id with no registered compiler REFUSES rather than falling back to a generic
 * prompt, and that refusal is only expressible if the id is a legal value in
 * the first place. It also means the
 * cutover order is visible: the ids are here, the compilers arrive one endpoint
 * at a time behind their own trials.
 */
export const imagePromptDialectIds = [
  "qwen_2512_description",
  "qwen_2511_delta_edit",
  "qwen_21_instruction_edit",
  "seedream_45_prose",
  "seedream_5_lite_prose",
  "wan_27_prose",
  "sd35_large_prose",
  "flux_dev_positive_replacement",
  "pony_compel_tags",
  "sdxl_pulid_tags",
  "p_image_prose",
] as const;
export type ImagePromptDialectId = (typeof imagePromptDialectIds)[number];

/**
 * A prompt channel the PROVIDER contributes without being asked — provider
 * defaults are part of the effective prompt.
 *
 * Vesper cannot claim to manage a prompt separately from a model while an
 * invisible wrapper default keeps altering it. Every one of these is declared per
 * endpoint and recorded in provenance, so "the negative was empty" means the
 * provider sent nothing rather than that Vesper did not look.
 */
export interface HiddenPromptSource {
  readonly kind:
    | "provider_default_negative"
    | "injected_preprompt"
    | "prompt_upsampler"
    | "adetailer"
    | "refiner"
    | "quality_preamble";
  /** The provider field the source lives on, or a stable name when it has none. */
  readonly field: string;
  /** The default text, when the endpoint documents one. Empty string is a real answer. */
  readonly value?: string;
  /** Whether Vesper can override it through a declared input field. */
  readonly overridable: boolean;
}

/** How one exclusion actually travels to this endpoint. */
export type ResolvedNegativeTransport =
  | { readonly kind: "dedicated_field"; readonly text: string }
  | { readonly kind: "inline_instruction"; readonly text: string }
  | { readonly kind: "positive_replacement"; readonly claims: readonly ImagePositiveClaim[] }
  | { readonly kind: "dropped"; readonly reason: string };

/** One constraint and what became of it. */
export interface ImageNegativeTransportOutcome {
  readonly constraintId: ImageNegativeBlockId;
  readonly transport: ResolvedNegativeTransport;
}

/** Which live wardrobe instruction is true for this subject's identity reference. */
export type SceneReferenceWardrobe = "known" | "empty" | "unavailable";

/** Wording contract for a scene image, not a provider-specific control field. */
export type SceneReferenceUse =
  | { readonly kind: "pose_guide" }
  | { readonly kind: "identity"; readonly front: boolean; readonly wardrobe?: SceneReferenceWardrobe };

export const SCENE_POSE_GUIDE_INSTRUCTION =
  "Use this guide only for posture and viewpoint, not for identity, clothing, props, or scenery. Let it decide the pose and viewpoint if the scene suggests a different composition.";

export function sceneReferenceWardrobeInstruction(subject: string, wardrobe: SceneReferenceWardrobe): string {
  switch (wardrobe) {
    case "known":
      return `Use the current scene outfit for ${subject}, not the reference clothing.`;
    case "empty":
      return `No garments are equipped on ${subject}; do not add clothing from the reference.`;
    case "unavailable":
      return `The current outfit for ${subject} is unspecified; do not infer it from the reference clothing.`;
  }
}

/** A reference slot as the prompt will name it, after planning and trimming. */
export interface ImageDialectReference {
  /** 1-based position in the SEND order — never the order a lane supplied. */
  readonly position: number;
  readonly role: ImageReferenceRole;
  /** The entity ref this image depicts, when naming it keeps two slots apart. */
  readonly subjectRef?: string;
  /**
   * A short clause qualifying WHAT THIS IMAGE IS, woven into the sentence that
   * introduces the slot — "seen from behind, the same person".
   *
   * `subjectRef` answers who an image shows; two images of one person answer
   * that identically, and a lane sending both is telling the model twice that
   * one image is Mira with nothing saying why there are two. That is exactly the
   * ambiguity a reference sheet creates: a second identity image is not a second
   * face to compose, it is the same face from an angle the first one cannot
   * show, and a model that reads it as a second person paints one.
   *
   * Supplied by the lane, in the lane's own words: the vocabulary that produced
   * the image is the only thing that can describe it honestly, and a dialect
   * inventing the clause from a role would be guessing. Unset, every dialect
   * compiles byte-identically to what it did before this field existed.
   */
  readonly description?: string;
  /**
   * How much of the subject's appearance THIS image is still authoritative for
   * — the preservation contract derived from the reference's own provenance
   * (issue #551).
   *
   * A dialect's identity lock names a preserve set, and which facts belong in it
   * is not a constant: a photograph taken before a haircut carries the face but
   * not the hair, while one drawn from the appearance this render is drawing
   * carries both. `matches` says the image depicts the current appearance,
   * `differs` says it provably does not, and `unknown` says nobody can tell.
   *
   * Supplied by the application, which is the only side that can compare a
   * stored reference with a character's current state; a dialect reads it and
   * words it. Unset — every non-identity slot, every reference nothing is known
   * about — compiles byte-identically to what the dialect compiled before this
   * field existed, which is also what `unknown` compiles.
   */
  readonly preservation?: "matches" | "differs" | "unknown";
  readonly sceneUse?: SceneReferenceUse;
}

/**
 * How a dialect ADDRESSES the model: as a description of the picture to make,
 * or as an instruction to carry out (#549).
 *
 * A WORDING axis and never a new operation member. The job is the same job in
 * either register — the same claims, the same references, the same program
 * fingerprint — and what moves is whether "She wears a pastel-pink crewneck
 * sweater." or "Dress her in a pastel-pink crewneck sweater." reaches an
 * endpoint whose `prompt` field is documented as an edit instruction rather
 * than a scene description. Which of the two such an endpoint actually obeys is
 * an evidence question, so both stay compilable from one digest on one seed and
 * a fixed trial decides.
 *
 * Only the Qwen Edit 2511 dialect reads it today. A dialect with one register
 * ignores it, which is why there is no per-dialect declaration to keep in sync:
 * an unread option changes nothing, and a dialect that grows a second register
 * starts reading it in the same commit that gives it one.
 */
export const imagePromptRegisters = ["descriptive", "imperative"] as const;
export type ImagePromptRegister = (typeof imagePromptRegisters)[number];

/** Everything a positive compile may read. Notably NOT the world digest. */
export interface ImageDialectPositiveInput {
  readonly claims: readonly ImagePositiveClaim[];
  readonly operation: ImageOperationContract;
  readonly references: readonly ImageDialectReference[];
  /**
   * What each entity ref may be CALLED in a sentence, keyed by ref.
   *
   * A relation claim carries two refs and no words, so a dialect writing "she
   * holds the red umbrella" needs somewhere to look them up. Passing a flat label
   * map rather than the entities themselves is the same discipline as the guard
   * record on the negative side: the dialect gets exactly the question it needs
   * answered, and cannot start reading facts the claim list did not offer it.
   */
  readonly entityLabels: Readonly<Record<string, string>>;
  /**
   * The pronoun set each SUBJECT ref may be referred to by once introduced, keyed
   * by ref. Absent for a subject the application stated no set for; a dialect
   * then keeps using the label (or the reference binding) and never guesses.
   */
  readonly entityPronouns?: Readonly<Record<string, ImageSubjectPronounSet>>;
  /**
   * The register this compile asks for, or absent to take the dialect's own
   * default for the task.
   *
   * Absent is the ordinary case and the honest one: which register an endpoint
   * reads best is the dialect's knowledge, not a lane's, so a caller states
   * this only when it is deliberately compiling the other spelling — a fixed
   * A/B trial on one seed set.
   */
  readonly register?: ImagePromptRegister;
  /**
   * Whether this render's ROUTE permits intimate content — the application's
   * own decision (a lane's intimate reveal, behind its age and consent gates),
   * handed down as a fact, never inferred here.
   *
   * Absent is "not permitted", and it is the ordinary case: almost every
   * dialect reads nothing from it, because the intimate facts a permitting
   * route adds already arrive as claims. It exists for wording a dialect adds
   * BEYOND the claims — an endpoint that must state nudity in so many words
   * because it carries no anatomy LoRA — which a claim's own coverage cannot
   * license: the same bare coverage reads on a route that permits nothing.
   */
  readonly intimatePermitted?: boolean;
  readonly budget: ImagePromptBudget;
  readonly sink?: DiagnosticSink;
}

export interface ImageCompiledPositivePrompt {
  readonly text: string;
  /** The rendered units, after fitting — provenance, and the fitter's own record. */
  readonly segments: readonly ImagePromptSegment[];
  /** Claim ids that did not survive the budget. */
  readonly droppedClaimIds: readonly string[];
  /**
   * What this endpoint did with each registry-worded arrangement that REACHED the prompt.
   *
   * Restricted to survivors, and that restriction is the accounting rule rather than a
   * convenience: a claim that did not survive is named by {@link droppedClaimIds}, and a
   * disposition beside it would say the render both did and did not carry the arrangement's
   * wording. The two lists are filled from one pass in {@link compileDialectClaims}, so
   * neither can be maintained into disagreement with the other.
   */
  readonly stagingSurfaces: readonly SceneStagingSurfaceDecision[];
}

/** Everything a negative compile may read. Again, no digest. */
export interface ImageDialectNegativeInput {
  readonly constraints: readonly ImageNegativeConstraint[];
  readonly guard: ImageNegativeGuard;
  readonly hiddenSources: readonly HiddenPromptSource[];
  readonly budget: ImagePromptBudget;
  readonly sink?: DiagnosticSink;
}

export interface ImageCompiledNegativePrompt {
  /** The dedicated field's value, or null when this endpoint has no field or nothing to say. */
  readonly text: string | null;
  /** Exclusions that became affirmative claims, for merging into the positive list. */
  readonly replacementClaims: readonly ImagePositiveClaim[];
  /** Exclusions phrased inside the main instruction, in emission order. */
  readonly inlineText: readonly string[];
  readonly outcomes: readonly ImageNegativeTransportOutcome[];
}

/** Shared wording for numbered uploads that supply proportions, not identity. */
export function bodyReferenceInstruction(position: number, subject: string | null): string {
  return `Image ${position} is a body reference for ${subject ?? "the subject"}: use it for body shape, proportions, and height only. Follow the identity references for the face and the prompt for wardrobe, pose, and setting.`;
}

/** One endpoint's complete prompt behavior. */
export interface ImagePromptDialectDefinition {
  readonly id: ImagePromptDialectId;
  readonly positiveSyntax: "natural_language" | "compact_tags" | "compel_tags";
  readonly negativeSyntax: "natural_language" | "compact_tags" | "compel_tags" | "none";
  readonly negativeTransport: "dedicated_field" | "inline_instruction" | "positive_replacement" | "unsupported";
  readonly referenceSyntax: "none" | "numbered_images" | "role_labels";
  /**
   * Whether this dialect words a `body` reference slot honestly — a full-body
   * image of a subject the payload also carries an identity image of, taken
   * for body shape, proportions and height only (`imageReferenceRoles`).
   *
   * Declared per dialect rather than inferred from `referenceSyntax`, because
   * the dialect must actually emit wording that separates it from an identity
   * input. Prose and numbered edit dialects can share bodyReferenceInstruction.
   * The character seam drops a `body` reference before planning on a dialect
   * that declares false and reports it as dropped, so the image never reaches
   * a dialect that would have to refuse it or mis-bind it as an identity image.
   */
  readonly bindsBodyReferences: boolean;
  /** Can word an ordinary image in the content array as a manual scene pose guide. */
  readonly bindsScenePoseGuide?: boolean;
  readonly supportsWeights: boolean;
  readonly supportsLiteralQuotes: boolean;
  /** What this endpoint adds on its own. Empty means "probed and there is nothing". */
  readonly hiddenPromptSources: readonly HiddenPromptSource[];
  compilePositive(input: ImageDialectPositiveInput): ImageCompiledPositivePrompt;
  compileNegative(input: ImageDialectNegativeInput): ImageCompiledNegativePrompt;
}

const registry = new Map<ImagePromptDialectId, ImagePromptDialectDefinition>();

/**
 * Register one dialect. Called once per module at import time from the package
 * barrel, which is what keeps the registry a closed set rather than something a
 * caller can extend at runtime.
 */
export function registerImagePromptDialect(definition: ImagePromptDialectDefinition): void {
  registry.set(definition.id, definition);
}

/**
 * The dialect for an id, or null when nothing implements it yet.
 *
 * Null is the refusal path. Every declared id has a registered compiler as of
 * the #256 cutover, so null now means a caller named an id outside the closed
 * list — but the path stays, because the list is where a new endpoint is
 * declared before its compiler is written.
 */
export function imagePromptDialect(id: string): ImagePromptDialectDefinition | null {
  return registry.get(id as ImagePromptDialectId) ?? null;
}

/** Whether an arbitrary string is a declared dialect id, implemented or not. */
export function isImagePromptDialectId(id: string): id is ImagePromptDialectId {
  return (imagePromptDialectIds as readonly string[]).includes(id);
}

/** The ids with a registered compiler, in registration order — for admin surfaces. */
export function implementedImagePromptDialectIds(): readonly ImagePromptDialectId[] {
  return [...registry.keys()];
}

/**
 * Render, fit and join one claim list — the shared half of every prose dialect.
 *
 * Dialects differ in WORDING, not in how a budget squeeze picks what to lose:
 * the mandatory floor, the compress-then-remove order and the over-budget
 * diagnostic are `@vesper/image-system`'s existing, tested behavior, and a second
 * copy per dialect would be a second answer to "what did this render give up".
 * So a dialect supplies `render` — one claim to one segment, or null to say it
 * has no wording for that concept — and this does the rest.
 *
 * A claim a dialect cannot render is REPORTED rather than silently skipped —
 * whether the dialect says so with null or by wording it as blank text. That
 * is the honest failure for a new concept meeting an old dialect, and the
 * compile step turns a dropped MANDATORY claim into a refusal.
 *
 * It is also where the two halves of the wording record are reconciled. The
 * dialect writes its staging decisions into `surfaces` as it renders; this
 * function knows which claims then survived, and publishes only those. Splitting
 * that across two layers is what would let a render report a disposition for a
 * sentence a budget squeeze had already removed.
 */
export function compileDialectClaims(input: {
  readonly claims: readonly ImagePositiveClaim[];
  readonly render: (claim: ImagePositiveClaim) => ImagePromptSegment | null;
  /**
   * The staging decisions this compile's `render` recorded.
   *
   * Required rather than optional, so a new dialect answers for the measured wording by
   * being unable to compile until it holds a log. An endpoint that never words a staging
   * simply hands back an empty one.
   */
  readonly surfaces: SceneStagingSurfaceLog;
  readonly budget: ImagePromptBudget;
  readonly sink?: DiagnosticSink;
}): ImageCompiledPositivePrompt {
  const segments: ImagePromptSegment[] = [];
  const droppedClaimIds: string[] = [];
  for (const claim of input.claims) {
    const segment = input.render(claim);
    // A dialect with no wording for a concept says so, and the claim is recorded
    // as dropped. Silently skipping would make a new concept meeting an old
    // dialect look like a render that simply chose not to mention it.
    if (segment === null) droppedClaimIds.push(claim.id);
    // A staging sentence whose dialect did not say where the wording came from is
    // UNRENDERABLE, not merely unrecorded. The surface-form channel exists to make
    // the measurement provenance trustworthy, and a rendered arrangement with no
    // disposition beside it is indistinguishable from one whose measured bytes were
    // sent — so admitting the segment would publish exactly the misreading the
    // channel prevents. Dropping it instead hands the decision to the machinery that
    // already exists: staging is `required_visual`, so the compile refuses rather
    // than shipping a scene that quietly lost its arrangement.
    else if (claim.concept === "scene.staging" && !input.surfaces.decided(claim.id)) {
      droppedClaimIds.push(claim.id);
      input.sink?.push(
        diag("warn", "image_prompt_program.staging_surface_unrecorded", "a staging rendered without a wording decision", {
          path: "image_prompt_program",
          context: { claim: claim.id },
        }),
      );
    }
    // The claim id rides `source`, which is diagnostic-only and never reaches a
    // provider. It is also the most precise provenance available: the claim
    // already carries the owner's own source ref, so naming the claim names the
    // projection too, and fitting can then report exactly which semantic unit a
    // budget squeeze removed instead of only its kind.
    // `mandatory` is decided HERE rather than left to the dialect, and rather
    // than left to `normalizeImagePromptSegments` to promote: the claim already
    // knows whether it is protected — by the projection's disposition and by its
    // segment kind — so re-deriving it downstream would emit a promotion warning
    // on every optional claim that happens to sit in a protected kind.
    else segments.push({ ...segment, mandatory: isMandatoryImagePositiveClaim(claim), source: claim.id });
  }
  // Normalization drops a segment whose text is blank, and a claim whose wording
  // came back as whitespace is a claim the dialect did not word — the same fact
  // a null render states, spelled differently. It is reconciled here rather than
  // caught in the loop above so blankness has one definition (normalization's
  // trim) and so the drop is named against the CLAIM: left to the segment
  // layer's own diagnostic, a mandatory claim worded as spaces would vanish
  // behind an info line while the compile went on to send a prompt without it.
  const normalized = normalizeImagePromptSegments(segments, input.sink);
  const worded = new Set(normalized.map((segment) => segment.source));
  for (const segment of segments) {
    if (segment.source !== undefined && !worded.has(segment.source)) droppedClaimIds.push(segment.source);
  }
  const fitted = fitImagePromptSegments(normalized, input.budget);
  reportImagePromptFitting(fitted, input.budget, input.sink);
  for (const removed of fitted.removed) {
    if (removed.source !== undefined) droppedClaimIds.push(removed.source);
  }
  const dropped = new Set(droppedClaimIds);
  const decisions = input.surfaces.decisions();
  // The accounting, in one pass and therefore incapable of disagreeing with itself: a
  // dropped claim publishes no decision, and a surviving staging cannot have reached
  // here without one, because a staging that rendered without a decision was dropped
  // above. So a successful compile satisfies "surviving staging => exactly one
  // adopted|replaced record" structurally rather than by assertion.
  return {
    text: joinImagePromptSegments(fitted.segments),
    segments: fitted.segments,
    droppedClaimIds: [...new Set(droppedClaimIds)].sort(),
    stagingSurfaces: decisions.filter((decision) => !dropped.has(decision.claimId)),
  };
}
