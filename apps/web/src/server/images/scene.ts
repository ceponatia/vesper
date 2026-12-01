import { and, eq } from "drizzle-orm";
import { db, imageReferences, images } from "../db";
import {
  classifyImageFailure,
  composerDisablesReasoning,
  composerFallbackModelId,
  generateCheckedBounded,
  isDemoMode,
  qualifiedImageModelIdentity,
  sceneComposerModelId,
  withPaidRenderOutputRecorder,
} from "../ai";
import { runGameplayImage } from "./gameplay-image-system";
import { renderAttemptMeta } from "./render-intent";
import { logDiagnostics } from "@/server/log";
import { diag, DiagnosticCollector, teeSink, type Diagnostic, type DiagnosticSink } from "@/contracts/diagnostics";
import {
  attemptReferenceCount,
  type ImageLoraRenderBinding,
  type ImageProviderFailure,
  type ProviderRenderResult,
  providerWorkSpent,
  type ResolvedImageAttempt,
  routeSceneAttempts,
  type SceneAttemptId,
  type SceneRenderRequest,
} from "@vesper/image-system/server";
import type { IdentityReferenceProvenance } from "@vesper/image-system/identity";
import { IMAGE_TARGET_ASPECT, referenceCapacity, imageModelProvider } from "@vesper/image-system/catalog";
import type {
  ImageReferenceRole,
  ImageRenderReference,
  RenderAdvisory,
  ResolvedImageProfile,
  SceneReferenceMode,
  SceneVisualReference,
  SceneVisualReferenceKind,
} from "@vesper/image-system";
import { planIntentReferences, type SceneFaceVisibility, type SceneReferenceWardrobe } from "@vesper/image-system/authoring";
import type { SceneGenState } from "@/contracts/state/scene-gen";
import { imageMeta, RENDER_ATTEMPT_META_KEY, type ImageEntityKind } from "./asset-storage";
import { paidOutputRecorderForRow, runImagePipeline } from "./assets";
import {
  buildCharacterPromptProgram,
  characterPromptTransport,
  sceneProfileSupportsPose,
  type CharacterPromptProgram,
  type CharacterPromptReference,
  type CharacterPromptTransport,
} from "./character-prompt-program";
import { characterSceneImageOperation } from "@/contracts/images/character-digest";
import type { IntimateRouteProvenance } from "@/contracts/images/intimate-scene-lora";
import type { ReferenceViewAngleId, ReferenceViewWardrobe } from "@/contracts";
import { REFERENCE_VIEW_DROPPED_FOR_CAPACITY, REFERENCE_VIEW_UNAVAILABLE } from "./reference-view-consume";
import { monogramSvg } from "./monogram";
import type { SceneSubjectVisualSlice } from "./scene-subject-visual";
import {
  buildSceneComposerPrompt,
  type SceneComposerContext,
  sceneComposerSystem,
  type SceneSpec,
  sceneSpecSchema,
} from "./prompts-scene-composer";
import { heuristicFocalName, resolveScenePlan, type SceneRenderPlan } from "./prompts-scene-plan";
import { lowerScenePlan, type SceneLoweringViewer } from "./scene-lowering";

export { sceneProfileSupportsPose };

export const SCENE_SUBMISSION_UNCONFIRMED_META_KEY = "sceneSubmissionUnconfirmed";

export type SceneComposeInput = SceneComposerContext & {
  sink?: DiagnosticSink;
  /**
   * The conversation's admin-set composer model (`character_chats.scene_composer_model`,
   * a curated `SCENE_COMPOSER_MODELS` id). Empty/absent/unknown ⇒ the curated default,
   * which is what every chat that has never been switched sends — so this is additive
   * and the untouched path is byte-identical.
   */
  composerModel?: string | null;
};

/** Each composer rung's budget (docs/resilience.md §3): a render waits on this, and there are two rungs at most, so each stays tight. */
const SCENE_COMPOSER_TIMEOUT_MS = 30_000;

/**
 * Compose a validated render plan from the current scene context.
 *
 * TWO model calls at most, on two models (owner ruling
 * 2026-08-10). The primary runs on the composer's own seam and is asked with **no fallback**
 * on purpose: `generateChecked` answers a missing fallback with the schema's own defaults,
 * which parse cleanly and would look exactly like a successful composition — the refusal
 * would be invisible and the second model would never be asked. Reading `degraded` is what
 * makes a refusal or a schema miss visible enough to retry. A timed-out primary degrades the
 * exact same way (`generateCheckedBounded` resolves `{ value: null, degraded: true }` with no
 * fallback configured), so a stalled first rung also falls through to the retry rung.
 *
 * The retry is the approved refusal fallback (`composerFallbackModelId` — a model already
 * trusted with this repo's most explicit text, and guaranteed not to be the primary itself),
 * and it carries the heuristic fallback, so the terminal degrade stays today's deterministic
 * spec — never a failed render, and never a stalled one either.
 */
export async function composeSceneSpec(input: SceneComposeInput): Promise<SceneRenderPlan> {
  const { sink, composerModel, ...context } = input;
  const fallback = (): SceneSpec => heuristicSceneSpec(context);
  const request = {
    schema: sceneSpecSchema,
    system: sceneComposerSystem(context.embodiedViewer === true),
    prompt: buildSceneComposerPrompt(context),
    code: "images.scene_composer",
    sink,
  };
  const bound = { timeoutMs: SCENE_COMPOSER_TIMEOUT_MS, timeoutCode: "images.scene_composer.timeout" };
  // Resolved ONCE: the id is read four times below (the call, the diagnostic, its context,
  // and the fallback's collision check), and re-resolving would let a mid-compose default
  // change split the ladder across two models nobody chose.
  const primaryModelId = sceneComposerModelId(composerModel);
  const primary = await generateCheckedBounded(
    {
      ...request,
      modelId: primaryModelId,
      disableReasoning: composerDisablesReasoning(primaryModelId),
    },
    bound,
  );
  if (!primary.degraded && primary.value) return resolveScenePlan(primary.value, context, sink);
  // Demo mode degrades every model call by design, so a second one buys nothing but noise —
  // and the primary's own `.degraded` diagnostic has already said what happened.
  if (isDemoMode()) return resolveScenePlan(fallback(), context, sink);
  const fallbackModelId = composerFallbackModelId(primaryModelId);
  sink?.push(
    diag("info", "images.scene_composer.model_fallback", `scene composer degraded on ${primaryModelId} — retrying on ${fallbackModelId}`, {
      context: { primary: primaryModelId, fallback: fallbackModelId },
    }),
  );
  const retry = await generateCheckedBounded(
    {
      ...request,
      modelId: fallbackModelId,
      fallback,
      // Resolved for the RUNG, not inherited from the primary: the fallback is an Aion
      // endpoint, which rejects `reasoning:{enabled:false}` outright.
      disableReasoning: composerDisablesReasoning(fallbackModelId),
    },
    bound,
  );
  return resolveScenePlan(retry.value ?? fallback(), context, sink);
}

function heuristicSceneSpec(context: SceneComposerContext): SceneSpec {
  const focalName = heuristicFocalName(context.present, context.recentNarration ?? []);
  const focal = context.present.find((character) => character.name === focalName);
  return sceneSpecSchema.parse({
    focalCharacter: focalName,
    pose: focal ? focal.posture || "standing naturally, relaxed" : "",
    activity: focal?.activity ?? "",
    others: context.present
      .filter((character) => character.name !== focalName)
      .map((character) => ({
        name: character.name,
        action: [character.posture, character.activity].filter(Boolean).join("; "),
      })),
    setting: [context.locationName, context.locationDescription].filter(Boolean).join(" — ").slice(0, 300),
    lighting: heuristicLighting(context.timeOfDay),
  });
}

const TIME_OF_DAY_LIGHTING: Record<string, string> = {
  dawn: "pale dawn light",
  day: "soft natural daylight",
  dusk: "warm dusk light",
  night: "dim night-time lighting",
};

/**
 * The light a time of day implies, for a plan whose lighting nobody wrote.
 *
 * Exported for the staged-scene lab lane, which has no composer to ask and no
 * chat to read one off: an admin who states `night` and no lighting gets the
 * same phrase the chat lane's own fallback spec would have produced, rather than
 * a second table saying nearly the same thing. Anything outside the four words
 * falls through to the neutral phrase, which is why both callers can pass free
 * text at it.
 */
export function heuristicLighting(timeOfDay: string | undefined): string {
  return (timeOfDay && TIME_OF_DAY_LIGHTING[timeOfDay]) || "soft natural light";
}

/**
 * One person named on either side of the cast-integrity comparison in
 * {@link renderResolvedScene} — read off a character reference the render was
 * asked to draw, or off a committed cut it compiled. The id is what the two
 * sides are matched on; the name is for the refusal an operator reads.
 */
interface IntendedCastMember {
  readonly id: string;
  readonly name: string;
}

/** The people one half of a cast disagreement names, for the refusal an operator reads. */
function castNames(members: readonly IntendedCastMember[]): string {
  return members.map((member) => member.name).join(", ");
}

/**
 * One reference view the caller selected for a cast member, resolved and loaded
 * (`reference-view-consume.ts`) before the render was asked for.
 *
 * Travels BESIDE `references` rather than in it. That list is the render's
 * account of WHO it draws — the cast-integrity comparison, the intimate gate and
 * the `image_references` rows all read it, and every one of them means one entry
 * per person. A view is a second image of somebody already in it, so putting it
 * there would say the scene draws that character twice.
 */
export interface SceneRenderReferenceView {
  /** The cast member this view depicts — the same id their character reference carries. */
  readonly characterId: string;
  /** The view asset itself; its bytes ride in `referenceBuffers` like every other reference's. */
  readonly imageId: string;
  /** The accepted portrait the view was derived from — provenance, never sent. */
  readonly sourceImageId: string;
  readonly angle: ReferenceViewAngleId;
  readonly wardrobe: ReferenceViewWardrobe;
  /** `hidden` is what earns the anchor substitution under a one-slot capacity. */
  readonly faceVisibility: SceneFaceVisibility;
  /** The member's display name, for the reference's diagnostic label. */
  readonly name: string;
  /** The clause the prompt introduces this slot with — the angle registry's own words. */
  readonly description: string;
  /** Copied from the member's own anchor, so the intimate gate is unchanged. */
  readonly allowForIntimate: boolean;
}

/** What `meta.referenceViews` records: which view anchored which person, and how. */
export interface SceneReferenceViewProvenance {
  readonly characterId: string;
  readonly angle: ReferenceViewAngleId;
  readonly wardrobe: ReferenceViewWardrobe;
  readonly imageId: string;
  readonly sourceImageId: string;
  /** The view was sent IN PLACE OF the identity anchor (the one-slot hidden-face ruling). */
  readonly substitutedAnchor: boolean;
}

export interface SceneAssetLinkage {
  ownerId: string;
  entityKind?: ImageEntityKind;
  entityId?: string;
  chatId?: string;
  anchorMessageId?: string;
}

export interface RenderResolvedSceneInput {
  plan: SceneRenderPlan;
  references: SceneVisualReference[];
  referenceBuffers: Map<string, Buffer>;
  /**
   * What each stored reference image DEPICTS — its appearance revision, keyed by
   * the same image id the buffers are (issue #551,
   * `contracts/images/appearance-revision.ts`).
   *
   * Supplied by the caller that resolved the references, because only it knows
   * whether a cast member anchored on a freshly minted look or on an older
   * accepted portrait. A missing entry — every caller before this field existed,
   * every uploaded portrait — compares as `unknown` and compiles the prompt this
   * lane compiled then.
   */
  referenceAppearanceRevisions?: ReadonlyMap<string, string>;
  /** Only authoritative live wardrobe reads, never description from the composer or a reference. */
  sceneWardrobe?: ReadonlyMap<string, SceneReferenceWardrobe>;
  /** Both images are required for an explicit pose request. The front is the character's usual identity slot. */
  poseReference?: { readonly imageId: string; readonly characterId: string; readonly frontImageId: string };
  linkage: SceneAssetLinkage;
  mode?: SceneReferenceMode;
  /** The resolved scene profile and its model; null when none is offered. */
  profile?: ResolvedImageProfile | null;
  /**
   * A library LoRA the CALLER already resolved against `profile`'s model,
   * version and task (`resolveIntimateSceneLoraRoute` — the intimate-scene
   * route, and the only source of one today).
   *
   * Passed rather than resolved here for the reason the lab passes its own: the
   * decision to take the LoRA route is also the decision about which model it
   * pairs with, and both have to be made before the row is reserved, because the
   * row records the model it will run on. Resolving again inside the render would
   * read the library twice and could disagree with the profile that was already
   * chosen.
   *
   * Absent — every render but an intimate staged one — leaves the intent
   * byte-identical to what it was before this field existed.
   */
  resolvedLora?: ImageLoraRenderBinding;
  /**
   * The intimate route's own record (`IntimateRouteProvenance`) — the library
   * row it sent, by id, or null, and why — present exactly when the caller took
   * the intimate route. Written at reserve time beside `lora`, the same field
   * a `bare` reference view and an `nsfw_test` variant record. Absent leaves the
   * row byte-identical to what it was before this field existed.
   */
  intimateRoute?: IntimateRouteProvenance;
  flavor?: string;
  /**
   * Identity-pack provenance for the anchors the caller PLANNED to send,
   * persisted on the row's `meta.identityReferences`. Only the
   * flag-on caller supplies it. What persists is narrowed to the references the
   * render actually sent: a refused render (`failedPrecondition`) records none,
   * and a fallback rung or a capacity trim drops the entries whose bytes never
   * reached the provider.
   */
  identityProvenance?: IdentityReferenceProvenance[];
  /**
   * The matching reference views the caller selected for this shot, already
   * consumability-checked and loaded.
   *
   * Optional in the strongest sense: absent — and present-but-unsendable — leaves
   * the render byte-identical to the front-anchored one it has always been. A
   * view that cannot be selected, cannot be read, or cannot be fitted is never
   * an error and never a refusal; it is an INFO line and today's picture.
   */
  referenceViews?: readonly SceneRenderReferenceView[];
  /**
   * The app-owned `meta.visualState` fragment from the visual image digest
   * (image-lane-consolidation Stages 3–4) — `{ visualState: <provenance> }`. One
   * record however many people the scene draws: the cast seam
   * (`scene-subject-visual.ts` §"One render, N cuts") folds each subject's cut
   * into a single provenance carrying one `subjects[]` entry per person. Merged
   * into the row's reserve-time meta as a SIBLING of the package-owned render
   * provenance, so a failed or refused render still records which visual moment
   * fed it.
   */
  visualStateMeta?: Record<string, unknown>;
  /**
   * Every person this render draws, as their own realized cut, in cast order
   * (issue #256).
   *
   * The scene's ONLY prompt input. Present for the chat scene caller, which
   * commits one cut per present cast member; absent, there is nothing to compile
   * a program from, every provider rung is dropped and the render fails — the
   * scene has no second prompt system to draw from.
   *
   * The WHOLE cast, not the focal alone: a two-person scene compiles a program
   * that states both people, binds each identity reference to its own subject
   * and asserts a subject count of two. Handing over one cut would compile a
   * prompt describing one woman for a payload carrying two faces.
   *
   * Checked rather than trusted, and symmetrically: this list and the character
   * references naming a library entity must name the same people, once each, or
   * the render refuses before provider spend
   * (`images.scene_render.cast_mismatch`). A person short, a person extra or
   * one person twice is never rendered as a quieter scene.
   */
  cast?: readonly SceneSubjectVisualSlice[];
  /**
   * The person behind the lens, as their own resolved sheet (issue #390).
   *
   * Never a cast member: the viewer has no subject slice, no identity reference
   * and no place in `operation.subjectCount`. This is only what an EMBODIED
   * first-person frame says about the limbs it crops in — the skin and build
   * that keep a foreground forearm the same person's forearm across renders,
   * and, on a route that permits it, their own exposed anatomy.
   *
   * Absent leaves the render exactly as it was before the field existed: the
   * frame still states its own geometry, and nothing invents a body for it.
   */
  viewer?: SceneLoweringViewer;
  /**
   * Non-null refuses the render before generation: the row is reserved and
   * failed with this text, no provider is called. The flag-on identity-pack
   * refusal settles here — a scene may not substitute another reference for a
   * blocked pack, and a silent no-reference render would be that substitution
   * with extra steps.
   */
  failedPrecondition?: string | null;
  logResult: (imageId: string, status: string, startedMs: number) => void;
  sink?: DiagnosticSink;
}

/**
 * Shared attempt-chain core for scene renders. ONE model runs the whole chain —
 * the chain is its degradation ladder (multi-reference → single-reference →
 * bare prompt), not a hop between vendors. A referenced edit never degrades to
 * an unrelated text-to-image person, and a failure on the chosen model stays
 * visible rather than being papered over by a different one.
 *
 * The compiled prompt program is the whole of the scene's words. Every rung that
 * reaches a provider carries one, and a rung that compiles none is dropped from
 * the ladder rather than handed a second description assembled somewhere else —
 * see the per-rung compile below for why one prompt system is the point and not
 * an economy.
 */
export async function renderResolvedScene(input: RenderResolvedSceneInput): Promise<string> {
  const demo = isDemoMode();
  const { plan, references, linkage, poseReference } = input;
  const mode = poseReference ? "multi" : input.mode ?? "single";
  const collected = new DiagnosticCollector();
  const sink: DiagnosticSink = input.sink ? teeSink(input.sink, collected) : collected;
  const profile = input.profile ?? null;
  const model = profile?.model ?? null;
  // Ordered reference SPECS, not bare buffers: the chain's rungs send different
  // subsets, and a subset of anonymous buffers cannot say whether the one it
  // kept is the character or the room. The role travels with the bytes from here
  // on, which is what lets the render intent report a dropped location instead
  // of "reference 2".
  const imageRefs = references.filter((reference) => Boolean(reference.imageId));
  // Which cast member each identity image shows, recorded as the render
  // references are built rather than re-derived by index afterwards: a reference
  // whose bytes never loaded is dropped here, so the two lists do not stay
  // aligned. The scene reference carries the library entity id, so this is a
  // read rather than a guess — and on an ensemble render a guess is the claim
  // that both photographs show the same woman.
  const subjectByReference = new Map<ImageRenderReference, string>();
  // What each slot's prompt sentence says the image IS. Only a reference view
  // ever carries one: it is the second image of somebody the payload already
  // shows, and a slot that says nothing but "this is Mira" twice is a slot the
  // model may read as a second woman.
  const describeByReference = new Map<ImageRenderReference, string>();
  // Each member's identity anchor, by library entity id — what a hidden-face
  // view stands in for when there is only one slot to have.
  const anchorByCharacter = new Map<string, ImageRenderReference>();
  // Split at build time rather than trusted from the caller's order, because the
  // scarcity rule is stated over these bands: people first, then the views that
  // depict them, then the place. Callers already order people before the place —
  // identity is what the cast ruling protects — and this holds them to it.
  const castReferences: ImageRenderReference[] = [];
  const settingReferences: ImageRenderReference[] = [];
  for (const reference of imageRefs) {
    const buffer = reference.imageId ? input.referenceBuffers.get(reference.imageId) : undefined;
    if (!buffer) continue;
    const rendered: ImageRenderReference = {
      role: sceneReferenceRole(reference.kind),
      ...(reference.kind === "character" ? { required: true } : {}),
      buffer,
      ...(reference.imageId ? { sourceImageId: reference.imageId } : {}),
      ...(reference.name ? { name: reference.name } : {}),
    };
    if (reference.kind === "character") {
      if (reference.entityId !== undefined) {
        subjectByReference.set(rendered, reference.entityId);
        anchorByCharacter.set(reference.entityId, rendered);
        if (poseReference?.frontImageId === reference.imageId) {
          describeByReference.set(rendered, "in the approved front likeness reference, for facial identity and proportions only; use the pose guide for posture and viewpoint");
        }
      }
      castReferences.push(rendered);
      continue;
    }
    settingReferences.push(rendered);
  }

  // The model's own capacity, not a literal 3: a two-character cast plus a place
  // is three references on Qwen Edit 2511 and would have been silently trimmed to
  // the old constant on any model that takes more. Callers order people before
  // the place, so a short capacity drops the setting rather than a character.
  const multiCapacity = model ? referenceCapacity(model).max : 1;

  // -------------------------------------------------------------------------
  // The matching reference views
  // -------------------------------------------------------------------------
  //
  // A view enters as an OPTIONAL identity reference for the member it depicts:
  // `required: false`, so the render-intent planner drops it silently under a
  // squeeze rather than refusing the plan, and behind every anchor, so the faces
  // the cast ruling protects take the slots first.
  //
  // ONE exception, and it is the whole reason the face visibility travels: on a
  // model with a single reference slot, a view whose angle HIDES the face
  // replaces its member's anchor instead of losing to it. The anchor is a
  // portrait; on a shot taken from behind there is no face in the frame for its
  // face to lock, so keeping it spends the only slot on the half of the person
  // this picture does not contain. The substitute is derived from that same
  // accepted portrait, so the pack remains the only identity source either way.
  const viewReferences: ImageRenderReference[] = [];
  const referenceViews: SceneReferenceViewProvenance[] = [];
  for (const view of poseReference ? [] : input.referenceViews ?? []) {
    const buffer = input.referenceBuffers.get(view.imageId);
    if (!buffer) {
      // The caller loaded the bytes and then did not hand them over. Degrades
      // like every other miss: this render is the one it always was.
      sink.push(
        diag("info", REFERENCE_VIEW_UNAVAILABLE, `the ${view.angle} reference view carried no bytes to send`, {
          context: { characterId: view.characterId, angle: view.angle, wardrobe: view.wardrobe, reason: "missing_bytes" },
        }),
      );
      continue;
    }
    const anchor = anchorByCharacter.get(view.characterId);
    // A supplemental angle cannot stand in for someone whose anchor is missing.
    if (!anchor) continue;
    const substitutes = multiCapacity <= 1 && view.faceVisibility === "hidden";
    const rendered: ImageRenderReference = {
      role: "identity",
      required: substitutes,
      buffer,
      sourceImageId: view.imageId,
      ...(view.name ? { name: view.name } : {}),
    };
    subjectByReference.set(rendered, view.characterId);
    describeByReference.set(rendered, view.description);
    if (substitutes) {
      castReferences.splice(castReferences.indexOf(anchor), 1, rendered);
    } else {
      viewReferences.push(rendered);
    }
    referenceViews.push({
      characterId: view.characterId,
      angle: view.angle,
      wardrobe: view.wardrobe,
      imageId: view.imageId,
      sourceImageId: view.sourceImageId,
      substitutedAnchor: substitutes,
    });
  }

  const poseBytes = poseReference ? input.referenceBuffers.get(poseReference.imageId) : undefined;
  const poseRenderReference: ImageRenderReference | undefined = poseReference && poseBytes && poseBytes.length > 0
    ? { role: "pose", required: true, buffer: poseBytes, sourceImageId: poseReference.imageId }
    : undefined;
  const poseFront = poseReference ? anchorByCharacter.get(poseReference.characterId) : undefined;
  const poseProblem = poseReference
    ? !sceneProfileSupportsPose(profile) || demo
      ? "Choose a scene model that accepts a pose and a character reference together."
      : poseReference.imageId === poseReference.frontImageId || !poseRenderReference ||
          poseFront?.sourceImageId !== poseReference.frontImageId || castReferences.length !== 1
        ? "The selected pose or approved front reference is no longer available. Reopen Add pose and choose again."
        : null
    : null;
  const orderedReferences = [...castReferences, ...viewReferences, ...settingReferences];
  const primaryReference = orderedReferences[0] ?? null;
  // Plan the requested pair first and hand the compiler the identical order.
  // This keeps numbered dialects and the provider planner in agreement even
  // when a profile ranks identity before pose.
  const multiReferences = poseReference
    ? poseProblem === null && profile && poseRenderReference && poseFront
      ? planIntentReferences(profile.model, profile.profile.referencePolicy, [poseRenderReference, poseFront]).primary
      : []
    : orderedReferences.slice(0, multiCapacity);
  // A view that did not fit is not sent, and that is the end of it — never a
  // refusal, never a retry, never a different picture than the one this render
  // would have made without the sheet at all.
  const fitted = new Set(multiReferences.flatMap((reference) => (reference.sourceImageId ? [reference.sourceImageId] : [])));
  for (const view of referenceViews) {
    if (fitted.has(view.imageId)) continue;
    sink.push(
      diag("info", REFERENCE_VIEW_DROPPED_FOR_CAPACITY, `the ${view.angle} reference view did not fit this model's reference capacity`, {
        context: { characterId: view.characterId, angle: view.angle, wardrobe: view.wardrobe, capacity: multiCapacity },
      }),
    );
  }

  // Routed over the references this render will actually OFFER — the caller's
  // own list plus each view that took a slot of its own. A view that replaced an
  // anchor changes no count, which is why the substitutes are absent here.
  const request: SceneRenderRequest = {
    references: [
      ...references,
      ...(input.referenceViews ?? [])
        .filter((view) => viewReferences.some((reference) => reference.sourceImageId === view.imageId))
        .map((view): SceneVisualReference => ({
          kind: "character",
          name: view.name,
          imageId: view.imageId,
          allowForIntimate: view.allowForIntimate,
        })),
    ],
    demo,
    mode,
    model,
  };
  const chain: SceneAttemptId[] = poseReference
    ? poseProblem === null ? ["multi_edit"] : []
    : routeSceneAttempts(request);

  // The row's `sourceImageId` and `meta.referenceName` — which stored image this
  // render was anchored on. A provenance read, not a prompt one: the prompt's
  // account of its references comes from the compiled program, which plans them
  // itself rather than trusting this list's order.
  const anchorRef = imageRefs[0];

  /** Stored on the image row for provider/model auditability. */
  const modelFor = (id: SceneAttemptId): string =>
    id === "demo" || !model ? "demo" : qualifiedImageModelIdentity(model);

  // The references one rung OFFERS its program — the lane's own list, in the
  // lane's own order, already cut to the model's capacity. Not the send list:
  // the program plans these, and the list it hands back is what the rung sends
  // (`sentReferencesFor`, below).
  const offeredReferencesFor = (id: SceneAttemptId): ImageRenderReference[] => {
    if (id === "multi_edit") return multiReferences.slice(0, attemptReferenceCount(id, model));
    if (id === "edit" && primaryReference) return [primaryReference];
    return [];
  };

  // -------------------------------------------------------------------------
  // The scene's ONE prompt assembly: a compiled program, PER RUNG
  // -------------------------------------------------------------------------
  //
  // Per rung because the rungs are genuinely different renders of one scene: the
  // multi-reference rung composes N faces, the single-reference rung edits one,
  // and the bare rung describes everybody from text with no reference at all.
  // Each states its own reference claims, its own identity-lock spelling (the
  // dialects pick it by reference COUNT) and its own operation kind — and the
  // kind carries the strategy with it, which is why each shape resolves its own
  // binding row.
  //
  // Pure and cheap, so every rung in the chain is compiled up front, before
  // anything is reserved. A rung that produces no program is DROPPED from the
  // chain, whatever stopped it — a compile refusal, no active binding for its
  // (model, task, profile key), no committed cast cut to describe, no resolved
  // profile at all. There is nowhere else for its words to come from, and that
  // is the law rather than a gap: a rung whose program will not compile cannot
  // say honestly what it is about to draw, and a picture assembled from a second
  // description nobody can trace is worse than no picture. The ladder's purpose
  // is that a rung which cannot run hands off to the next one, so a drop costs
  // this render nothing until the drops run out — the render fails when no rung
  // survives.
  //
  // The demo rung is the one rung that needs no program: it draws a monogram
  // from the focal name and never reads a prompt.
  const cast = input.cast ?? [];
  const castCuts = cast.map((slice) => ({
    subjectId: slice.subjectId,
    name: slice.name,
    digest: slice.digest,
    attributes: slice.attributes,
    exposure: slice.exposure,
    hairOcclusion: slice.hairOcclusion,
    realizedBody: slice.realizedBody,
  }));
  // The committed cut this render was asked over — the staleness check's whole
  // meaning. One id for the whole cast by construction: the scene queue mints a
  // job-local cut id per render and hands every member the same one, and the
  // cast merge refuses a cast whose members disagree about it.
  const castReadToken = cast[0]?.cutId ?? "";

  // -------------------------------------------------------------------------
  // Cast integrity: the compiled cast IS the intended cast
  // -------------------------------------------------------------------------
  //
  // The INTENDED cast is the caller's character references that name a library
  // entity — one per person this render means to draw, whether or not an anchor
  // image was found for them. The COMPILED cast is `input.cast`: one realized
  // committed cut per person the prompt program will describe. The invariant is
  // that those two name the SAME people, once each — not that one contains the
  // other — because everything downstream is derived from one or the other and
  // has to agree: the world digest's subjects and `operation.subjectCount` come
  // from the cuts, while the identity references and their per-subject bindings
  // come from the reference list.
  //
  // So the comparison is symmetric, and it refuses on three shapes:
  //
  // - **A member with no cut.** Several upstream steps shrink the cuts without
  //   touching the references, each a warn about ONE person: a member whose
  //   continuity row is missing never gets a shadow input, a cut keyed to
  //   somebody else is skipped, and a member the resolved plan names nowhere
  //   realizes no cut. None of those is a fallback — the committed cut is the
  //   ONLY description of a person a scene render has — so rendering on would
  //   compile a smaller digest, assert a smaller subject count, and still send
  //   the missing member's identity reference.
  // - **A cut nobody drew.** A subject the prompt describes with no reference
  //   naming them is the same fault mirrored: an extra body in the picture, an
  //   inflated subject count, and an identity lock the payload cannot honor.
  // - **Two cuts for one person.** A duplicate gives the cast an extra body and
  //   lets the fold keep whichever copy sorted first. The digest merge refuses
  //   this too (`visual_state.digest.cast_duplicate_subject`), but only once a
  //   rung is already compiling, where it reads as a lost rung rather than as
  //   the cast fault it is.
  //
  // The intended side needs no duplicate check of its own: a lane builds one
  // reference per cast member and the cast comes from distinct participants, so
  // a repeated entity id there is not a shape this list can take.
  //
  // Compared ONCE, here, where both lists exist and before anything is reserved,
  // then consumed twice — the rungs below compile nothing (so no partial program
  // is ever built, hashed, or written to the reserved row) and the pipeline fails
  // the row on the precondition. Reported once too, under one code: it is one
  // invariant with one outcome and one repair, so an operator reads which people
  // disagreed rather than three rung drops. There is no approved typed source to
  // synthesize a missing slice from, and no honest way to drop an extra one, so
  // refusing before provider spend is the answer to all three.
  const intendedCast = references.flatMap((reference): IntendedCastMember[] =>
    reference.kind === "character" && reference.entityId !== undefined
      ? [{ id: reference.entityId, name: reference.name ?? reference.entityId }]
      : [],
  );
  const compiledIds = castCuts.map((cut) => cut.subjectId);
  const compiledSubjects = new Set(compiledIds);
  const intendedSubjects = new Set(intendedCast.map((member) => member.id));
  // Not asked of a render the CALLER has already refused: such a render is handed
  // no cast at all (compiling a program for a picture nobody will make would only
  // store it), so every intended member would read as missing and this would
  // report a second, invented cause beside the real one. `?? null` mirrors
  // `provenanceFor`'s precondition read below, empty string included.
  const alreadyRefused = (input.failedPrecondition ?? null) !== null;
  const missingCast: IntendedCastMember[] = alreadyRefused
    ? []
    : intendedCast.filter((member) => !compiledSubjects.has(member.id));
  const strangerCast: IntendedCastMember[] = alreadyRefused
    ? []
    : castCuts.flatMap((cut): IntendedCastMember[] =>
        intendedSubjects.has(cut.subjectId) ? [] : [{ id: cut.subjectId, name: cut.name }],
      );
  // Named once each however many copies arrived: "Ilsa twice" and "Ilsa three
  // times" are the same fault, and the count is already in `compiled` below.
  const duplicateCast: IntendedCastMember[] = alreadyRefused
    ? []
    : castCuts.flatMap((cut, index): IntendedCastMember[] =>
        compiledIds.indexOf(cut.subjectId) === index && compiledIds.lastIndexOf(cut.subjectId) !== index
          ? [{ id: cut.subjectId, name: cut.name }]
          : [],
      );
  const castFaults = [
    missingCast.length === 0 ? null : `no committed visual cut for ${castNames(missingCast)}`,
    strangerCast.length === 0 ? null : `a committed cut for ${castNames(strangerCast)}, whom no reference draws`,
    duplicateCast.length === 0 ? null : `more than one committed cut for ${castNames(duplicateCast)}`,
  ].filter((fault): fault is string => fault !== null);
  const castRefusal = castFaults.length === 0 ? null : castFaults.join("; ");
  if (castRefusal !== null) {
    sink.push(
      diag(
        "error",
        "images.scene_render.cast_mismatch",
        `the render draws ${intendedCast.length} people and compiled ${castCuts.length}: ${castRefusal}`,
        {
          context: {
            missing: missingCast.map((member) => member.id),
            extra: strangerCast.map((member) => member.id),
            duplicated: duplicateCast.map((member) => member.id),
            intended: intendedCast.length,
            compiled: castCuts.length,
          },
        },
      ),
    );
  }

  // The intimate permission each rung actually renders under. Per rung rather
  // than per render because a staged arrangement may only travel a route that
  // allows it: the reference-edit rungs render under their anchors' own
  // permission — every character anchor must clear it on the multi rung — and
  // the bare rung under none.
  const allowIntimate = anchorRef?.allowForIntimate ?? false;
  const multiAllowIntimate = imageRefs
    .filter((reference) => reference.kind === "character")
    .every((reference) => reference.allowForIntimate);
  const allowIntimateFor = (id: SceneAttemptId): boolean =>
    id === "multi_edit" ? multiAllowIntimate : id === "edit" ? allowIntimate : false;
  const programFor = (id: SceneAttemptId): CharacterPromptProgram | "dropped" | null => {
    if (id === "demo") return null;
    // Unreachable rather than tolerated: `routeSceneAttempts` routes no provider
    // rung without a model, so a profile-less request arrives with an empty
    // chain and never gets here. Written as a drop anyway because the only other
    // honest option is a rung compiled against a model nobody resolved, and a
    // routing change that made this reachable would then ship that silently.
    if (profile === null) {
      sink.push(
        diag("warn", "images.scene_render.program_unprofiled", `the ${id} rung has no resolved image profile to compile a prompt program against`, {
          context: { attempt: id },
        }),
      );
      return "dropped";
    }
    // The cast-integrity comparison above, spent on the chain: a rung whose cast
    // is not the cast the render draws says something the payload contradicts —
    // a person short, a person extra, or one person twice — so it compiles
    // nothing at all. Silent by design: the one `cast_mismatch` report above
    // names the people, and `rungs_dropped` below names the rungs it took down.
    if (castRefusal !== null) return "dropped";
    // No committed cut for anyone in the cast — the digest this scene's words
    // are made of. Reached only by a render that intends no cast either (a
    // caller with no character reference at all); a cast the render DOES intend
    // is the cast-integrity refusal above. A render here has people to draw and
    // nothing that says what they look like, so it fails rather than describing
    // them from somewhere else.
    if (castCuts.length === 0) {
      sink.push(
        diag("warn", "images.scene_render.program_castless", `the ${id} rung has no committed cast cut to compile a prompt program from`, {
          context: { attempt: id, model: profile.model.slug, profileKey: profile.profile.key },
        }),
      );
      return "dropped";
    }
    // The scene itself: the setting, the light, the mood, the capture mode, the
    // staged arrangement and what each person is doing, lowered into the typed
    // inputs the program compiles. Per rung, because the staging gate is.
    const scene = lowerScenePlan({
      plan,
      cast: cast.map((slice) => ({ subjectId: slice.subjectId, name: slice.name })),
      allowIntimate: allowIntimateFor(id),
      // The rung's intimate permission is spent on the viewer's own anatomy
      // here, exactly as it is on the cast's below: one resolved plan feeds the
      // uncensored edit and its moderated fallback, and the two disagree.
      ...(input.viewer === undefined ? {} : { viewer: input.viewer }),
      sink,
    });
    // The intimate route resolved this render's model before the profile arrived
    // here, so `profile.model.slug` is already the model the provider will be
    // called with and resolution needs no special case: whichever scene profile
    // key the picker settled on, the intimate model carries a row for it.
    const kind = id === "generate" ? "generate" : "edit";
    const offered = offeredReferencesFor(id);
    const program = buildCharacterPromptProgram({
      lane: "scene",
      task: "scene",
      profile,
      bindingProfileKey: profile.profile.key,
      bindingStrategy: kind === "edit" ? "instruction_edit" : "text_to_image_description",
      cuts: castCuts,
      // The pose guide owns spatial composition on this request; the game
      // still owns what is happening, wardrobe, the setting and POV rules.
      scene: poseReference
        ? scene.scene.filter((fact) => fact.concept !== "subject.body_language" && fact.concept !== "subject.face_visibility")
        : scene.scene,
      location: scene.location,
      camera: poseReference ? { silent: ["angle", "distance", "framing", "height", "lighting"] } : scene.camera,
      // The rung's intimate permission, spent a second time: the lowering spent
      // it on the staged arrangement, and this spends it on the cast's exposed
      // anatomy. The uncensored reference-edit rungs state it; the bare-prompt
      // fallback and a content-rejection retry compile the cut alone.
      intimateReveal: allowIntimateFor(id),
      read: { kind: "committed_cut", token: castReadToken },
      references: offered.map((reference): CharacterPromptReference => {
        const subjectId = subjectByReference.get(reference);
        // Only a reference view carries one, and only because it has to: two
        // identity images bound to one subject say "this is Mira" twice, and a
        // model reading two photographs of one person as two people paints two.
        const description = describeByReference.get(reference);
        // Recovered from the stored image id the reference already carries, so
        // nothing has to re-derive which slot came from which row (issue #551).
        const appearanceRevision =
          reference.sourceImageId === undefined
            ? undefined
            : input.referenceAppearanceRevisions?.get(reference.sourceImageId);
        return {
          reference,
          ...(subjectId === undefined ? {} : { subjectId }),
          ...(description === undefined ? {} : { description }),
          ...(appearanceRevision === undefined ? {} : { appearanceRevision }),
          ...(reference === poseRenderReference
            ? { sceneUse: { kind: "pose_guide" } as const }
            : reference.role === "identity" && subjectId !== undefined
              ? { sceneUse: {
                  kind: "identity",
                  front: poseReference !== undefined && reference === poseFront,
                  wardrobe: input.sceneWardrobe?.get(subjectId) ?? "unavailable",
                } as const }
              : {}),
        };
      }),
      // The cast size the render ASSERTS — what arms the single-subject
      // integrity guard on a solo shot and tells the anatomy guards how many
      // bodies to defend on an ensemble one. The compiled cuts and the intended
      // cast are the same people, once each, by the time a rung compiles (the
      // integrity check above drops every rung otherwise), so this count, the
      // digest's subjects and the identity references bound to them all describe
      // one cast rather than three lists that happen to agree.
      operation: () => characterSceneImageOperation({ subjectCount: castCuts.length, kind }),
      // A scene of named people with a lost identity or morphology anchor draws
      // strangers. This is the ONE place that refusal is decided: the cast seam
      // refuses only a cut it cannot assemble at all, and the adapter's
      // join-level check here is what turns a lost required anchor into a dropped
      // rung rather than a render of somebody else.
      refuseOnMissingRequired: true,
      sink,
    });
    if (program.kind === "compiled") {
      if (poseReference && (program.sentReferences.length !== 2 ||
          !program.sentReferences.some((ref) => ref.role === "pose" && ref.sourceImageId === poseReference.imageId) ||
          !program.sentReferences.some((ref) => ref.role === "identity" && ref.sourceImageId === poseReference.frontImageId))) {
        return "dropped";
      }
      return program;
    }
    if (program.kind === "refused") {
      sink.push(
        diag("warn", "images.scene_render.program_refused", `the ${id} rung's prompt program refused: ${program.refusal}`, {
          context: { attempt: id, code: program.code, ...program.context },
        }),
      );
      return "dropped";
    }
    // `unbound` — no active row for this model, task and job shape. The binding
    // table is where a scene's words are authorized, so an endpoint missing from
    // it is an endpoint this lane may not speak for, and the seam's own answer
    // names the three coordinates an operator has to go add a row for.
    sink.push(
      diag("warn", "images.scene_render.program_unbound", `the ${id} rung has no active prompt binding to compile against`, {
        context: { attempt: id, model: program.modelSlug, task: program.task, profileKey: program.profileKey },
      }),
    );
    return "dropped";
  };

  const programs = new Map<SceneAttemptId, CharacterPromptProgram | "dropped" | null>(
    chain.map((id) => [id, programFor(id)]),
  );
  const compiledFor = (id: SceneAttemptId): CharacterPromptProgram | null => {
    const program = programs.get(id);
    return program === undefined || program === "dropped" ? null : program;
  };
  /**
   * The references one rung SENDS: its compiled program's own planned list, in
   * the program's send order.
   *
   * ONE source for the payload and the prompt. The program numbers its slots
   * from this list, so sending it — rather than re-deriving a list here that
   * happens to reduce to the same order — is what makes "Image 2" name the image
   * at slot 2 by construction. The image system plans the list once more on the way
   * out, and planning an already-planned list is a fixed point, so nothing
   * downstream can move a slot the prompt has named. Empty for the demo rung,
   * which sends nothing.
   */
  const sentReferencesFor = (id: SceneAttemptId): readonly ImageRenderReference[] =>
    compiledFor(id)?.sentReferences ?? [];
  // The letters the demo rung draws. Resolved once and shared with the attempt
  // context so the row's prompt and the picture cannot name different people.
  const monogramLabel = plan.focal?.name || "Scene";
  /**
   * The prompt channels one rung sends on.
   *
   * The demo rung is the only rung a runnable chain can hold with no compiled
   * program, so the monogram label is the only prompt ever sent beside a
   * program — and it is what makes the stored row describe the picture that
   * was drawn rather than a request nobody made.
   */
  const transportFor = (id: SceneAttemptId): CharacterPromptTransport => {
    const compiled = compiledFor(id);
    return compiled === null ? { prompt: monogramLabel } : characterPromptTransport(compiled);
  };
  const runnableChain = chain.filter((id) => programs.get(id) !== "dropped");
  if (runnableChain.length < chain.length) {
    sink.push(
      diag("warn", "images.scene_render.rungs_dropped", "a rung was dropped because it compiled no prompt program", {
        context: { dropped: chain.filter((id) => programs.get(id) === "dropped") },
      }),
    );
  }

  // An empty chain means the resolved model cannot serve this render at all
  // (edit-only, no usable reference), or no rung compiled a program. Reserve
  // nothing and fail the row with a message naming the model, rather than
  // silently rendering something else.
  const primary = runnableChain[0];
  const poseRefusal = poseProblem ?? (poseReference && primary === undefined
    ? "The selected model could not use both the pose and front reference for this scene."
    : null);
  if (!primary) {
    sink.push(
      diag("error", "images.scene_render.no_attempt", "the selected image model cannot render this scene", {
        context: { model: model?.slug ?? null, references: references.length, routed: chain.length },
      }),
    );
  }
  // `meta.identityReferences` holds provenance ONLY for identity references that
  // reached the provider: nothing on a refused render (the row is failed before
  // any send), and only the surviving attempt's subset when the chain fell back
  // or capacity trimmed the reference list.
  const provenanceFor = (id: SceneAttemptId | undefined): IdentityReferenceProvenance[] => {
    const planned = input.identityProvenance ?? [];
    // `?? null` mirrors runImagePipeline's own precondition read, empty string included.
    if (planned.length === 0 || id === undefined || (input.failedPrecondition ?? null) !== null) return [];
    const sent = new Set(sentReferencesFor(id).map((reference) => reference.sourceImageId));
    return planned.filter((entry) => sent.has(entry.imageId));
  };
  const reservedProvenance = provenanceFor(primary);
  /**
   * The views one rung actually SENT — the same honesty rule
   * {@link provenanceFor} keeps, over the same send list. A refused render
   * records none, and a fallback rung that dropped the view records none for
   * it, because `meta.referenceViews` is what slice-4 grading reads and a claim
   * about an image the provider never saw would poison the grade rather than
   * merely mislead a reader.
   */
  const referenceViewsFor = (id: SceneAttemptId | undefined): SceneReferenceViewProvenance[] => {
    if (referenceViews.length === 0 || id === undefined || (input.failedPrecondition ?? null) !== null) return [];
    const sent = new Set(sentReferencesFor(id).map((reference) => reference.sourceImageId));
    return referenceViews.filter((entry) => sent.has(entry.imageId));
  };
  const reservedReferenceViews = referenceViewsFor(primary);

  // The PRIMARY rung's compiled program — the render the reserve-time row
  // describes. Rung-specific, so a fallback rung winning replaces it in the
  // correction pass below.
  const reservedProgram = primary ? compiledFor(primary) : null;

  const ctx: SceneAttemptContext = {
    transportFor,
    referencesFor: sentReferencesFor,
    focalName: monogramLabel,
    profile,
    ...(input.resolvedLora ? { resolvedLora: input.resolvedLora } : {}),
    attempts: new Map(),
    sink,
  };

  try {
    const { imageId } = await runImagePipeline({
      asset: {
        ownerId: linkage.ownerId,
        kind: "scene",
        entityKind: linkage.entityKind,
        entityId: linkage.entityId,
        chatId: linkage.chatId,
        anchorMessageId: linkage.anchorMessageId,
        // No runnable rung means nothing will be asked of a provider, so there
        // is no prompt to record: the column defaults to empty and the row is a
        // failed render whose `no_attempt` diagnostic carries the cause. Writing
        // a prompt no rung would have sent is the one thing this must not do.
        prompt: primary ? transportFor(primary).prompt : "",
        sourceImageId: anchorRef?.imageId,
        meta: {
          demo,
          // The rung this row's render is running, which a paid output's early
          // record must still match to land (`recordPendingRenderOutput`): the
          // primary rung until a fallback rung is described below.
          ...(primary === undefined ? {} : { [RENDER_ATTEMPT_META_KEY]: primary }),
          focalName: plan.focal?.name ?? null,
          referenceName: anchorRef?.name ?? null,
          model: primary ? modelFor(primary) : "none",
          // The RESOLVED shot, for the dev lightbox and probe grading. Ids only
          // — the phrasing
          // lives in the registries, and the prompt itself is already on the row.
          // Written once at reserve time: unlike the prompt and model, the camera is
          // the same on every rung, so a fallback needs no correction pass.
          camera: plan.camera,
          ...(plan.staging ? { staging: plan.staging.id } : {}),
          // App-owned visual provenance (`meta.visualState`), beside the shot
          // facts above. Reserve-time like the camera: the digest describes the
          // committed cut the render was asked over, which no rung or failure
          // changes — so it needs no fallback correction pass and survives a
          // refused or failed row.
          ...(input.visualStateMeta ?? {}),
          // The LoRA that drew it, by library id — the other half of the
          // provenance `meta.model` starts (the model slug lands there through
          // `modelFor`). The id, never the locator: a locator is completed with a
          // credential on its way to the provider, and an image row is exactly
          // the kind of long-lived record that must never carry one.
          ...(input.resolvedLora ? { lora: input.resolvedLora.id } : {}),
          // The route's reason beside the weights — so a 2.1 scene that drew its
          // act without a LoRA says so rather than merely lacking a `lora` key.
          ...(input.intimateRoute ? { intimateRoute: input.intimateRoute } : {}),
          ...(input.flavor ? { flavor: input.flavor } : {}),
          ...(reservedProvenance.length > 0 ? { identityReferences: reservedProvenance } : {}),
          // Which matching view anchored which person — beside the camera that
          // asked for it and the identity provenance it rode with. Rung-specific
          // like the program, and re-stamped by the correction pass below when a
          // fallback rung wins with a different send list.
          ...(reservedReferenceViews.length > 0 ? { referenceViews: reservedReferenceViews } : {}),
          // The compiled program's own provenance, beside the visual provenance
          // it was compiled from. Written at reserve time against the PRIMARY
          // rung; unlike the camera and the visual provenance it IS
          // rung-specific — each rung states its own references and operation
          // kind — so a fallback rung winning replaces it in the correction pass
          // below. The stored record always describes the rung the row's prompt
          // and model describe. Absent only on the demo rung and on a row with
          // no runnable rung at all, neither of which asks a provider for
          // anything.
          ...(reservedProgram?.meta ?? {}),
        },
      },
      // The caller's own refusal — an identity-pack block, an unassemblable cut
      // — or this render's cast-integrity refusal. At most one is ever set: the
      // integrity check stands down when the caller has already refused.
      // Either way the row is reserved and failed before any provider is called.
      failedPrecondition: input.failedPrecondition ?? castRefusal ?? poseRefusal,
      afterReserve: (asset) => recordImageReferences(asset.id, primary !== undefined && poseReference
        ? [...references, { kind: "pose", name: "Pose guide", imageId: poseReference.imageId, source: "uploaded", allowForIntimate: false }]
        : references, sink),
      produce: async (asset) => {
        // Set only when the chain stopped on a rung whose provider work was
        // already paid for (#685) — `executeSceneChain` calls this at most
        // once, and only right before it returns null for that rung, never
        // on a fallback or an exhausted ladder.
        let paidStopRung: SceneAttemptId | null = null;
        let submissionUnconfirmed = false;
        // The rung the row describes right now: the primary's reserve-time
        // provenance until a fallback rung is about to run. Before that rung
        // spends anything, the row is rewritten to describe it and loses any
        // paid-output ids an earlier rung recorded before its download
        // (`correctProviderMeta`'s `beforeRung`), so a process that dies during this
        // rung leaves a row whose offer and provenance are this rung's.
        let described: SceneAttemptId | undefined = primary;
        const runRung = async (id: SceneAttemptId): Promise<SceneProviderResult> => {
          if (id !== described) {
            await correctProviderMeta(
              asset.id,
              transportFor(id).prompt,
              modelFor(id),
              provenanceFor(id),
              referenceViewsFor(id),
              compiledFor(id)?.meta,
              { beforeRung: id },
            );
            described = id;
          }
          // This rung's own paid-output recorder, overriding the pipeline's:
          // its early record lands only while the row still names this rung,
          // so a slow record from a rung the chain has moved past can never
          // overwrite the ids of the rung now running. A rung that recorded
          // ids gets no same-rung retry — a failure after the record is
          // undelivered (the chain stops) or final (the chain moves on).
          return withPaidRenderOutputRecorder(paidOutputRecorderForRow(asset.id, id), () => runSceneProvider(asset.id, id, ctx));
        };
        const outcome = await executeSceneChain(runnableChain, runRung, sink, (rung, reason) => {
          if (reason === "submit_unconfirmed") submissionUnconfirmed = true;
          else paidStopRung = rung;
        });
        if (!outcome) {
          // The failed row keeps the last rung's prediction id and provenance.
          // Each rung keys its own attempt, so the deepest one recorded is the
          // last that ran.
          const lastEntry = [...runnableChain]
            .reverse()
            .map((id) => ctx.attempts.get(id))
            .find((entry) => entry !== undefined);
          if (paidStopRung !== null && paidStopRung !== primary) {
            // The same correction the success path below makes for a
            // fallback rung that WON: the reserve-time row described the
            // PRIMARY rung's request, and the chain instead stopped on a
            // later rung whose provider work was paid for, so the failed
            // row's prompt, model, provenance, reference views and program
            // meta are corrected to describe THAT rung — the one actually
            // billed — rather than the primary rung's abandoned plan.
            await correctProviderMeta(
              asset.id,
              transportFor(paidStopRung).prompt,
              modelFor(paidStopRung),
              provenanceFor(paidStopRung),
              referenceViewsFor(paidStopRung),
              compiledFor(paidStopRung)?.meta,
            );
          }
          const attemptMeta = renderAttemptMeta(lastEntry?.attempt, lastEntry?.advisories);
          return {
            ok: false,
            error: sceneFailureMessage(collected.items),
            ...(submissionUnconfirmed
              ? { meta: { ...attemptMeta.meta, [SCENE_SUBMISSION_UNCONFIRMED_META_KEY]: true } }
              : attemptMeta),
          };
        }
        if (outcome.attemptId !== primary) {
          // The reserve-time program described the PRIMARY rung's request, and
          // this correction is about to make the row describe the winning rung
          // — so the winning rung's own program provenance replaces it, and the
          // corrected row never pairs one rung's prompt with another rung's
          // world state and program fingerprint. Already compiled: every rung's
          // program was built before the row was reserved.
          await correctProviderMeta(
            asset.id,
            transportFor(outcome.attemptId).prompt,
            modelFor(outcome.attemptId),
            provenanceFor(outcome.attemptId),
            referenceViewsFor(outcome.attemptId),
            compiledFor(outcome.attemptId)?.meta,
          );
        }
        // The WINNING rung's provenance — the render the stored image came from,
        // never the primary attempt's plan. This merges in the save step, which
        // runs AFTER the fallback correction above rewrote the row, so the two
        // writes never fight: the correction describes the rung, and this is the
        // same rung's attempt record.
        const winningEntry = ctx.attempts.get(outcome.attemptId);
        return {
          ok: true,
          image: outcome.image,
          ...renderAttemptMeta(winningEntry?.attempt, winningEntry?.advisories),
        };
      },
      onSettled: ({ imageId, status, startedMs }) => input.logResult(imageId, status, startedMs),
      onThrown: ({ imageId, startedMs }) => input.logResult(imageId, "failed", startedMs),
      sink,
    });
    return imageId;
  } finally {
    logDiagnostics("images.scene_render", collected.items, plan.focal?.name ? { focal: plan.focal.name } : undefined);
  }
}

interface SceneAttemptContext {
  transportFor: (id: SceneAttemptId) => CharacterPromptTransport;
  /** The rung's compiled program's planned send list — the slots its prompt describes. */
  referencesFor: (id: SceneAttemptId) => readonly ImageRenderReference[];
  focalName: string;
  profile: ResolvedImageProfile | null;
  /** The caller-resolved LoRA every rung of this chain carries, when there is one. */
  resolvedLora?: ImageLoraRenderBinding;
  /**
   * Each rung's latest attempt provenance, written by {@link runSceneProvider}
   * — the attempt AND its advisories together, so the produce step's
   * read-back can thread both into `renderAttemptMeta` the same way every
   * other lane does. Keyed by rung so the produce step can record the one
   * that actually won — a retry within a rung overwrites, which is correct:
   * the surviving image came from the LAST run of that rung.
   */
  attempts: Map<SceneAttemptId, { attempt: ResolvedImageAttempt; advisories?: RenderAdvisory[] }>;
  sink?: DiagnosticSink;
}

/**
 * The render-intent role one scene reference plays.
 *
 * The scene vocabulary predates the profile layer's and is narrower in one place
 * and wider in another, so the mapping is written out rather than assumed:
 * `character` is the identity anchor the edit must preserve, and `layout` has no
 * counterpart of its own — it is a spatial control image, which is what the
 * `control` role reserves. Only `character` and `location` are produced today.
 */
function sceneReferenceRole(kind: SceneVisualReferenceKind): ImageReferenceRole {
  switch (kind) {
    case "character":
      return "identity";
    case "location":
      return "location";
    case "style":
      return "style";
    case "pose":
      return "pose";
    case "layout":
      return "control";
  }
}

export interface SceneRenderOutcome {
  attemptId: SceneAttemptId;
  image: Buffer;
}

const MAX_TRANSIENT_RETRIES = 1;

interface SceneProviderFailure extends ImageProviderFailure {
  submissionUnconfirmed?: true;
  wiroTaskUnsettled?: true;
}

interface SceneProviderResult extends ProviderRenderResult {
  failure?: SceneProviderFailure;
}

/** Reports the rung that stopped the chain because its work can still deliver. */
type SceneStopReporter = (rung: SceneAttemptId, reason: "paid_attempt" | "submit_unconfirmed") => void;

/** Walk the ordered attempt chain with one same-attempt transient retry. */
export async function executeSceneChain(
  chain: SceneAttemptId[],
  run: (id: SceneAttemptId) => Promise<SceneProviderResult>,
  sink?: DiagnosticSink,
  onStop?: SceneStopReporter,
): Promise<SceneRenderOutcome | null> {
  let sawTransient = false;
  let sawNonTransient = false;
  let lastFailure: ImageProviderFailure | undefined;
  for (let i = 0; i < chain.length; i++) {
    const id = chain[i];
    if (!id) continue;
    let failure: SceneProviderFailure | undefined;
    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
      const result = await run(id);
      if (result.ok && result.image) return { attemptId: id, image: result.image };
      failure = result.failure ?? { reason: "other", message: "provider returned no image" };
      // Submission may already have cost a provider task. Do not retry or fall back.
      if (failure.submissionUnconfirmed || failure.wiroTaskUnsettled) {
        const message = failure.wiroTaskUnsettled
          ? `The Wiro task did not deliver an image on ${id}; Vesper will not resubmit it automatically`
          : `Replicate did not confirm the scene generation request on ${id}`;
        sink?.push(diag("warn", "images.scene_render.submit_unconfirmed", message, {
          context: { rung: id },
        }));
        onStop?.(id, "submit_unconfirmed");
        return null;
      }
      if (failure.reason === "transient" && attempt < MAX_TRANSIENT_RETRIES) {
        sink?.push(
          diag("info", "images.scene_render.retry", `${id} transient failure — retrying: ${failure.message.slice(0, 160)}`),
        );
        continue;
      }
      break;
    }
    if (!failure) continue;
    lastFailure = failure;
    if (failure.reason === "transient") sawTransient = true;
    else sawNonTransient = true;
    // A rung's FINAL failure (its own same-rung transient retry already
    // spent, above) whose provider work was PAID FOR on this attempt and may
    // still deliver ends the chain right here (#685): no further rung,
    // because a fallback would risk a second paid render racing a workflow
    // that may still be running or may still deliver. Judged on structured
    // evidence (`providerWorkSpent`): the failure names the workflow and
    // declares `retry=reconcile`, or the submit's answer was lost
    // (`submit_unconfirmed`). A `reconcile` with no workflow id — an HTTP 409
    // before any workflow existed — falls through like any other failure.
    // Checked before the ordinary fallback diagnostic below, so a paid stop
    // never also logs a `provider_fallback` it never took, and never reaches
    // the generic `all_failed`/`service_outage` terminal after the loop.
    if (providerWorkSpent(failure)) {
      sink?.push(
        diag(
          "warn",
          "images.scene_render.paid_attempt_stop",
          `scene render stopped at ${id}: its provider work was already paid for — ${failure.message.slice(0, 200)}`,
          { context: { rung: id, workflowId: failure.predictionId ?? null, message: failure.message.slice(0, 200) } },
        ),
      );
      onStop?.(id, "paid_attempt");
      return null;
    }
    const next = chain[i + 1];
    if (next) {
      sink?.push(
        diag("info", "images.scene_render.provider_fallback", `scene render falling back ${id} → ${next} after ${failure.reason}`, {
          context: { from: id, to: next, reason: failure.reason, message: failure.message.slice(0, 200) },
        }),
      );
    }
  }
  if (lastFailure) {
    const outage = sawTransient && !sawNonTransient;
    sink?.push(
      diag(
        "warn",
        outage ? "images.scene_render.service_outage" : "images.scene_render.all_failed",
        outage
          ? "every scene image provider failed transiently — possible image service outage"
          : `every scene image provider failed: ${lastFailure.message.slice(0, 200)}`,
        { context: { reason: lastFailure.reason, providers: chain } },
      ),
    );
  }
  return null;
}

/**
 * Run one rung of the chain. The references it sends are its compiled program's
 * own planned list — the slots the prompt describes — so a rung can neither hand
 * the provider an image its text does not account for nor number one the
 * payload does not carry. No capacity slice here: the list the program was
 * offered was already cut to the model's own capacity, and planning trimmed the
 * rest.
 */
async function runSceneProvider(imageId: string, id: SceneAttemptId, ctx: SceneAttemptContext): Promise<SceneProviderResult> {
  if (id === "demo") return { ok: true, image: monogramSvg(ctx.focalName || "Scene") };
  if (!ctx.profile) return { ok: false, failure: { reason: "other", message: "no image model is registered" } };

  const references = [...ctx.referencesFor(id)];
  // A dual-mode transport uses its bare request shape when the compiled send
  // list is empty. The rung and its prompt stay the ones the scene chose.
  const operation = id === "generate" || (references.length === 0 && ctx.profile.model.canGenerate) ? "generate" : "edit";
  const result = await runGameplayImage(
    imageId,
    {
      profile: ctx.profile,
      operation,
      // Prompt and any compiled negative in one decision: every rung that
      // reaches a provider carries a compiled program, so the transport is
      // always that program's positive text and its exclusions.
      ...ctx.transportFor(id),
      references,
      target: { aspectRatio: IMAGE_TARGET_ASPECT },
      // Every rung carries it: the chain is one model's degradation ladder, so a
      // fallback from the multi-reference rung to the single-anchor one is still
      // the render the LoRA was chosen for.
      ...(ctx.resolvedLora ? { resolvedLora: ctx.resolvedLora } : {}),
    },
    ctx.sink,
  );
  if (result.attempt) ctx.attempts.set(id, { attempt: result.attempt, advisories: result.advisories });
  if (result.ok && result.image) return { ok: true, image: result.image };
  const message = result.error ?? `${ctx.profile.model.slug} returned no image`;
  // The provider's own id for THIS attempt, when one exists even on a
  // failure (`RenderImageIntentResult.predictionId`) —
  // so a chain that stops on a paid failure (#685) can name the workflow
  // the diagnostic is about.
  return {
    ok: false,
    failure: {
      reason: classifyImageFailure(message),
      message,
      predictionId: result.predictionId ?? null,
      // This is the transport result. The image-system report can also infer
      // "unknown" from missing evidence on an ordinary provider failure.
      ...(imageModelProvider(ctx.profile.model.slug) === "replicate" && result.submission === "unknown"
        ? { submissionUnconfirmed: true } : {}),
      ...(imageModelProvider(ctx.profile.model.slug) === "wiro" &&
        (result.submission === "unknown" || result.submission === "confirmed")
        ? { wiroTaskUnsettled: true } : {}),
    },
  };
}

async function recordImageReferences(
  sceneImageId: string,
  references: readonly SceneVisualReference[],
  sink?: DiagnosticSink,
): Promise<void> {
  if (references.length === 0) return;
  try {
    await db()
      .insert(imageReferences)
      .values(
        references.map((reference) => ({
          sceneImageId,
          kind: reference.kind,
          entityId: reference.entityId ?? null,
          role: reference.role ?? null,
          source: reference.source ?? null,
          imageId: reference.imageId ?? null,
          name: reference.name ?? "",
        })),
      );
  } catch (err) {
    sink?.push(
      diag("error", "images.scene_render.references_write_failed", err instanceof Error ? err.message : String(err)),
    );
  }
}

/**
 * Re-stamp the row after a fallback rung won: the prompt and model that actually
 * rendered, and the identity provenance for the references that rung actually
 * sent — an empty set REMOVES `identityReferences`, because the reserve-time
 * value described the primary attempt's send, not this one's. The prompt-program
 * provenance follows the same rule: when the reserve recorded one, the winning
 * rung's own fragment replaces it wholesale (its keys overwrite the stale
 * record), so the row never carries the primary rung's world state and program
 * fingerprint beside this rung's prompt and model. `meta.referenceViews` follows
 * the identity rule exactly: an empty set REMOVES it, because a view the winning
 * rung did not send is a view this image was not anchored on.
 */
async function correctProviderMeta(
  assetId: string,
  prompt: string,
  model: string,
  identityReferences: IdentityReferenceProvenance[],
  referenceViews: SceneReferenceViewProvenance[],
  program?: Record<string, unknown>,
  /** `beforeRung`: the fallback rung about to run, which the row is rewritten to describe. */
  options: { beforeRung?: SceneAttemptId } = {},
): Promise<void> {
  const [row] = await db().select({ meta: images.meta }).from(images).where(eq(images.id, assetId)).limit(1);
  const meta: Record<string, unknown> = { ...imageMeta(row?.meta), model, ...(program ?? {}) };
  if (identityReferences.length > 0) meta.identityReferences = identityReferences;
  else delete meta.identityReferences;
  // Same rule, same reason: a rung that dropped the view claims none.
  if (referenceViews.length > 0) meta.referenceViews = referenceViews;
  else delete meta.referenceViews;
  if (options.beforeRung !== undefined) {
    // Before a fallback rung runs, nothing has rendered for it yet, so the row
    // holds no attempt record — only the paid-output ids a previous rung may
    // have recorded before its download (`recordPendingRenderOutput`). That
    // rung did not fail undelivered: an undelivered failure stops the chain
    // (`providerWorkSpent`), so its download failed for good, and a
    // death during THIS rung must not leave an offer for an output that is
    // gone. Written only while the row is still `pending`: a row a sweep or a
    // settle already left is never rewritten from here.
    delete meta.render;
    // The attempt fence: from here only this rung's early record lands.
    meta[RENDER_ATTEMPT_META_KEY] = options.beforeRung;
    await db()
      .update(images)
      .set({ prompt, meta })
      .where(and(eq(images.id, assetId), eq(images.status, "pending")));
    return;
  }
  await db().update(images).set({ prompt, meta }).where(eq(images.id, assetId));
}

function sceneFailureMessage(items: readonly Diagnostic[]): string {
  const terminal = [...items]
    .reverse()
    .find((diagnostic) =>
      diagnostic.code === "images.scene_render.all_failed" ||
      diagnostic.code === "images.scene_render.service_outage" ||
      diagnostic.code === "images.scene_render.no_attempt" ||
      diagnostic.code === "images.scene_render.submit_unconfirmed" ||
      // The paid stop's message carries the rung's disposition text (`retry=reconcile` /
      // `civitai_submit_unconfirmed`), which the character-chat selfie
      // retry's guard (`declaresNonAutomaticRetry` on this row's stored
      // error) must still see to keep refusing to re-render this row.
      diagnostic.code === "images.scene_render.paid_attempt_stop",
    );
  return terminal?.message ?? "scene image generation failed";
}

export function shouldGenerateScene(scene: SceneGenState, turnNumber: number, directorWorthIt: boolean): boolean {
  if (scene.interval <= 0) return false;
  if (scene.status === "generating") return false;
  if (directorWorthIt) return true;
  return turnNumber - (scene.lastGeneratedTurn ?? 0) >= scene.interval;
}
