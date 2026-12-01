import {
  activeImagePromptBinding,
  buildImageWorldDigest,
  compileImagePromptProgram,
  currentLookLockCoversSubject,
  currentLookLockScope,
  imageNegativePack,
  imagePositivePack,
  imagePromptBudgetFromBinding,
  imagePromptDialectForBinding,
  planIntentReferences,
  IMAGE_PROMPT_PROGRAM_META_KEY,
  IMAGE_WORLD_STATE_META_KEY,
  type ImageConceptId,
  type ImageDialectReference,
  type SceneReferenceUse,
  type ImageOperationContract,
  type ImagePromptProfileBinding,
  type ImagePromptRegister,
  type ImageLocationDigest,
  type ImageReferenceFact,
  type ImageSubjectDigest,
  type ImageWorldFact,
  type ImageWorldSuppression,
} from "@vesper/image-system/authoring";
import { baseImageModelSlug, type ImagePromptStrategy } from "@vesper/image-system/catalog";
import type { DroppedImageReference } from "@vesper/image-system/server";
import type { ImageRenderReference, ResolvedImageProfile } from "@vesper/image-system";
import type { AttributeValue, HairOcclusion, RealizedBody, RegionExposure, VisualImageDigest } from "@/contracts";
import {
  mergeVisualImageCastDigests,
  type VisualImageCastMergeRefusal,
} from "@/contracts/images/visual-digest";
import {
  APPEARANCE_REVISION_META_KEY,
  appearanceRevisionOf,
  compareAppearanceRevision,
  type AppearancePreservationMode,
} from "@/contracts/images/appearance-revision";
import {
  characterAppearanceAspect,
  IMAGE_CHARACTER_APPEARANCE_REFERENCE_REDUNDANT,
  IMAGE_CHARACTER_ATTRIBUTE_OWNER,
  type CharacterApparentAgePolicy,
  type CharacterAppearanceAspect,
  type CharacterSubjectSources,
} from "@/contracts/images/character-adapter";
import { imageAgeAllowsIntimate } from "@/contracts/images/reference-views";
import { subjectIntimateRevealFacts } from "@/contracts/images/subject-reveal";
import { intimateRegionsBare } from "@/contracts/items/visibility";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import {
  assembleCharacterWorldDigest,
  characterChangeContract,
  characterPortraitImageOperation,
  characterVariantImageOperation,
  type CharacterCameraAssemblyInput,
  type CharacterWorldDigestAssemblyInput,
  type CharacterWorldReadInput,
} from "@/contracts/images/character-digest";
import type { PortraitVariantKind } from "@/contracts/images/portrait-variant";
// The character pack seeds register their packs and bindings at import time, and
// this module is the one place a character lane resolves a binding — so the
// registration import belongs here rather than being duplicated at every
// caller. A module that imported this one alone and skipped the seeds would
// silently resolve `unbound` for every lane. All four files together are the
// whole character surface: the three Qwen endpoints, and every other model the
// profile picker offers (#256).
import "./packs-character-endpoints";
import {
  qwenImageEdit2511PositivePack,
  QWEN_2511_CURRENT_LOOK_AUTHORITY_ASPECTS,
  QWEN_2511_REFERENCE_AUTHORITY_ASPECTS,
} from "./packs-qwen-2511";
import "./packs-qwen-2512-portrait";
// `civitai/qwen-image-2.1`: its `variant-standard` and `scene-standard`
// profiles are the `variant` and `scene` task defaults (drizzle 0152, owner
// ruling 2026-10-01), so every default variant, reference view and scene
// compiles through these bindings.
import "./packs-qwen-21";

/**
 * THE CHARACTER PROMPT-PROGRAM SEAM (issue #256) — the one path that turns a
 * lane's realized visual cut into a compiled prompt program. It is the ONLY
 * prompt path a character lane has (#251): the avatar, the portrait variant,
 * the chat-look mint and every scene rung compile here or refuse before
 * provider spend, and nothing anywhere phrases a character from prose.
 *
 * The assembly, the operation contract, the binding, the packs, the reference
 * planning, the budget and the compile all live here exactly once, so the four
 * lanes cannot drift apart in what a "compiled character prompt" means. What
 * differs per lane is stated by the lane as input — its cut, its operation,
 * its references, its camera — and what a lane does with each of the three
 * answers is the lane's own law:
 *
 * | answer | what it means | what a lane does |
 * |---|---|---|
 * | `compiled` | a program for this render | sends exactly its prompt and references |
 * | `refused` | a configuration or compile fault on a lane that IS bound | fails the row BEFORE provider spend, or (chat look) mints nothing |
 * | `unbound` | no `active` row for this (model, task, profile key) | fails the row naming the three coordinates, or (scene) drops the rung |
 *
 * `unbound` is deliberately a THIRD result rather than a refusal. It is the
 * honest "no row for this (model, task, profile key)", and it stays a real
 * answer even now that every character profile the picker offers is bound
 * (#256): a lane whose profile key gains a row later, an operator-added
 * model with no dialect, and `chat_place` — the one identity-free chat lane,
 * deliberately unbound — all land here. It never degrades to a different
 * prompt: the binding table is where a lane's words are authorized, so an
 * endpoint missing from it is an endpoint the lane may not speak for
 * ({@link characterPromptUnboundRefusal} names the row an operator has to
 * add). A refusal, by contrast, is a real configuration or compile fault on a
 * lane that IS bound, and rendering something else there would hide it behind
 * acceptable-looking images.
 *
 * ## Reference planning belongs here
 *
 * A dialect describes the references it is told about — the Qwen family numbers
 * them (`Image 1: …`), the prose family names them by role — and every dialect
 * picks its single- versus multi-reference identity lock by reference COUNT.
 * All of that must describe the payload, and the payload is
 * `planIntentReferences`'s output, not the lane's own list: planning drops roles
 * the profile disallows, binds control roles to their own provider fields, and
 * reorders required references ahead of optional ones. A program numbered from
 * the caller's list is exactly the state `PlannedImageReferences.renumbered`
 * exists to flag — the prompt calling the room "image two" while the payload
 * sends the person there. So this module plans first, compiles against the
 * result, REFUSES a numbering dialect whose plan renumbered
 * ({@link IMAGE_CHARACTER_PROMPT_REFERENCES_RENUMBERED}), and hands back the
 * planned list so the caller sends the same one it just described.
 *
 * ## Body references
 *
 * A `body` reference (#671) is a full-body image of a cast member, sent for
 * the body alone; the portrait owns the face. It travels as its own role so it
 * never joins the identity slots a dialect's lock binds, carries its subject
 * like an identity image does (whose body it is), is never `required`, and
 * plays no part in the appearance-authority selection — text attributes are
 * never superseded by a body image. A resolved dialect that does not declare it
 * words the role (`bindsBodyReferences`) never receives one: the reference is
 * dropped before planning and reported in {@link CharacterPromptProgram.droppedReferences}.
 */

/** The binding table's task for a character lane — the profile-task vocabulary. */
export type CharacterPromptTask = "portrait" | "variant" | "chat_look" | "scene";

/** The lane label a diagnostic and a reference fact's source key carry. */
export type CharacterPromptLane = "avatar" | "variant" | "chat_look" | "scene";

/**
 * Whether each lane's compiled prompt states its subjects' apparent age — the
 * one place that policy is decided, keyed by lane so no caller can set it.
 *
 * The standalone and reference-edit lanes state it: a portrait has nothing
 * else to take the age from, and on an edit the text anchor is deliberately
 * authoritative beside the reference (docs/images/pipelines/avatars.md
 * §Apparent age). A scene states none: its cast inherit their visible age
 * from their identity references, so the adapter withholds every subject's
 * anchor as a designed suppression on every rung, and the age is never a
 * missing anchor a `refuseOnMissingRequired` rung would refuse on.
 */
export const CHARACTER_LANE_APPARENT_AGE: Readonly<Record<CharacterPromptLane, CharacterApparentAgePolicy>> = {
  avatar: "state",
  variant: "state",
  chat_look: "state",
  scene: "omit",
};

/**
 * How a lane's compiled prompt REFERS to a subject the payload also carries a
 * required identity reference for.
 *
 * - `label` — the person's display name is offered to the dialect, which uses
 *   it wherever a sentence names somebody.
 * - `reference_binding` — no name is offered at all, and the dialect introduces
 *   the subject by the image that shows them.
 */
export type CharacterPromptSubjectNaming = "label" | "reference_binding";

/**
 * The naming policy per lane — the second thing this table settles once and no
 * caller may set, beside {@link CHARACTER_LANE_APPARENT_AGE}.
 *
 * Every lane but the scene names its subject. A portrait, a variant and a look
 * mint are renders OF a person the prompt has to be able to talk about, and on
 * an edit the name beside the reference costs nothing: those lanes send one
 * face and the prompt's sentences are all about it.
 *
 * A scene states none (issue #544 F2). Its cast arrive bound to identity
 * references, and on the fictional-celebrity workflow the display name is a real
 * person's name standing beside a photograph of somebody else — a competing
 * identity cue in the same prompt as the reference it contradicts, repeated once
 * per claim. So the reference-anchored subjects of a scene are introduced by
 * their image instead, which is what the payload actually supports; the dialect
 * owns that wording.
 *
 * The policy applies ONLY to a subject some required identity reference in the
 * planned send list actually shows — the same predicate the digest's own
 * identity anchor is synthesized under (`identityAnchoredSubjects`,
 * `contracts/images/character-digest.ts`). A cast member with no reference of
 * their own — the single-reference rung's bystander, the bare-prompt rung's
 * whole cast — has no image to be introduced by, so they keep their name and the
 * prompt can still tell them apart.
 */
export const CHARACTER_LANE_SUBJECT_NAMING: Readonly<Record<CharacterPromptLane, CharacterPromptSubjectNaming>> = {
  avatar: "label",
  variant: "label",
  chat_look: "label",
  scene: "reference_binding",
};

/**
 * One subject's realized cut, in the vocabulary every lane already exposes
 * (`StandaloneSubjectCut`, `ChatLookCut`, `SceneSubjectVisualSlice`).
 */
export interface CharacterPromptSubjectCut {
  readonly subjectId: string;
  readonly name?: string;
  readonly digest: VisualImageDigest;
  readonly attributes: readonly AttributeValue[];
  readonly exposure: RegionExposure;
  /**
   * How much of the subject's hair their worn headwear hides — resolved once at
   * the lane's wardrobe seam (docs/contracts/items/README.md §Hair occlusion)
   * and carried beside `exposure`, never re-derived from garment names.
   */
  readonly hairOcclusion: HairOcclusion;
  readonly realizedBody: RealizedBody;
}

/**
 * One reference the lane intends to send, and — for an identity image — WHO it
 * shows.
 *
 * The subject is carried beside the reference rather than inside it because
 * `ImageRenderReference` is the package's transport shape and knows nothing
 * about Vesper's cast. It is what lets a two-person scene bind each face to its
 * own person: without it the digest could only anchor every identity image to
 * one subject, which on an ensemble render is the claim that both photographs
 * show the same woman.
 */
export interface CharacterPromptReference {
  readonly reference: ImageRenderReference;
  /** The cast member this image depicts. Required in practice for `identity`. */
  readonly subjectId?: string;
  /**
   * A short clause qualifying what this image IS, woven into the sentence that
   * introduces its slot — "seen from behind, the same person".
   *
   * Beside `subjectId` rather than inside it because the two answer different
   * questions, and only the second one has an answer when a lane sends TWO
   * images of one person: `subjectId` says both show Mira, and this says why the
   * second one exists. A reference-view send is that case
   * (`contracts/images/reference-views.ts` owns the clauses); every other lane
   * leaves it unset and compiles byte-identically.
   */
  readonly description?: string;
  /**
   * The APPEARANCE REVISION this image depicts — what the character looked like
   * when it was drawn (issue #551, `contracts/images/appearance-revision.ts`).
   *
   * Read by the lane from the stored reference it is sending, never computed
   * here: the seam knows what the character looks like NOW, and only the thing
   * that holds the image knows what it showed then. A chat-look anchor takes it
   * from the look row, a pack candidate from the accepted portrait it was
   * derived from, a reference view from its own asset row.
   *
   * Absent or null is the ordinary answer for an uploaded portrait and for
   * every reference minted before this contract existed. It compares as
   * `unknown` and compiles exactly what this seam compiled before the field
   * existed.
   */
  readonly appearanceRevision?: string | null;
  readonly sceneUse?: SceneReferenceUse;
}

export interface CharacterPromptProgramInput {
  readonly lane: CharacterPromptLane;
  readonly task: CharacterPromptTask;
  /**
   * The lane's FINAL resolved profile — after any model pairing. The variant
   * lane's `nsfw_test` kind and the chat scene lane's intimate route both pair
   * the picked profile with the model that loads the anatomy LoRA, and resolving
   * a binding from the pre-pairing profile would bind a program to a model the
   * render will not run on.
   */
  readonly profile: ResolvedImageProfile;
  /**
   * Narrow resolution to the binding rows registered for one profile key.
   * Supplied, a key no row carries resolves null rather than falling back to a
   * sibling profile's row.
   */
  readonly bindingProfileKey?: string;
  /**
   * Narrow resolution to the row registered for one JOB SHAPE.
   *
   * The scene lane needs it and nothing else does: its degradation chain asks
   * one profile for a multi-reference edit, then a single-reference edit, then a
   * bare text-to-image render, and the third states a different strategy. A
   * binding pins one strategy and the compile refuses a mismatched pair, so each
   * shape resolves its own row. It must agree with the strategy
   * {@link CharacterPromptProgramInput.operation} states, or the compile refuses
   * on exactly that disagreement.
   */
  readonly bindingStrategy?: ImagePromptStrategy;
  /**
   * Every person this render draws, in cast order — one entry for a portrait,
   * variant or look mint, N for an ensemble scene (#256).
   *
   * A LIST rather than a single cut because visual state commits one cut per
   * PERSON: the scene lane realizes each cast member from their own snapshot
   * under the shared camera, and folding them into the one multi-subject digest
   * the assembly takes is this module's job
   * ({@link mergeVisualImageCastDigests}). Empty refuses — a character program
   * with no character is not a degraded render, it is a bug upstream.
   */
  readonly cuts: readonly CharacterPromptSubjectCut[];
  /**
   * What this render says about the SHOT — the mood, whose eyes it is through,
   * the staged arrangement, what each person is doing.
   *
   * The scene lane lowers them from its resolved plan; every other lane states
   * none, and an absent list leaves the program byte-identical to what it
   * compiled before the field existed.
   */
  readonly scene?: readonly ImageWorldFact[];
  /** The place this render is set in, when the lane has one to state. */
  readonly location?: ImageLocationDigest | null;
  /** The lane's own camera statement, layered over the committed cut's viewing reads. */
  readonly camera?: CharacterCameraAssemblyInput;
  /**
   * Whether this render's ROUTE permits intimate anatomy.
   *
   * The committed cut never carries it — the visual-state selection keeps its
   * consent gate shut in every lane — so a permitting route projects each cut's
   * exposed intimate anatomy as typed `subject.intimate_anatomy` facts beside
   * the digest (`contracts/images/subject-reveal.ts`), from the same resolved
   * attributes and coverage readout the cut was selected over. Absent or false
   * projects nothing: a moderated rung, and every lane that does not decide
   * this per render, compiles the cut alone.
   *
   * The same decision reaches the dialect as `intimatePermitted`, the one
   * licence for wording a dialect adds beyond the claims — Qwen Image 2.1's
   * explicit nudity clause on a fully bare subject.
   */
  readonly intimateReveal?: boolean;
  /**
   * The REGISTER the compiled prompt speaks in — a description of the picture to
   * make, or an instruction to carry out (#549).
   *
   * Absent is the ordinary case and the honest one: which register an endpoint
   * reads best is the dialect's knowledge rather than a lane's, and every
   * production lane leaves this alone so its prompts move with the dialect's
   * own default. A caller states it only when it is deliberately compiling the
   * other spelling — the Image Lab's fixed A/B, where the two registers of one
   * digest are the same picture asked for twice and the difference in the
   * output is attributable to the words.
   */
  readonly register?: ImagePromptRegister;
  readonly read: CharacterWorldReadInput;
  /**
   * The references the lane would hand `renderImageIntent`, in the lane's own
   * order. This module plans them and compiles against the plan.
   */
  readonly references: readonly CharacterPromptReference[];
  /**
   * Built over the ASSEMBLED subject slices, so a change contract can derive
   * its preserve set from the real facts rather than from a guess.
   */
  readonly operation: (subjects: readonly ImageSubjectDigest[]) => ImageOperationContract;
  /**
   * A TASK question, not a prompt one: a variant of a specific person is
   * worthless without her identity anchors, so every production lane refuses
   * — while a bench that wants to measure the loss may compile THROUGH it and
   * read `missingRequired` off the result.
   */
  readonly refuseOnMissingRequired: boolean;
  readonly sink?: DiagnosticSink;
}

/**
 * Why a reference the lane offered is not in {@link CharacterPromptProgram.sentReferences}:
 * the planner's own three answers (the profile's policy, a per-role cap, the
 * model's capacity), or `dialect_unbound` — a `body` reference the resolved
 * dialect has no wording for.
 */
export type CharacterPromptReferenceDropReason = DroppedImageReference<ImageRenderReference>["reason"] | "dialect_unbound";

export interface CharacterPromptDroppedReference {
  readonly reference: ImageRenderReference;
  readonly reason: CharacterPromptReferenceDropReason;
}

/** A compiled program, plus what the compile learned on the way. */
export interface CharacterPromptProgram {
  readonly kind: "compiled";
  /** The positive text: what the row stores and what the intent sends. */
  readonly prompt: string;
  /** The compiled exclusions, or null when this endpoint exposes no field for them. */
  readonly negativePrompt: string | null;
  /** `meta.promptProgram` and `meta.worldState`, ready to merge onto the row. */
  readonly meta: Record<string, unknown>;
  readonly binding: ImagePromptProfileBinding;
  /**
   * The references in FINAL send order — primary slots first, then the images
   * bound to their own provider fields. The caller sends exactly this, in this
   * order, or the prompt's slot numbers stop describing the payload.
   */
  readonly sentReferences: readonly ImageRenderReference[];
  /** The primary field's images alone, which are the slots the prompt numbers. */
  readonly numberedReferences: readonly ImageRenderReference[];
  /**
   * Every offered reference the send list leaves out, with why — the same
   * objects the lane handed in, so a lane can tell which of its own optional
   * images went missing and say so.
   */
  readonly droppedReferences: readonly CharacterPromptDroppedReference[];
  /** The assembly's aggregated missing anchors — empty unless the compile tolerated them. */
  readonly missingRequired: readonly string[];
  /** The assembled subject slices, pre-build: the facts the prompt was compiled from. */
  readonly subjects: readonly ImageSubjectDigest[];
  /** The claims that survived to the prompt, by id. */
  readonly keptClaimIds: readonly string[];
}

/**
 * No binding for this (model, task[, profileKey]). An ORDINARY answer, never an
 * error — but never a prompt either: the lane fails its render naming the row
 * ({@link characterPromptUnboundRefusal}), or drops the rung.
 */
export interface CharacterPromptProgramUnbound {
  readonly kind: "unbound";
  readonly modelSlug: string;
  readonly task: CharacterPromptTask;
  readonly profileKey: string | null;
}

/**
 * The operator-facing text for an unbound lane: the three coordinates a
 * binding row has to be added for. A failed row carries it as its own message,
 * so the studio tile says which endpoint the lane may not speak for.
 */
export function characterPromptUnboundRefusal(unbound: CharacterPromptProgramUnbound): string {
  const profile = unbound.profileKey === null ? "" : `, profile ${unbound.profileKey}`;
  return `no active prompt binding for ${unbound.modelSlug} (task ${unbound.task}${profile})`;
}

/**
 * A configuration gap or a compile refusal on a lane that IS bound. The lane
 * fails its render on it and sends nothing else, because a binding that
 * resolved and then could not compile is a fault to surface rather than to
 * paper over.
 */
export interface CharacterPromptProgramRefusal {
  readonly kind: "refused";
  readonly code: string;
  /** Operator-facing text — the failed row's own message. */
  readonly refusal: string;
  readonly context: Record<string, unknown>;
}

export type CharacterPromptProgramResult =
  | CharacterPromptProgram
  | CharacterPromptProgramUnbound
  | CharacterPromptProgramRefusal;

export function isCharacterPromptCompiled(result: CharacterPromptProgramResult): result is CharacterPromptProgram {
  return result.kind === "compiled";
}

export function isCharacterPromptUnbound(result: CharacterPromptProgramResult): result is CharacterPromptProgramUnbound {
  return result.kind === "unbound";
}

export function isCharacterPromptRefusal(result: CharacterPromptProgramResult): result is CharacterPromptProgramRefusal {
  return result.kind === "refused";
}

/** A bound pack version is not registered — a configuration gap, not a compile fault. */
export const IMAGE_CHARACTER_PROMPT_PACK_MISSING = "image_prompt_program.pack_missing";

/**
 * The slot numbers this prompt asserts would not describe the payload the lane
 * is about to send — refused before provider spend.
 *
 * ## It is a tripwire, not a bug detector
 *
 * Nothing here is currently wrong, and that is the point. This module numbers
 * from `planned.primary` and hands that list back as `sentReferences`. The
 * scene lane sends exactly that list, and the transport's own planning of it is
 * a fixed point — an already-planned list re-plans to itself — so the slot the
 * prompt calls N IS the image the provider receives at N by construction. The
 * other character lanes hand the transport the same list they handed this seam,
 * which the same planner reduces to the same order.
 *
 * `renumbered` is the condition under which a LANE's own order and the order
 * its profile's policy imposes have diverged — the one state in which a reader
 * of the lane's code would expect a different slot from the one the prompt
 * names. No production lane diverges today: every one orders identity first,
 * which is what the policies rank first, and capacity trims from the tail. So
 * this refusal fires only when somebody changes that, and it fires before
 * provider spend instead of after a plausible-looking image of the wrong
 * composition has been saved.
 *
 * Refused rather than warned because the failure it guards is invisible in the
 * output: the render succeeds, and the row's prompt and payload are each
 * internally consistent.
 *
 * Scoped to numbering dialects: the prose family names references by role and
 * the tag family names none at all, so neither can misname a slot it never
 * asserts.
 */
export const IMAGE_CHARACTER_PROMPT_REFERENCES_RENUMBERED = "image_prompt_program.references_renumbered";

/**
 * A subject whose apparent age is not a resolved adult would be drawn with the
 * chest or groin bare — refused before provider spend, on every lane and every
 * model (owner ruling 2026-10-01: no intimate content for a non-adult on any
 * image lane).
 *
 * Exposure facts are stated on EVERY route, intimate or not — coverage is the
 * mandatory authority on what a body shows — so closing the intimate route
 * alone cannot keep "is bare" out of a non-adult's prompt: a scene cut from an
 * undressed chat wardrobe, or a portrait, variant or `clothed` reference view of
 * a character with no saved outfit, would still state it. Refused rather than
 * sanitized: drawing an undressed state dressed would be a prompt that lies
 * about the cut, and a refusal is the one answer that cannot leak.
 */
export const IMAGE_CHARACTER_PROMPT_NON_ADULT_EXPOSED = "image_prompt_program.non_adult_exposed";

/** The facts the non-adult exposure check reads — any lane's cut carries them. */
export interface CharacterPromptAgeExposureSubject {
  readonly subjectId: string;
  readonly name?: string;
  /** The resolved attributes the cut states — the age anchor reads the same list. */
  readonly attributes: readonly AttributeValue[];
  readonly exposure: RegionExposure;
}

/**
 * THE non-adult exposure check, or null when every subject may be drawn as cut.
 *
 * A subject fails it when its resolved attributes fail
 * `imageAgeAllowsIntimate` — the reference-view plan's adult floor, every
 * apparent-age entry an adult value — AND `intimateRegionsBare` reads its
 * coverage: the torso or the pelvis `bare`. A `sheer` region and bare legs or
 * feet do not count, by that function's own rule. Adults are never refused
 * here, and a covered non-adult compiles as before.
 *
 * Pure and exported so a lane that must fail a whole render on it — the chat
 * scene, whose ladder would otherwise drop every rung and report the wrong
 * cause — asks the same function the seam does, rather than a copy.
 */
export function characterPromptNonAdultExposureRefusal(
  subjects: readonly CharacterPromptAgeExposureSubject[],
): CharacterPromptProgramRefusal | null {
  const exposed = subjects.filter((subject) => intimateRegionsBare(subject.exposure) && !imageAgeAllowsIntimate(subject));
  if (exposed.length === 0) return null;
  const who = exposed.map((subject) => subject.name?.trim() || "this character").join(" and ");
  return {
    kind: "refused",
    code: IMAGE_CHARACTER_PROMPT_NON_ADULT_EXPOSED,
    refusal:
      `the apparent age of ${who} does not resolve to an adult, and this image would show the chest or groin bare, ` +
      "so it is not drawn; an outfit that covers both — a saved outfit, for a portrait, variant or reference view — " +
      "lets it render",
    context: { subjects: exposed.map((subject) => subject.subjectId) },
  };
}

const PATH = "images.character_prompt";

/**
 * The roles that show ONE cast member and therefore carry that member's
 * subject ref: an identity image (whose face), and a body image (whose body).
 * Every other role's image is not of a person in the cast.
 */
function bindsSubject(role: ImageRenderReference["role"]): boolean {
  return role === "identity" || role === "body";
}

/**
 * The identity/location reference FACTS the digest records for the send list.
 *
 * Derived from what is actually SENT — the numbered slots plus the images bound
 * to dedicated provider fields — because an identity anchor planning pushed out
 * is exactly as absent as one the lane never had, and marking it required here
 * would have the compile defend a reference the payload does not carry.
 */
function referenceFacts(
  lane: string,
  subjectOf: (reference: ImageRenderReference) => string | undefined,
  references: readonly ImageRenderReference[],
): ImageReferenceFact[] {
  return references.map((reference, index) => {
    const subjectId = bindsSubject(reference.role) ? subjectOf(reference) : undefined;
    return {
      role: reference.role,
      ...(subjectId === undefined ? {} : { subjectRef: `subject.${subjectId}` }),
      // `required` follows the ROLE, not the binding: an identity image the
      // caller could not attribute is still an identity image, and marking it
      // optional would let the compile drop the one reference the render is of.
      required: reference.role === "identity" || (reference.role === "pose" && reference.required === true),
      source: { owner: PATH, key: `${lane}.reference.${index}` },
    };
  });
}

/**
 * The subject refs some REQUIRED identity reference in the send list shows.
 *
 * The identical predicate `identityAnchoredSubjects` synthesizes the digest's
 * own identity anchor under (`contracts/images/character-digest.ts`), applied
 * here over the very facts that function will be handed — so the subject this
 * seam declines to name is exactly the subject the digest binds to an image, and
 * the two cannot answer differently. Spelled out rather than imported because
 * the contracts module keeps it private; the facts are the shared truth.
 */
function referenceAnchoredSubjects(references: readonly ImageReferenceFact[]): ReadonlySet<string> {
  return new Set(
    references.flatMap((reference) =>
      reference.role === "identity" && reference.required && reference.subjectRef !== undefined
        ? [reference.subjectRef]
        : [],
    ),
  );
}

/** The dialect's slots, over the PRIMARY field's images in send order. */
function dialectReferences(
  subjectOf: (reference: ImageRenderReference) => string | undefined,
  describe: (reference: ImageRenderReference) => string | undefined,
  preserve: (reference: ImageRenderReference) => AppearancePreservationMode | undefined,
  sceneUseOf: (reference: ImageRenderReference) => SceneReferenceUse | undefined,
  references: readonly ImageRenderReference[],
): ImageDialectReference[] {
  return references.map((reference, index) => {
    const subjectId = bindsSubject(reference.role) ? subjectOf(reference) : undefined;
    const description = describe(reference);
    const preservation = preserve(reference);
    const sceneUse = sceneUseOf(reference);
    return {
      position: index + 1,
      role: reference.role,
      ...(subjectId === undefined ? {} : { subjectRef: `subject.${subjectId}` }),
      ...(description === undefined ? {} : { description }),
      ...(preservation === undefined ? {} : { preservation }),
      ...(sceneUse === undefined ? {} : { sceneUse }),
    };
  });
}

/**
 * How much of the character's appearance ONE identity slot is authoritative
 * for, and the same question asked of a subject's whole set of slots.
 *
 * The set answer is the weakest of its members, and only an all-`matches` set
 * is `matches`: two images of one person are two claims about when she was
 * photographed, and extending the reference's authority over hair and build on
 * the strength of the fresher one would ask the model to copy hair from an image
 * that does not have today's.
 */
function weakestPreservation(
  left: AppearancePreservationMode,
  right: AppearancePreservationMode,
): AppearancePreservationMode {
  if (left === "differs" || right === "differs") return "differs";
  if (left === "unknown" || right === "unknown") return "unknown";
  return "matches";
}

/**
 * The cast's cuts as the assembly's inputs, minus the operation and references.
 *
 * One merged digest, one `sources` entry per person and one label per person
 * who has a name AND whose lane names them. The merge is what turns N committed
 * cuts into the single multi-subject digest `assembleCharacterWorldDigest`
 * takes; everything else here is a keyed fold, so a cast of one produces
 * byte-identically what the single-cut spelling produced before this function
 * took a list.
 *
 * `naming` and `anchored` are the label seam (#544 F2): under
 * `reference_binding` a subject the payload carries a required identity
 * reference for is offered no label, so the dialect introduces them by their
 * image rather than by a name competing with it. Nothing else here changes —
 * `cut.name` is untouched and every diagnostic, refusal and provenance reader
 * downstream still takes the name from the cut.
 */
function castAssembly(
  cuts: readonly CharacterPromptSubjectCut[],
  read: CharacterWorldReadInput,
  world: Pick<CharacterWorldDigestAssemblyInput, "scene" | "location" | "camera">,
  intimateReveal: boolean,
  naming: CharacterPromptSubjectNaming,
  anchored: ReadonlySet<string>,
): Omit<CharacterWorldDigestAssemblyInput, "operation" | "references"> | VisualImageCastMergeRefusal {
  const merged = mergeVisualImageCastDigests(cuts.map((cut) => cut.digest));
  if (!merged.ok) return merged.refusal;
  const labels: Record<string, string> = {};
  const sources: Record<string, CharacterSubjectSources> = {};
  // The route's own facts about each person, beside the cut: the intimate
  // reveal, on a route that permits it. Projected here from the cut's resolved
  // attributes and coverage readout, because this is the one place that has
  // both. The assembly then filters these and ordinary appearance facts against
  // the resolved camera before any dialect words them.
  const subjectFacts: Record<string, readonly ImageWorldFact[]> = {};
  for (const cut of cuts) {
    const boundToReference = naming === "reference_binding" && anchored.has(`subject.${cut.subjectId}`);
    if (cut.name !== undefined && !boundToReference) labels[cut.subjectId] = cut.name;
    sources[cut.subjectId] = {
      attributes: cut.attributes,
      exposure: cut.exposure,
      hairOcclusion: cut.hairOcclusion,
      realizedBody: cut.realizedBody,
    };
    if (intimateReveal) {
      const reveal = subjectIntimateRevealFacts({
        subjectId: cut.subjectId,
        attributes: cut.attributes,
        exposure: cut.exposure,
        realizedBody: cut.realizedBody,
      });
      if (reveal.length > 0) subjectFacts[cut.subjectId] = reveal;
    }
  }
  return {
    digest: merged.digest,
    ...(Object.keys(labels).length === 0 ? {} : { labels }),
    sources,
    ...(Object.keys(subjectFacts).length === 0 ? {} : { subjectFacts }),
    read,
    // The lane's scene statement rides through untouched. Spread conditionally so
    // a lane that states none assembles exactly the input it did before the
    // scene reached this seam.
    ...(world.scene === undefined ? {} : { scene: world.scene }),
    ...(world.location === undefined ? {} : { location: world.location }),
    ...(world.camera === undefined ? {} : { camera: world.camera }),
  };
}

// ---------------------------------------------------------------------------
// Request-aware appearance selection (issue #450)
// ---------------------------------------------------------------------------

/**
 * The resolved render contract's declared reference authority, by dialect id.
 *
 * Read once the binding resolves, in the one place this seam already knows
 * both the FINAL dialect and the final reference plan — never a lane-keyed
 * rule (a route cannot opt itself out of an endpoint's own authority) and
 * never a caller input. A dialect this table does not name declares no aspect
 * authoritative — the empty-set default below — so its subjects' optional
 * appearance detail compiles exactly as it always has. Populated only where a
 * pack states its own set beside its other reviewed evidence
 * (`QWEN_2511_REFERENCE_AUTHORITY_ASPECTS`, `packs-qwen-2511.ts`); this table
 * wires that declaration to the dialect id, it invents none of its own.
 */
const CHARACTER_REFERENCE_AUTHORITY_BY_DIALECT: Readonly<Record<string, CharacterReferenceAuthority>> = {
  [qwenImageEdit2511PositivePack.dialectId]: {
    base: QWEN_2511_REFERENCE_AUTHORITY_ASPECTS,
    whenAppearanceMatches: QWEN_2511_CURRENT_LOOK_AUTHORITY_ASPECTS,
  },
};

/**
 * A dialect's two declared authority sets: what its identity reference owns
 * whatever it shows, and what it owns once the reference's own stamp says it
 * shows the appearance this render is drawing (issue #551).
 *
 * BOTH come from the pack, beside that endpoint's other reviewed evidence, for
 * the reason #450's single set did: an aspect vocabulary is Vesper's, but which
 * aspects an endpoint's lock preserves is that endpoint's finding. This module
 * wires the declarations to a dialect id and invents neither — in particular it
 * never derives the matched set by adding hair and build to the base one, which
 * would silently give the extension to a dialect that never reviewed it.
 */
interface CharacterReferenceAuthority {
  readonly base: ReadonlySet<CharacterAppearanceAspect>;
  readonly whenAppearanceMatches: ReadonlySet<CharacterAppearanceAspect>;
}

/** No pack has declared a dialect's reference authority — the honest default, not a guess. */
const NO_CHARACTER_REFERENCE_AUTHORITY: CharacterReferenceAuthority = {
  base: new Set(),
  whenAppearanceMatches: new Set(),
};

const SCENE_REFERENCE_AUTHORITY: Readonly<Partial<Record<string, CharacterReferenceAuthority>>> = {
  seedream_45_prose: {
    base: new Set(),
    whenAppearanceMatches: new Set(["face", "skin_tone", "hair", "build"]),
  },
  seedream_5_lite_prose: {
    base: new Set(),
    whenAppearanceMatches: new Set(["face", "skin_tone", "hair", "build"]),
  },
  qwen_21_instruction_edit: {
    base: new Set(["face", "skin_tone"]),
    whenAppearanceMatches: new Set(["face", "skin_tone"]),
  },
};


/**
 * Drop the OPTIONAL `subject.appearance` facts a resolved render contract's
 * identity reference already makes redundant, for each subject the payload
 * actually anchors (issue #450).
 *
 * This is SELECTION, not fitting: it answers "is this fact useful for THIS
 * request", decided once the final reference plan and the final dialect are
 * both known and before the digest ever reaches the budget fitter, which
 * separately answers "which useful optional facts fit" — neither step
 * bypasses the other, and this one never limits by character count.
 *
 * Scoped narrowly, by construction:
 * - only a subject `authorityBySubject` carries an entry for is touched — a
 *   subject with no required identity reference has none, several references of
 *   one subject are one entry and cost one pass, never several;
 * - only a `subject.appearance` fact sourced from the attribute-registry
 *   projection (`IMAGE_CHARACTER_ATTRIBUTE_OWNER`,
 *   docs/images/character-prompts.md §Registry-backed image appearance) is a
 *   candidate — the narrow observer-recognition catalog is untouched;
 * - only an `optional_visual` fact can be dropped — a required fact (the
 *   completeness anchor a lane's own rules still refuse on), the identity
 *   anchor, exposure, morphology, `subject.current_state`, wardrobe, pose and
 *   every requested-change claim are never inspected, let alone removed;
 * - a fact the projection already suppressed (hidden, out-of-frame, replaced,
 *   concealed) never reached `subject.facts` in the first place, so it cannot
 *   re-enter through this policy — this function only ever REMOVES from what
 *   it is handed, never adds.
 *
 * Deterministic and order-preserving over its inputs: the same subjects and the
 * same per-subject authority always drop the same keys in the same order
 * (issue #450 checklist item 7).
 */
function selectRequestAwareAppearance(
  subjects: readonly ImageSubjectDigest[],
  suppressions: readonly ImageWorldSuppression[],
  authorityBySubject: ReadonlyMap<string, ReadonlySet<CharacterAppearanceAspect>>,
): { readonly subjects: readonly ImageSubjectDigest[]; readonly suppressions: readonly ImageWorldSuppression[] } {
  if (authorityBySubject.size === 0) return { subjects, suppressions };
  const dropped: ImageWorldSuppression[] = [];
  const nextSubjects = subjects.map((subject) => {
    // PER SUBJECT (issue #551): one cast member's anchor may show today's hair
    // while another's does not, and the set that decides is that subject's own.
    const authority = authorityBySubject.get(subject.ref);
    if (authority === undefined) return subject;
    const facts = subject.facts.filter((fact) => {
      if (
        fact.concept !== "subject.appearance" ||
        fact.disposition !== "optional_visual" ||
        fact.source.owner !== IMAGE_CHARACTER_ATTRIBUTE_OWNER
      ) {
        return true;
      }
      const aspect = characterAppearanceAspect(fact.source.key);
      if (aspect === undefined || !authority.has(aspect)) return true;
      dropped.push({ key: fact.key, owner: fact.source.owner, reason: IMAGE_CHARACTER_APPEARANCE_REFERENCE_REDUNDANT });
      return false;
    });
    return facts.length === subject.facts.length ? subject : { ...subject, facts };
  });
  if (dropped.length === 0) return { subjects, suppressions };
  return { subjects: nextSubjects, suppressions: [...suppressions, ...dropped] };
}

/** Whether a binding's dialect words a `body` slot — the seam's own drop rule. */
function dialectBindsBodyReferences(binding: ImagePromptProfileBinding): boolean {
  return imagePromptDialectForBinding(binding)?.bindsBodyReferences === true;
}

/**
 * Whether a render on this resolved profile would SEND a body image — the
 * question Portrait Studio asks before it tells an owner their images are in
 * use, answered by the same rules a compile applies rather than a second copy:
 * the binding this seam would resolve must name a dialect that words the role
 * (it drops one otherwise), and the profile's reference policy must admit the
 * role — an empty allowlist admits every role, as reference planning reads it,
 * and a per-role cap of zero admits none. Capacity is not asked: a body image
 * is an optional reference a full model cuts, which is not "never sent".
 */
export function characterPromptSendsBodyReferences(input: {
  readonly profile: ResolvedImageProfile;
  readonly task: CharacterPromptTask;
  readonly bindingProfileKey?: string;
}): boolean {
  const binding = activeImagePromptBinding({
    modelSlug: baseImageModelSlug(input.profile.model.slug),
    task: input.task,
    ...(input.bindingProfileKey === undefined ? {} : { profileKey: input.bindingProfileKey }),
  });
  if (binding === null || !dialectBindsBodyReferences(binding)) return false;
  const policy = input.profile.profile.referencePolicy;
  const allowed = new Set<string>([...policy.allowedRoles, ...policy.requiredRoles]);
  if (allowed.size > 0 && !allowed.has("body")) return false;
  return policy.maxPerRole?.body !== 0;
}

/** The same edit binding and reference planner used for the actual scene request. */
export function sceneProfileSupportsPose(profile: ResolvedImageProfile | null | undefined): boolean {
  if (!profile || !profile.model.canEdit) return false;
  if (profile.model.advancedCapabilities.additionalImageInputs.some((input) =>
    input.binding.required && input.binding.field !== profile.model.referenceField)) return false;
  const binding = activeImagePromptBinding({
    modelSlug: baseImageModelSlug(profile.model.slug),
    task: "scene",
    profileKey: profile.profile.key,
    promptStrategy: "instruction_edit",
  });
  if (!binding || imagePromptDialectForBinding(binding)?.bindsScenePoseGuide !== true) return false;
  if (profile.profile.referencePolicy.requiredRoles.some((role) => role !== "pose" && role !== "identity")) return false;
  // Both must ride on the ordinary reference array for the dialect to word
  // them as distinct visual inputs. Dedicated skeleton/control fields are a
  // different product and are not part of this feature.
  return planIntentReferences(profile.model, profile.profile.referencePolicy, [
    { role: "pose", required: true },
    { role: "identity", required: true },
  ]).primary.length === 2;
}

/**
 * Resolve, assemble, compile — the whole semantic path, once.
 *
 * Throws nothing of its own: every decision is a returned discriminant. A
 * genuine defect is allowed to throw, because a lane that cannot compile the
 * program it is bound to must not quietly ship something else.
 */
export function buildCharacterPromptProgram(input: CharacterPromptProgramInput): CharacterPromptProgramResult {
  const { lane, profile, sink } = input;
  const profileKey = input.bindingProfileKey;

  // --- 0. No non-adult is drawn undressed, on any model --------------------
  // First, ahead of the binding: the answer is about the cast, not the
  // endpoint, so an unbound model must not turn it into "add a binding row".
  const nonAdultExposed = characterPromptNonAdultExposureRefusal(input.cuts);
  if (nonAdultExposed !== null) {
    sink?.push(
      diag("warn", IMAGE_CHARACTER_PROMPT_NON_ADULT_EXPOSED, "a subject who is not a resolved adult would be drawn with the chest or groin bare", {
        path: PATH,
        context: { lane, ...nonAdultExposed.context },
      }),
    );
    return nonAdultExposed;
  }

  // --- 1. The binding, on the lane's own FINAL resolved model ---------------
  // The BASE slug, not the row's own. Three seeded character models are
  // community checkpoints whose registry rows carry a `:version` pin
  // (LikeReality Pony, NSFW FLUX Dev, SDXL PuLID), and so does the LoRA-capable
  // Qwen edit wrapper an admin can still address by hand — so resolving on the
  // raw slug would answer `unbound` for four endpoints that ARE bound, and each
  // would fail every render with nothing in the binding table showing why.
  // Pinning a binding to one provider version is what `versionId` is for, and it
  // is a separate decision from which endpoint a row is about.
  const modelSlug = baseImageModelSlug(profile.model.slug);
  const binding = activeImagePromptBinding({
    modelSlug,
    task: input.task,
    ...(profileKey === undefined ? {} : { profileKey }),
    ...(input.bindingStrategy === undefined ? {} : { promptStrategy: input.bindingStrategy }),
  });
  if (binding === null) {
    return { kind: "unbound", modelSlug, task: input.task, profileKey: profileKey ?? null };
  }

  const positivePack = imagePositivePack(binding.positivePackVersionId);
  const negativePack = imageNegativePack(binding.negativePackVersionId);
  if (positivePack === null || negativePack === null) {
    const context = {
      binding: binding.id,
      positive: binding.positivePackVersionId,
      negative: binding.negativePackVersionId,
    };
    sink?.push(
      diag("warn", IMAGE_CHARACTER_PROMPT_PACK_MISSING, "a bound prompt pack version is not registered", {
        path: PATH,
        context: { lane, ...context },
      }),
    );
    return {
      kind: "refused",
      code: IMAGE_CHARACTER_PROMPT_PACK_MISSING,
      refusal: `prompt pack versions bound by ${binding.id} are not registered`,
      context,
    };
  }

  // --- 2. Plan the references before anything describes them ----------------
  // Planning runs over the bare transport shapes and returns THE SAME OBJECTS,
  // so who each identity image shows is recovered by object identity rather
  // than by re-deriving it from a role and a position — which on an ensemble
  // render is exactly the guess that binds the wrong face to the wrong person.
  const subjectByReference = new Map<ImageRenderReference, string>();
  const descriptionByReference = new Map<ImageRenderReference, string>();
  const revisionByReference = new Map<ImageRenderReference, string>();
  const sceneUseByReference = new Map<ImageRenderReference, SceneReferenceUse>();
  for (const entry of input.references) {
    if (entry.subjectId !== undefined) subjectByReference.set(entry.reference, entry.subjectId);
    if (entry.description !== undefined) descriptionByReference.set(entry.reference, entry.description);
    if (entry.appearanceRevision) revisionByReference.set(entry.reference, entry.appearanceRevision);
    if (lane === "scene" && entry.sceneUse !== undefined) sceneUseByReference.set(entry.reference, entry.sceneUse);
  }
  const subjectOf = (reference: ImageRenderReference): string | undefined => subjectByReference.get(reference);
  // Recovered by object identity for the same reason the subject is: planning
  // returns the same objects, so nothing has to re-derive which slot was which.
  const describe = (reference: ImageRenderReference): string | undefined => descriptionByReference.get(reference);
  const dialect = imagePromptDialectForBinding(binding);
  // A body image reaches only a dialect that words it; on any other it is
  // dropped HERE, before planning, so neither the prompt nor the payload
  // carries an image the program could not describe honestly.
  const unworded = dialectBindsBodyReferences(binding)
    ? []
    : input.references.filter((entry) => entry.reference.role === "body");
  const supplied = input.references.filter((entry) => !unworded.includes(entry)).map((entry) => entry.reference);
  const planned = planIntentReferences(profile.model, profile.profile.referencePolicy, supplied);
  const sentReferences = [...planned.primary, ...planned.dedicated.flatMap((field) => field.references)];
  const droppedReferences: CharacterPromptDroppedReference[] = [
    ...unworded.map((entry) => ({ reference: entry.reference, reason: "dialect_unbound" as const })),
    ...planned.dropped,
  ];
  const numbersSlots = dialect?.referenceSyntax === "numbered_images";
  if (numbersSlots && planned.renumbered) {
    const context = {
      binding: binding.id,
      supplied: supplied.map((reference) => reference.role),
      sent: planned.primary.map((reference) => reference.role),
    };
    sink?.push(
      diag("warn", IMAGE_CHARACTER_PROMPT_REFERENCES_RENUMBERED, "reference planning renumbered a numbered-slot prompt", {
        path: PATH,
        context: { lane, ...context },
      }),
    );
    return {
      kind: "refused",
      code: IMAGE_CHARACTER_PROMPT_REFERENCES_RENUMBERED,
      refusal: "reference planning moves a reference out of the slot this prompt numbers it as",
      context,
    };
  }

  // --- 3. Assemble the world digest over the lane's own cast ----------------
  // The reference facts are derived BEFORE the cast, because whether a subject is
  // named depends on whether the payload carries an image of them — a question
  // only the planned send list can answer.
  const references = referenceFacts(lane, subjectOf, sentReferences);
  // Computed once and reused below: the request-aware appearance selection
  // (issue #450) asks the identical question `castAssembly`'s naming policy
  // and the digest's own identity anchor already ask — which subjects the
  // planned send list actually names — and the three must never disagree.
  const anchoredSubjects = referenceAnchoredSubjects(references);

  // --- 3a. How much of each person their references still show (issue #551) --
  // ONE verdict per subject, never per slot. The seam and the dialect answer
  // two halves of the same question — which text to drop, and which preserve
  // clause to word — and a per-slot answer on one side and a per-subject answer
  // on the other is exactly how a prompt comes to preserve hair "exactly as
  // shown" beside a sentence that states it.
  //
  // The resolved dialect's own declared authority is read here rather than
  // after the assembly, because it now gates the verdict itself: a dialect that
  // declares no reference authority drops no text, so telling it a verdict
  // would invite it to word a wider lock over text that still states hair
  // ({@link CHARACTER_REFERENCE_AUTHORITY_BY_DIALECT} is the one table that
  // says which dialects reviewed this contract).
  const explicitSceneRoles = sceneUseByReference.size > 0;
  const referenceAuthority = CHARACTER_REFERENCE_AUTHORITY_BY_DIALECT[binding.promptDialectId] ??
    (explicitSceneRoles ? SCENE_REFERENCE_AUTHORITY[binding.promptDialectId] : undefined);

  const currentRevisionBySubject = new Map(
    input.cuts.map((cut) => [cut.subjectId, appearanceRevisionOf(cut.attributes)] as const),
  );
  const slotPreservation = (reference: ImageRenderReference): AppearancePreservationMode | undefined => {
    if (reference.role !== "identity") return undefined;
    const subjectId = subjectOf(reference);
    // An unattributed identity slot shows somebody this compile cannot name, so
    // there is no current appearance to compare it against and no honest claim
    // to make about it.
    if (subjectId === undefined) return undefined;
    return compareAppearanceRevision(
      revisionByReference.get(reference) ?? null,
      currentRevisionBySubject.get(subjectId) ?? null,
    );
  };
  // Aggregated over every SENT identity reference rather than over the numbered
  // slots alone, so the weakest-wins rule holds over the same set
  // `anchoredSubjects` is built from. The two lists agree today — reference
  // planning binds only CONTROL roles to dedicated provider fields, so every
  // identity image is a numbered slot — and this is what keeps them agreeing if
  // an endpoint ever gains a dedicated identity field.
  const preservationBySubject = new Map<string, AppearancePreservationMode>();
  for (const reference of sentReferences) {
    const mode = slotPreservation(reference);
    const subjectId = subjectOf(reference);
    if (mode === undefined || subjectId === undefined) continue;
    const ref = `subject.${subjectId}`;
    if (!anchoredSubjects.has(ref)) continue;
    const seen = preservationBySubject.get(ref);
    preservationBySubject.set(ref, seen === undefined ? mode : weakestPreservation(seen, mode));
  }
  // A COVERED HEAD is never `matches`, whatever the revision says.
  //
  // The revision digests attributes; hair occlusion comes from the wardrobe
  // this render draws, so a subject whose appearance has not moved an inch
  // still reads `matches` while wearing a hijab or a helmet. Taken at face
  // value that compiles the reference's hair into the preserve set AND the
  // concealment sentence that says no hair is visible, over text the selection
  // has already dropped — which is the #544 F4 defect this dialect's lock was
  // narrowed to end, arriving from the other direction (issue #312).
  //
  // Downgraded to `unknown` rather than `differs`: nothing about her appearance
  // has changed, so there is nothing to announce. `unknown` is the band's
  // pre-existing behaviour — the ordinary lock, the concealment sentence, and
  // no correction — which is precisely what a covered head should compile.
  for (const cut of input.cuts) {
    if (cut.hairOcclusion !== "full") continue;
    const ref = `subject.${cut.subjectId}`;
    if (preservationBySubject.get(ref) === "matches") preservationBySubject.set(ref, "unknown");
  }
  /** The verdict the dialect is told, which is the subject's and not the slot's. */
  const preservationOf = (reference: ImageRenderReference): AppearancePreservationMode | undefined => {
    if (referenceAuthority === undefined || reference.role !== "identity") return undefined;
    const subjectId = subjectOf(reference);
    if (subjectId === undefined) return undefined;
    return preservationBySubject.get(`subject.${subjectId}`);
  };
  const cast = castAssembly(
    input.cuts,
    input.read,
    {
      ...(input.scene === undefined ? {} : { scene: input.scene }),
      ...(input.location === undefined ? {} : { location: input.location }),
      ...(input.camera === undefined ? {} : { camera: input.camera }),
    },
    input.intimateReveal === true,
    explicitSceneRoles && dialect?.referenceSyntax === "role_labels" && input.cuts.length > 1
      ? "label"
      : CHARACTER_LANE_SUBJECT_NAMING[lane],
    anchoredSubjects,
  );
  if ("code" in cast) {
    sink?.push(
      diag("warn", cast.code, "a character cast could not be folded into one digest", {
        path: PATH,
        context: { lane, detail: cast.detail },
      }),
    );
    return {
      kind: "refused",
      code: cast.code,
      refusal: `the cast for this render could not be assembled: ${cast.detail}`,
      context: { detail: cast.detail, subjects: input.cuts.map((cut) => cut.subjectId) },
    };
  }
  // Assembled twice on purpose. The change contract derives its preserve set
  // from the REAL subject slices, which do not exist until the assembly has
  // run, so the first pass carries a placeholder operation the slices do not
  // depend on and the second replaces it wholesale.
  const assembly = {
    ...cast,
    // The lane's own age policy, decided by the table above and never by input.
    apparentAge: CHARACTER_LANE_APPARENT_AGE[lane],
    ...(lane === "avatar" && input.task === "portrait" && sentReferences.length === 0 ? { basePortrait: true as const } : {}),
    references,
  };
  const preview = assembleCharacterWorldDigest({ ...assembly, operation: characterPortraitImageOperation() });
  // The declared reference authority applied per subject — never the lane, never
  // a caller input (issue #450). Which of the dialect's two sets a subject gets
  // is NOT that subject's own verdict alone (issue #551 Codex finding): the
  // 2511 lock is one clause for the whole bound cast, and it widens to cover
  // hair and build only when EVERY anchored subject's reference is `matches`
  // (`currentLookLockScope`, `@vesper/image-system`) — a mixed cast keeps the
  // ordinary lock for everyone, so a subject whose own reference is current
  // still needs their hair and build stated in text when a castmate's is stale
  // or unknown. `currentLookLockCoversSubject` is the exact predicate the
  // dialect itself reads to choose that sentence, so the two sides can never
  // disagree about whether a subject's hair and build ended up covered.
  const authority = referenceAuthority ?? NO_CHARACTER_REFERENCE_AUTHORITY;
  const lockScope = currentLookLockScope(
    [...anchoredSubjects].map((ref) => preservationBySubject.get(ref) ?? "unknown"),
  );
  const authorityBySubject = new Map<string, ReadonlySet<CharacterAppearanceAspect>>();
  for (const ref of anchoredSubjects) {
    const verdict = preservationBySubject.get(ref) ?? "unknown";
    const aspects = explicitSceneRoles && verdict !== "matches"
      ? NO_CHARACTER_REFERENCE_AUTHORITY.base
      : (explicitSceneRoles && (dialect?.referenceSyntax === "role_labels" && verdict === "matches")) ||
          currentLookLockCoversSubject(lockScope, verdict)
        ? authority.whenAppearanceMatches
        : authority.base;
    if (aspects.size > 0) authorityBySubject.set(ref, aspects);
  }
  const selected = selectRequestAwareAppearance(
    preview.input.subjects ?? [],
    preview.input.suppressions ?? [],
    authorityBySubject,
  );
  const subjects = selected.subjects;
  const built = buildImageWorldDigest({
    ...preview.input,
    subjects,
    suppressions: selected.suppressions,
    operation: input.operation(subjects),
  });
  for (const issue of built.issues) {
    sink?.push(
      diag("info", issue.code, "a character world digest dropped a fact it could not carry", {
        path: PATH,
        context: { lane, detail: issue.detail },
      }),
    );
  }

  // --- 4. Compile -----------------------------------------------------------
  // Only the first surviving identity slot of each subject speaks the wardrobe
  // rule; it still follows that subject after trimming or anchor substitution.
  const statedWardrobe = new Set<string>();
  const sceneUseOf = (reference: ImageRenderReference): SceneReferenceUse | undefined => {
    const use = sceneUseByReference.get(reference);
    const subject = subjectOf(reference);
    if (use?.kind !== "identity" || subject === undefined || use.wardrobe === undefined) return use;
    if (statedWardrobe.has(subject)) return { kind: "identity", front: use.front };
    statedWardrobe.add(subject);
    return use;
  };
  const compiled = compileImagePromptProgram({
    digest: built.digest,
    binding,
    positivePack,
    negativePack,
    references: dialectReferences(subjectOf, describe, preservationOf, sceneUseOf, planned.primary),
    ...(input.register === undefined ? {} : { register: input.register }),
    // The route's own permission, the same decision that projected the reveal
    // facts above — never re-derived from the facts. A dialect that must state
    // nudity in words (Qwen Image 2.1 carries no anatomy LoRA) may do so only
    // here; bare coverage on a route that permits nothing stays coverage.
    // Spread only when granted, so every other compile is unchanged.
    ...(input.intimateReveal === true ? { intimatePermitted: true } : {}),
    budget: imagePromptBudgetFromBinding(profile.model.advancedCapabilities.prompt),
    // The probed negative binding is the only honest source for whether this
    // version has a field at all. An empty `advancedCapabilities` means nobody
    // has looked, which is not the same as "yes".
    negativeFieldAvailable: profile.model.advancedCapabilities.controls.negativePrompt !== undefined,
    expectedSubjectRefs: input.cuts.map((cut) => `subject.${cut.subjectId}`),
    refuseOnMissingRequired: input.refuseOnMissingRequired,
    ...(sink === undefined ? {} : { sink }),
  });
  if (!compiled.ok) {
    sink?.push(
      diag("warn", compiled.refusal.code, compiled.refusal.message, {
        path: PATH,
        context: { lane, ...compiled.refusal.context },
      }),
    );
    return {
      kind: "refused",
      code: compiled.refusal.code,
      refusal: compiled.refusal.message,
      context: compiled.refusal.context,
    };
  }

  return {
    kind: "compiled",
    prompt: compiled.compiled.positiveText,
    negativePrompt: compiled.compiled.negativeText,
    meta: {
      [IMAGE_PROMPT_PROGRAM_META_KEY]: compiled.compiled.promptProgramProvenance,
      [IMAGE_WORLD_STATE_META_KEY]: compiled.compiled.worldStateProvenance,
      // What this render's own output DEPICTS, per person (issue #551). Every
      // lane already merges this meta onto the row it reserves, so the one
      // image that can become somebody's identity reference later is stamped
      // here, once, from the cut it was actually drawn from — rather than by
      // each lane re-reading the character at some later moment and recording
      // an appearance the picture never had.
      [APPEARANCE_REVISION_META_KEY]: Object.fromEntries(currentRevisionBySubject),
    },
    binding,
    sentReferences,
    numberedReferences: planned.primary,
    droppedReferences,
    missingRequired: preview.missingRequired,
    subjects,
    keptClaimIds: compiled.compiled.promptProgramProvenance.positiveClaimIds,
  };
}

// ---------------------------------------------------------------------------
// The transport every character lane sends on
// ---------------------------------------------------------------------------

/** The prompt channels one character render sets on its intent. */
export interface CharacterPromptTransport {
  readonly prompt: string;
  /** The compiled exclusions, normalized — absent when the program compiled none. */
  readonly controls?: { readonly negativePrompt: string };
}

/**
 * The prompt channels a compiled render sends, decided in ONE place because
 * they must move together: the positive text as the intent's `prompt` — the
 * intent's only prompt channel — and the compiled exclusions as the normalized
 * control, never as a second prompt. A character render has nothing but the
 * program to send.
 *
 * The compiled exclusions ride the normalized control so they reach a provider
 * only through the version's own probed `negative_prompt` binding, and are
 * recorded as a dropped control otherwise. Null or empty means this endpoint
 * compiled no exclusions — every character endpoint today, since none has a
 * negative block enabled that its dialect can transport — and no key is
 * invented.
 */
export function characterPromptTransport(compiled: {
  readonly prompt: string;
  readonly negativePrompt: string | null;
}): CharacterPromptTransport {
  const negative = compiled.negativePrompt;
  return {
    prompt: compiled.prompt,
    ...(negative === null || negative.length === 0 ? {} : { controls: { negativePrompt: negative } }),
  };
}

// ---------------------------------------------------------------------------
// The variant lane's operation policy
// ---------------------------------------------------------------------------

/**
 * The variant kinds' change concepts — the ONE mapping the variant lane
 * compiles through.
 *
 * The concept is not prose: it never reaches the prompt text. It does exactly
 * two things — it is the sole input to the preserve-set derivation
 * (`characterChangeContract` keeps every required anchor whose concept the
 * change does not name), and it rides as claim metadata into the program
 * fingerprint.
 *
 * Three of these names — `subject.pose`, `subject.expression` and
 * `location.identity` — are registered concepts that no CHARACTER fact is ever
 * projected as: `conceptOfSegmentKind` sends a pose segment to
 * `subject.body_language`, a current-state segment to `subject.current_state`
 * and a setting segment to `location.contents`. They therefore exclude nothing
 * from the preserve set. That is harmless today and correct by accident — the
 * only mandatory sources in the registry are adapted anatomy and species
 * feature groups (`subject.morphology`) and on-body wardrobe
 * (`subject.wardrobe`), so a pose or expression variant preserves morphology
 * and the outfit, which is what it should preserve. It stops being harmless the
 * day a body-language or current-state attribute is marked mandatory: `pose`
 * would then preserve the very body language it was asked to change.
 *
 * Left as it is, deliberately. The three names cost nothing today and fixing
 * them changes what every pose, expression and setting variant preserves, which
 * is a wording decision with output consequences rather than a typo — so it
 * belongs to whichever trial grades those kinds, not to this migration.
 */
export const VARIANT_CHANGE_CONCEPTS: Record<PortraitVariantKind, ImageConceptId> = {
  pose: "subject.pose",
  outfit: "subject.wardrobe",
  expression: "subject.expression",
  setting: "location.identity",
  nsfw_test: "subject.pose",
};

/** The variant lane's operation contract for one kind and instruction. */
export function variantChangeOperation(
  kind: PortraitVariantKind,
  instruction: string,
): (subjects: readonly ImageSubjectDigest[]) => ImageOperationContract {
  return (subjects) =>
    characterVariantImageOperation({
      change: characterChangeContract({ concept: VARIANT_CHANGE_CONCEPTS[kind], value: instruction.trim() }, subjects),
    });
}
